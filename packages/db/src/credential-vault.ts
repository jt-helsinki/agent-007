// The credential vault (task M03, decision #114): encrypted marketplace credentials in `marketplace_credentials`, addressed by (account, reference).
// The same interface serves web (OAuth callback: store) and worker (refresh, adapter calls: read, store). AES-256-GCM with the AAD of
// `credentialAad`, key id stored per blob, rotation by `rotateCredentials`. PLAINTEXT NEVER LEAVES THIS MODULE EXCEPT AS THE RETURN VALUE of `get`
// (and of `forAccount().read`, which hands it to an adapter): it is never logged, never put in an error, an audit event or a job payload.
// Every failure is a VaultError with a fixed code.
import { and, eq, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { CREDENTIAL_REF_PATTERN, type VaultConfigCode } from '@marketplace/domain'
import type { Db, DbOrTx } from './client.ts'
import { Keyring, VaultError, credentialAad } from './credential-keyring.ts'
import { marketplaceCredentials } from './schema/index.ts'

const token = z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/)
const scope = z.string().min(1).max(300).regex(/^[\x21-\x7e]+$/)
/** What one credential holds. Strict: an extra field is refused on write and on read. */
export const credentialSecretsSchema = z.strictObject({
  accessToken: token,
  refreshToken: token.nullable(),
  accessExpiresAt: z.iso.datetime({ offset: true }).nullable(),
  scopes: z.array(scope).max(100),
})
export type CredentialSecrets = z.infer<typeof credentialSecretsSchema>

export type VaultScope = { readonly workspaceId: string; readonly accountId: string }
export type VaultReadResult = { readonly ok: true; readonly secrets: CredentialSecrets } | { readonly ok: false; readonly code: VaultError['code'] }
export type VaultWriteResult = { readonly ok: true } | { readonly ok: false; readonly code: VaultError['code'] }

const wipe = (b: Buffer): void => void b.fill(0)

export class CredentialVault {
  readonly #db: Db
  readonly #keyring: Keyring

  constructor(db: Db, keyring: Keyring) {
    this.#db = db
    this.#keyring = keyring
  }

  /** True when the key ring is usable (a key is configured and well formed). */
  get configured(): boolean {
    return this.#keyring.usable
  }

  /** The vault's failure code when it cannot be used. */
  get failure(): VaultConfigCode | null {
    return this.#keyring.failure
  }

  /** Stores (or replaces) the credential of `ref`. Validates the shape first; seals with the current key. */
  async put(scopeOf: VaultScope, ref: string, secrets: CredentialSecrets, executor: DbOrTx = this.#db): Promise<void> {
    if (!CREDENTIAL_REF_PATTERN.test(ref)) throw new VaultError('credential_invalid')
    const parsed = credentialSecretsSchema.safeParse(secrets)
    if (!parsed.success) throw new VaultError('credential_invalid')
    const plain = Buffer.from(JSON.stringify(parsed.data), 'utf8')
    try {
      const { keyId, sealed } = this.#keyring.seal(credentialAad(scopeOf.workspaceId, scopeOf.accountId, ref), plain)
      await executor
        .insert(marketplaceCredentials)
        .values({ workspaceId: scopeOf.workspaceId, accountId: scopeOf.accountId, ref, keyId, sealed })
        .onConflictDoUpdate({ target: [marketplaceCredentials.accountId, marketplaceCredentials.ref], set: { keyId, sealed, workspaceId: scopeOf.workspaceId, updatedAt: sql`now()` } })
    } finally {
      wipe(plain)
    }
  }

  /** Reads and decrypts. Throws `credential_not_found`, `credential_unreadable` (tamper, wrong account or key), `vault_key_missing`, `vault_unconfigured`. */
  async get(scopeOf: VaultScope, ref: string, executor: DbOrTx = this.#db): Promise<CredentialSecrets> {
    if (!this.#keyring.usable) throw new VaultError(this.#keyring.failure ?? 'vault_unconfigured')
    const [row] = await executor
      .select({ keyId: marketplaceCredentials.keyId, sealed: marketplaceCredentials.sealed })
      .from(marketplaceCredentials)
      .where(and(eq(marketplaceCredentials.workspaceId, scopeOf.workspaceId), eq(marketplaceCredentials.accountId, scopeOf.accountId), eq(marketplaceCredentials.ref, ref)))
    if (!row) throw new VaultError('credential_not_found')
    const plain = this.#keyring.open(row.keyId, credentialAad(scopeOf.workspaceId, scopeOf.accountId, ref), row.sealed)
    try {
      const parsed = credentialSecretsSchema.safeParse(JSON.parse(plain.toString('utf8')))
      if (!parsed.success) throw new VaultError('credential_invalid')
      return parsed.data
    } catch (error) {
      throw error instanceof VaultError ? error : new VaultError('credential_invalid')
    } finally {
      wipe(plain)
    }
  }

  /** Whether a blob exists under the reference (no decryption, so it also answers when the key ring is unusable). */
  async has(scopeOf: VaultScope, ref: string, executor: DbOrTx = this.#db): Promise<boolean> {
    const rows = await executor
      .select({ id: marketplaceCredentials.id })
      .from(marketplaceCredentials)
      .where(and(eq(marketplaceCredentials.workspaceId, scopeOf.workspaceId), eq(marketplaceCredentials.accountId, scopeOf.accountId), eq(marketplaceCredentials.ref, ref)))
    return rows.length > 0
  }

  /** Deletes one blob. Needs no key. Returns whether a row was removed. */
  async remove(scopeOf: VaultScope, ref: string, executor: DbOrTx = this.#db): Promise<boolean> {
    const rows = await executor
      .delete(marketplaceCredentials)
      .where(and(eq(marketplaceCredentials.workspaceId, scopeOf.workspaceId), eq(marketplaceCredentials.accountId, scopeOf.accountId), eq(marketplaceCredentials.ref, ref)))
      .returning({ id: marketplaceCredentials.id })
    return rows.length > 0
  }

  /** Deletes every blob of the account (disconnect). Needs no key. */
  async removeAll(scopeOf: VaultScope, executor: DbOrTx = this.#db): Promise<number> {
    const rows = await executor
      .delete(marketplaceCredentials)
      .where(and(eq(marketplaceCredentials.workspaceId, scopeOf.workspaceId), eq(marketplaceCredentials.accountId, scopeOf.accountId)))
      .returning({ id: marketplaceCredentials.id })
    return rows.length
  }

  /**
   * Re-encrypts up to `limit` blobs that are not sealed under the CURRENT key (for example after a new key was put in front of the ring).
   * One row at a time under a row lock, so a concurrent writer is never overwritten with stale data. A blob whose key is gone from the ring or that
   * no longer opens is counted as `failed` and left untouched (never deleted). `remaining` counts blobs still under another key id afterwards.
   */
  async rotate(workspaceId: string, limit = 100): Promise<{ rotated: number; failed: number; remaining: number }> {
    if (!this.#keyring.usable || this.#keyring.currentKeyId === null) throw new VaultError(this.#keyring.failure ?? 'vault_unconfigured')
    const current = this.#keyring.currentKeyId
    const candidates = await this.#db
      .select({ id: marketplaceCredentials.id })
      .from(marketplaceCredentials)
      .where(and(eq(marketplaceCredentials.workspaceId, workspaceId), ne(marketplaceCredentials.keyId, current)))
      .orderBy(marketplaceCredentials.createdAt)
      .limit(Math.max(1, Math.min(limit, 1000)))
    let rotated = 0
    let failed = 0
    for (const candidate of candidates) {
      const done = await this.#db.transaction(async (tx) => {
        const [row] = await tx.select().from(marketplaceCredentials).where(and(eq(marketplaceCredentials.id, candidate.id), ne(marketplaceCredentials.keyId, current))).for('update', { skipLocked: true })
        if (!row) return 'skipped' as const
        try {
          const aad = credentialAad(row.workspaceId, row.accountId, row.ref)
          const plain = this.#keyring.open(row.keyId, aad, row.sealed)
          try {
            const next = this.#keyring.seal(aad, plain)
            await tx.update(marketplaceCredentials).set({ keyId: next.keyId, sealed: next.sealed }).where(eq(marketplaceCredentials.id, row.id))
          } finally {
            wipe(plain)
          }
          return 'rotated' as const
        } catch (error) {
          if (error instanceof VaultError) return 'failed' as const
          throw error
        }
      })
      if (done === 'rotated') rotated += 1
      else if (done === 'failed') failed += 1
    }
    const [{ n } = { n: 0 }] = await this.#db
      .select({ n: sql<number>`count(*)::int` })
      .from(marketplaceCredentials)
      .where(and(eq(marketplaceCredentials.workspaceId, workspaceId), ne(marketplaceCredentials.keyId, current)))
    return { rotated, failed, remaining: n }
  }

  /**
   * The vault an ADAPTER receives: bound to one account, results instead of exceptions for the vault's own failures (an unexpected database
   * error still throws, so the caller sees an outage rather than a wrong "credential missing").
   */
  forAccount(scopeOf: VaultScope): { read(ref: string): Promise<VaultReadResult>; write(ref: string, secrets: CredentialSecrets): Promise<VaultWriteResult> } {
    return {
      read: async (ref) => {
        try {
          return { ok: true, secrets: await this.get(scopeOf, ref) }
        } catch (error) {
          if (error instanceof VaultError) return { ok: false, code: error.code }
          throw error
        }
      },
      write: async (ref, secrets) => {
        try {
          await this.put(scopeOf, ref, secrets)
          return { ok: true }
        } catch (error) {
          if (error instanceof VaultError) return { ok: false, code: error.code }
          throw error
        }
      },
    }
  }
}
