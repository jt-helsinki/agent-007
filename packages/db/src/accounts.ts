// Marketplace accounts, connection state and OAuth attempts (task M03). The repository behind the account management server functions and the
// worker's refresh and health jobs. NO authentication here (callers wrap these with requireAuth + requireWorkspace, or run as the worker), NO
// provider call (the flow in apps/web and apps/worker calls adapters through `callOperation`), and NO secret: tokens live only in the vault.
// Reads never select `credential_ref`: the owner-facing summary has `hasCredential` instead.
//
// Rules: owner-facing changes (connect, reconnect, enable, disable, disconnect) bump `version` and are version-checked and audited; system writes
// (health, refresh) never bump it, so they cannot make an owner's pending toggle conflict. Disconnecting revokes LOCALLY (credential deleted, writes
// disabled) and never ends or deletes a remote listing; the remote listings stay and are counted so the owner can see them.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { and, count, eq, inArray, isNotNull, isNull, lt, ne, notExists, sql } from 'drizzle-orm'
import {
  MANUAL_PROVIDER_KEY, OAUTH_STATE_TTL_MS, enableRefusal, judgeOAuthState, type EnableRefusal, type OAuthStateFailure,
} from '@marketplace/domain'
import { recordAudit, type AuditActor } from './audit.ts'
import type { Db, DbOrTx } from './client.ts'
import { Keyring, VaultError, verifierAad } from './credential-keyring.ts'
import { listings, marketplaceAccounts, marketplaceCredentials, marketplaceOauthStates } from './schema/index.ts'
import { pgErrorOf } from './products.ts'

export type AccountErrorCode = 'not_found' | 'account_exists' | 'account_mismatch' | 'invalid_input'
export class AccountError extends Error {
  readonly code: AccountErrorCode
  constructor(code: AccountErrorCode) {
    super(code)
    this.name = 'AccountError'
    this.code = code
  }
}

type Row = typeof marketplaceAccounts.$inferSelect

/** The owner-facing row: everything but the credential reference and the refresh claim. */
export type AccountSummaryRow = Omit<Row, 'credentialRef' | 'refreshClaim' | 'refreshClaimedAt'> & {
  hasCredential: boolean
  /** Listings of this account (any state). */
  listingCount: number
  /** Listings that may be live at the provider (active, draft or unknown, with a remote id): they stay when the account is disconnected. */
  remoteListingCount: number
}

const summaryColumns = {
  id: marketplaceAccounts.id, workspaceId: marketplaceAccounts.workspaceId, providerKey: marketplaceAccounts.providerKey, displayName: marketplaceAccounts.displayName,
  externalAccountId: marketplaceAccounts.externalAccountId, region: marketplaceAccounts.region, environment: marketplaceAccounts.environment, capabilities: marketplaceAccounts.capabilities,
  enabled: marketplaceAccounts.enabled, lastSyncAt: marketplaceAccounts.lastSyncAt, health: marketplaceAccounts.health, grantedScopes: marketplaceAccounts.grantedScopes,
  accessExpiresAt: marketplaceAccounts.accessExpiresAt, healthReason: marketplaceAccounts.healthReason, healthCheckedAt: marketplaceAccounts.healthCheckedAt,
  connectedAt: marketplaceAccounts.connectedAt, disconnectedAt: marketplaceAccounts.disconnectedAt, createdAt: marketplaceAccounts.createdAt, updatedAt: marketplaceAccounts.updatedAt,
  version: marketplaceAccounts.version, hasCredential: sql<boolean>`(${marketplaceAccounts.credentialRef} is not null)`,
  // The account id is written out in full: inside a single-table select drizzle renders a column bare, which would resolve to the subquery's own `id`.
  listingCount: sql<number>`(select count(*)::int from listings l where l.account_id = "marketplace_accounts"."id")`,
  remoteListingCount: sql<number>`(select count(*)::int from listings l where l.account_id = "marketplace_accounts"."id" and l.external_listing_id is not null and l.observed_state in ('active', 'draft', 'unknown'))`,
}

export async function listAccountSummaries(db: DbOrTx, workspaceId: string): Promise<AccountSummaryRow[]> {
  // Task S05: the pseudo account of manual sales is not a marketplace account and is never listed here.
  return db.select(summaryColumns).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.workspaceId, workspaceId), ne(marketplaceAccounts.providerKey, MANUAL_PROVIDER_KEY))).orderBy(marketplaceAccounts.createdAt, marketplaceAccounts.id)
}

export async function getAccountSummary(db: DbOrTx, workspaceId: string, accountId: string): Promise<AccountSummaryRow | null> {
  const [row] = await db.select(summaryColumns).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.workspaceId, workspaceId), eq(marketplaceAccounts.id, accountId)))
  return row ?? null
}

/** What the adapter call context needs, including the (non-secret) credential reference. For the worker and the flow only: never serialise it to a browser. */
export type AccountForAdapter = {
  id: string; workspaceId: string; providerKey: string; externalAccountId: string; region: string | null; environment: 'mock' | 'sandbox' | 'production'
  credentialRef: string | null; grantedScopes: string[]; accessExpiresAt: Date | null; enabled: boolean; health: string
}

export async function loadAccountForAdapter(db: DbOrTx, workspaceId: string, accountId: string): Promise<AccountForAdapter | null> {
  const [row] = await db.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.workspaceId, workspaceId), eq(marketplaceAccounts.id, accountId)))
  if (!row) return null
  return {
    id: row.id, workspaceId: row.workspaceId, providerKey: row.providerKey, externalAccountId: row.externalAccountId, region: row.region, environment: row.environment as AccountForAdapter['environment'],
    credentialRef: row.credentialRef, grantedScopes: Array.isArray(row.grantedScopes) ? (row.grantedScopes as string[]) : [], accessExpiresAt: row.accessExpiresAt, enabled: row.enabled, health: row.health,
  }
}

// ------------------------------------------------------------------------------------------------------------- OAuth attempts

const sha256Hex = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')

export type OAuthAttemptInput = {
  workspaceId: string
  userId: string
  sessionId: string
  providerKey: string
  environment: 'mock' | 'sandbox' | 'production'
  region: string | null
  label: string | null
  /** The account to reconnect, or null for a new connection (a fresh account id is allocated). */
  reconnectAccountId: string | null
  redirectUri: string
  /** The unguessable state value (the caller generates it) and the PKCE verifier. Only the state's hash and the SEALED verifier are stored. */
  state: string
  verifier: string
  now: Date
}

/** Records an attempt valid for OAUTH_STATE_TTL_MS and deletes attempts that expired more than an hour ago. Returns the account id the flow will use. */
export async function createOAuthAttempt(db: Db, keyring: Keyring, input: OAuthAttemptInput): Promise<{ attemptId: string; accountId: string }> {
  const attemptId = randomUUID()
  const accountId = input.reconnectAccountId ?? randomUUID()
  const { keyId, sealed } = keyring.seal(verifierAad(input.workspaceId, attemptId), Buffer.from(input.verifier, 'utf8'))
  await db.transaction(async (tx) => {
    await tx.delete(marketplaceOauthStates).where(lt(marketplaceOauthStates.expiresAt, new Date(input.now.getTime() - 3_600_000)))
    await tx.insert(marketplaceOauthStates).values({
      id: attemptId, workspaceId: input.workspaceId, userId: input.userId, sessionId: input.sessionId, providerKey: input.providerKey, environment: input.environment,
      region: input.region, label: input.label, accountId, reconnect: input.reconnectAccountId !== null, redirectUri: input.redirectUri,
      stateHash: sha256Hex(input.state), keyId, sealedVerifier: sealed, expiresAt: new Date(input.now.getTime() + OAUTH_STATE_TTL_MS),
    })
  })
  return { attemptId, accountId }
}

export type ConsumedAttempt = {
  attemptId: string; providerKey: string; environment: 'mock' | 'sandbox' | 'production'; region: string | null; label: string | null; accountId: string
  reconnect: boolean; redirectUri: string
  /** The PKCE verifier: secret, hand it to `completeAuth` and nowhere else. */
  verifier: string
}
export type ConsumeResult = { ok: true; attempt: ConsumedAttempt } | { ok: false; code: OAuthStateFailure }

/**
 * Looks the attempt up by the hash of `state`, checks it with `judgeOAuthState` (workspace, user, session, expiry, single use) and CONSUMES it in the
 * same transaction under a row lock, so two concurrent callbacks cannot both succeed. The stored hash is compared in constant time as well.
 * An unknown, malformed or foreign state is `state_invalid` (no oracle). An attempt whose verifier no longer opens is `state_invalid` too (and is
 * left consumed: the owner starts again).
 */
export async function consumeOAuthAttempt(
  db: Db, keyring: Keyring, input: { workspaceId: string; userId: string; sessionId: string; state: string; now: Date },
): Promise<ConsumeResult> {
  if (input.state.length < 16 || input.state.length > 200) return { ok: false, code: 'state_invalid' }
  const hash = sha256Hex(input.state)
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(marketplaceOauthStates).where(eq(marketplaceOauthStates.stateHash, hash)).for('update')
    const sameHash = row !== undefined && timingSafeEqual(Buffer.from(row.stateHash, 'utf8'), Buffer.from(hash, 'utf8'))
    const failure = judgeOAuthState(
      row && sameHash ? { workspaceId: row.workspaceId, userId: row.userId, sessionId: row.sessionId, expiresAtMs: row.expiresAt.getTime(), consumed: row.consumedAt !== null } : null,
      { workspaceId: input.workspaceId, userId: input.userId, sessionId: input.sessionId, nowMs: input.now.getTime() },
    )
    if (failure || !row) return { ok: false as const, code: failure ?? 'state_invalid' }
    // The attempt is consumed AND its sealed verifier is blanked (empty bytea; the row stays so a replay answers `state_used`): a later database read
    // or backup holds no verifier for a finished attempt.
    await tx.update(marketplaceOauthStates).set({ consumedAt: input.now, sealedVerifier: Buffer.alloc(0) }).where(and(eq(marketplaceOauthStates.id, row.id), sql`${marketplaceOauthStates.consumedAt} is null`))
    let verifier: string
    try {
      verifier = keyring.open(row.keyId, verifierAad(row.workspaceId, row.id), row.sealedVerifier).toString('utf8')
    } catch (error) {
      if (error instanceof VaultError) return { ok: false as const, code: 'state_invalid' as const }
      throw error
    }
    return {
      ok: true as const,
      attempt: {
        attemptId: row.id, providerKey: row.providerKey, environment: row.environment as ConsumedAttempt['environment'], region: row.region, label: row.label, accountId: row.accountId,
        reconnect: row.reconnect, redirectUri: row.redirectUri, verifier,
      },
    }
  })
}

// ------------------------------------------------------------------------------------------------------------- connect

export type ConnectInput = {
  workspaceId: string
  actor: AuditActor
  attempt: Pick<ConsumedAttempt, 'accountId' | 'reconnect' | 'providerKey' | 'environment' | 'region' | 'label'>
  grant: { credentialRef: string; externalAccountId: string; region: string | null; grantedScopes: readonly string[]; accessExpiresAt: Date | null }
  /** The provider's manifest at connection time (the stored copy the listing matrix reads). */
  manifest: Record<string, unknown>
  displayName: string
  /** The first health check after connecting; null when it could not be made (health stays `unknown`). */
  health: { status: 'healthy' | 'degraded' | 'failing' | 'reauth_required'; reason: string | null; checkedAt: Date } | null
  now: Date
  correlationId?: string | null
}

/**
 * Creates the account row (new connection) or refreshes it (reconnect), in one transaction with the audit event. A new account starts DISABLED: the
 * owner enables it explicitly. A reconnect keeps the enabled flag and the label, checks that the grant is for the SAME provider account and
 * environment (`account_mismatch` otherwise) and deletes the credential it replaces. A second connection of an account that already exists is
 * `account_exists` (reconnect it instead). The credential blob must already be in the vault under `grant.credentialRef`; on any throw the caller removes it.
 */
export async function connectAccount(db: Db, input: ConnectInput): Promise<AccountSummaryRow> {
  const { attempt, grant } = input
  const healthy = input.health && (input.health.status === 'healthy' || input.health.status === 'degraded')
  const shared = {
    region: grant.region ?? attempt.region, credentialRef: grant.credentialRef, capabilities: input.manifest, grantedScopes: [...grant.grantedScopes], accessExpiresAt: grant.accessExpiresAt,
    health: input.health?.status ?? 'unknown', healthReason: input.health?.reason ?? null, healthCheckedAt: input.health?.checkedAt ?? null,
    connectedAt: input.now, disconnectedAt: null, refreshClaim: null, refreshClaimedAt: null,
  }
  return db.transaction(async (tx) => {
    if (attempt.reconnect) {
      const [row] = await tx.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, attempt.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId))).for('update')
      if (!row) throw new AccountError('not_found')
      if (row.providerKey !== attempt.providerKey || row.environment !== attempt.environment || row.externalAccountId !== grant.externalAccountId) throw new AccountError('account_mismatch')
      await tx.update(marketplaceAccounts).set({ ...shared, region: grant.region ?? row.region, ...(healthy ? { lastSyncAt: input.health!.checkedAt } : {}), version: sql`${marketplaceAccounts.version} + 1` }).where(eq(marketplaceAccounts.id, row.id))
      if (row.credentialRef !== null && row.credentialRef !== grant.credentialRef) {
        await tx.delete(marketplaceCredentials).where(and(eq(marketplaceCredentials.accountId, row.id), eq(marketplaceCredentials.ref, row.credentialRef)))
      }
      await recordAudit(tx, {
        workspaceId: input.workspaceId, actor: input.actor, source: 'ui', action: 'account.reconnected', targetType: 'marketplace_account', targetId: row.id,
        change: { providerKey: row.providerKey, environment: row.environment, health: shared.health, scopes: grant.grantedScopes.length }, correlationId: input.correlationId ?? null,
      })
    } else {
      try {
        await tx.insert(marketplaceAccounts).values({
          id: attempt.accountId, workspaceId: input.workspaceId, providerKey: attempt.providerKey, displayName: input.displayName, externalAccountId: grant.externalAccountId,
          environment: attempt.environment, enabled: false, ...shared, ...(healthy ? { lastSyncAt: input.health!.checkedAt } : {}),
        })
      } catch (error) {
        const e = pgErrorOf(error)
        if (e.code === '23505' && e.constraint === 'marketplace_accounts_provider_account_env_unique') throw new AccountError('account_exists')
        throw error
      }
      await recordAudit(tx, {
        workspaceId: input.workspaceId, actor: input.actor, source: 'ui', action: 'account.connected', targetType: 'marketplace_account', targetId: attempt.accountId,
        change: { providerKey: attempt.providerKey, environment: attempt.environment, health: shared.health, scopes: grant.grantedScopes.length }, correlationId: input.correlationId ?? null,
      })
    }
    const summary = await getAccountSummary(tx, input.workspaceId, attempt.accountId)
    return summary!
  })
}

// ------------------------------------------------------------------------------------------------------------- owner management

export type ManageResult = { ok: true; account: AccountSummaryRow } | { ok: false; code: 'version_conflict'; latest: AccountSummaryRow } | { ok: false; code: EnableRefusal }

/** Version-checked enable or disable. Disabling is always allowed; enabling needs a credential and a provider that still accepts it (`enableRefusal`). */
export async function setAccountEnabled(
  db: Db, input: { workspaceId: string; userId: string; accountId: string; enabled: boolean; expectedVersion: number; correlationId?: string | null },
): Promise<ManageResult> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId))).for('update')
    if (!row) throw new AccountError('not_found')
    if (row.version !== input.expectedVersion) return { ok: false as const, code: 'version_conflict' as const, latest: (await getAccountSummary(tx, input.workspaceId, row.id))! }
    if (input.enabled) {
      const refusal = enableRefusal({ enabled: row.enabled, hasCredential: row.credentialRef !== null, health: row.health as never })
      if (refusal) return { ok: false as const, code: refusal }
    }
    if (row.enabled !== input.enabled) {
      await tx.update(marketplaceAccounts).set({ enabled: input.enabled, version: sql`${marketplaceAccounts.version} + 1` }).where(eq(marketplaceAccounts.id, row.id))
      await recordAudit(tx, {
        workspaceId: input.workspaceId, actor: { type: 'user', userId: input.userId }, source: 'ui', action: input.enabled ? 'account.enabled' : 'account.disabled', targetType: 'marketplace_account',
        targetId: row.id, change: { providerKey: row.providerKey, environment: row.environment }, correlationId: input.correlationId ?? null,
      })
    }
    return { ok: true as const, account: (await getAccountSummary(tx, input.workspaceId, row.id))! }
  })
}

/**
 * Disconnects LOCALLY: deletes every credential of the account, clears the reference, disables the account and resets the connection state. Remote
 * listings are NOT ended and no listing row changes; their number is recorded in the audit event. The owner's explicit acknowledgement (`acknowledged: true`)
 * is required and recorded. Version-checked. Repeating it on a disconnected account changes nothing.
 */
export async function disconnectAccount(
  db: Db, input: { workspaceId: string; userId: string; accountId: string; expectedVersion: number; acknowledged: true; correlationId?: string | null },
): Promise<ManageResult> {
  if (input.acknowledged !== true) throw new AccountError('invalid_input')
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId))).for('update')
    if (!row) throw new AccountError('not_found')
    if (row.version !== input.expectedVersion) return { ok: false as const, code: 'version_conflict' as const, latest: (await getAccountSummary(tx, input.workspaceId, row.id))! }
    if (row.credentialRef === null && row.disconnectedAt !== null) return { ok: true as const, account: (await getAccountSummary(tx, input.workspaceId, row.id))! }
    const [{ remote } = { remote: 0 }] = await tx
      .select({ remote: count() })
      .from(listings)
      .where(and(eq(listings.accountId, row.id), isNotNull(listings.externalListingId), inArray(listings.observedState, ['active', 'draft', 'unknown'])))
    await tx.delete(marketplaceCredentials).where(eq(marketplaceCredentials.accountId, row.id))
    // A pending authorisation for this account must not complete into a connection after the owner disconnected.
    await tx.delete(marketplaceOauthStates).where(and(eq(marketplaceOauthStates.accountId, row.id), isNull(marketplaceOauthStates.consumedAt)))
    await tx.update(marketplaceAccounts).set({
      enabled: false, credentialRef: null, health: 'unknown', healthReason: 'disconnected', accessExpiresAt: null, grantedScopes: [], disconnectedAt: new Date(), refreshClaim: null, refreshClaimedAt: null,
      version: sql`${marketplaceAccounts.version} + 1`,
    }).where(eq(marketplaceAccounts.id, row.id))
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.userId }, source: 'ui', action: 'account.disconnected', targetType: 'marketplace_account', targetId: row.id,
      change: { providerKey: row.providerKey, environment: row.environment, acknowledgedRemoteListingsRemain: true, remoteListingsRemaining: Number(remote) }, correlationId: input.correlationId ?? null,
    })
    return { ok: true as const, account: (await getAccountSummary(tx, input.workspaceId, row.id))! }
  })
}

// ------------------------------------------------------------------------------------------------------------- health (system writes)

export type HealthRecord = {
  workspaceId: string; accountId: string;
  /** The credential reference the check RAN against. The write is fenced on it: a check that started before a reconnect or a refresh must not land on the new credential. */
  credentialRef: string; status: 'healthy' | 'degraded' | 'failing' | 'reauth_required'; reason: string | null
  accessExpiresAt?: Date | null; checkedAt: Date; correlationId?: string | null
}

/**
 * Stores the outcome of a health check on a CONNECTED account: health, fixed reason code, check time; `last_sync_at` moves only for a healthy or
 * degraded result (the last SUCCESSFUL check). Does not bump `version`. A change of status is audited (worker actor). A disconnected account is left alone.
 * FENCED on `credentialRef` (the reference the check observed): when the account now points elsewhere (reconnect, refresh) nothing is written, the access
 * expiry included, and the result code is `superseded` (a silent no-op, not an error). Returns whether the status changed.
 */
export type HealthWriteResult = { recorded: boolean; changed: boolean; code: 'recorded' | 'disconnected' | 'superseded' }
export async function recordAccountHealth(db: Db, input: HealthRecord): Promise<HealthWriteResult> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId))).for('update')
    if (!row || row.credentialRef === null) return { recorded: false, changed: false, code: 'disconnected' as const }
    if (row.credentialRef !== input.credentialRef) return { recorded: false, changed: false, code: 'superseded' as const }
    const success = input.status === 'healthy' || input.status === 'degraded'
    await tx.update(marketplaceAccounts).set({
      health: input.status, healthReason: input.reason, healthCheckedAt: input.checkedAt, ...(success ? { lastSyncAt: input.checkedAt } : {}),
      ...(input.accessExpiresAt === undefined ? {} : { accessExpiresAt: input.accessExpiresAt }),
    }).where(eq(marketplaceAccounts.id, row.id))
    const changed = row.health !== input.status
    if (changed) {
      await recordAudit(tx, {
        workspaceId: input.workspaceId, actor: { type: 'worker' }, source: 'worker', action: 'account.health_changed', targetType: 'marketplace_account', targetId: row.id,
        change: { from: row.health, to: input.status, reason: input.reason }, correlationId: input.correlationId ?? null,
      })
    }
    return { recorded: true, changed, code: 'recorded' as const }
  })
}

// ------------------------------------------------------------------------------------------------------------- refresh lock and commit

export type RefreshClaim = { claim: string; credentialRef: string; /** The expiry as of the claim (the row the claim holder works on), so a refresher can re-check that a refresh is still needed. */ accessExpiresAt: Date | null }

/**
 * One refresher per account across web and worker: takes the claim when none is held or the held one is older than `leaseMs`. Returns null when
 * another refresher holds it or the account has no credential. The claim token fences `commitRefresh` and `failRefresh`.
 */
export async function claimRefresh(db: DbOrTx, input: { workspaceId: string; accountId: string; now: Date; leaseMs: number }): Promise<RefreshClaim | null> {
  const token = randomUUID()
  const expired = new Date(input.now.getTime() - input.leaseMs)
  const rows = await db
    .update(marketplaceAccounts)
    .set({ refreshClaim: token, refreshClaimedAt: input.now })
    .where(and(
      eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId), isNotNull(marketplaceAccounts.credentialRef),
      sql`(${marketplaceAccounts.refreshClaim} is null or ${marketplaceAccounts.refreshClaimedAt} <= ${expired})`,
    ))
    .returning({ credentialRef: marketplaceAccounts.credentialRef, accessExpiresAt: marketplaceAccounts.accessExpiresAt })
  const ref = rows[0]?.credentialRef
  return ref ? { claim: token, credentialRef: ref, accessExpiresAt: rows[0]!.accessExpiresAt } : null
}

/**
 * Atomically swaps in the refreshed credential: the account points at `newRef`, scopes and expiry update, the claim is released and the credential it
 * replaces is deleted, in one transaction, only while the caller still holds the claim (a refresher whose lease expired and was taken over commits nothing).
 * A health of `reauth_required` becomes `unknown` (the next check decides). Returns false when the claim was lost.
 */
export async function commitRefresh(
  db: Db, input: { workspaceId: string; accountId: string; claim: string; newRef: string; grantedScopes: readonly string[]; accessExpiresAt: Date | null; now: Date },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(marketplaceAccounts)
      .where(and(eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId), eq(marketplaceAccounts.refreshClaim, input.claim))).for('update')
    if (!row || row.credentialRef === null) return false
    await tx.update(marketplaceAccounts).set({
      credentialRef: input.newRef, grantedScopes: [...input.grantedScopes], accessExpiresAt: input.accessExpiresAt, refreshClaim: null, refreshClaimedAt: null,
      ...(row.health === 'reauth_required' ? { health: 'unknown', healthReason: null } : {}),
    }).where(eq(marketplaceAccounts.id, row.id))
    if (row.credentialRef !== input.newRef) {
      await tx.delete(marketplaceCredentials).where(and(eq(marketplaceCredentials.accountId, row.id), eq(marketplaceCredentials.ref, row.credentialRef)))
    }
    return true
  })
}

/**
 * Ends a refresh that failed. `reauth`: the provider will not accept the credential any more (no refresh token, refresh refused): health becomes
 * `reauth_required` with the fixed `reason`, audited on the transition. Otherwise only the claim is released. Fenced by the claim token.
 */
export async function failRefresh(
  db: Db, input: { workspaceId: string; accountId: string; claim: string; reauth: boolean; reason: string; now: Date; correlationId?: string | null },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(marketplaceAccounts)
      .where(and(eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId), eq(marketplaceAccounts.refreshClaim, input.claim))).for('update')
    if (!row) return false
    await tx.update(marketplaceAccounts).set({
      refreshClaim: null, refreshClaimedAt: null, ...(input.reauth ? { health: 'reauth_required', healthReason: input.reason, healthCheckedAt: input.now } : {}),
    }).where(eq(marketplaceAccounts.id, row.id))
    if (input.reauth && row.health !== 'reauth_required') {
      await recordAudit(tx, {
        workspaceId: input.workspaceId, actor: { type: 'worker' }, source: 'worker', action: 'account.health_changed', targetType: 'marketplace_account', targetId: row.id,
        change: { from: row.health, to: 'reauth_required', reason: input.reason }, correlationId: input.correlationId ?? null,
      })
    }
    return true
  })
}

/** Releases a claim without changing anything else (a refresh that found nothing to do). */
export async function releaseRefresh(db: DbOrTx, input: { workspaceId: string; accountId: string; claim: string }): Promise<void> {
  await db.update(marketplaceAccounts).set({ refreshClaim: null, refreshClaimedAt: null })
    .where(and(eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId), eq(marketplaceAccounts.refreshClaim, input.claim)))
}

// ------------------------------------------------------------------------------------------------------------- housekeeping

/** Connected accounts (credential present) with their expiry, for the maintenance sweep. */
export async function listConnectedAccounts(db: DbOrTx, workspaceId: string): Promise<{ id: string; enabled: boolean; accessExpiresAt: Date | null; health: string }[]> {
  return db.select({ id: marketplaceAccounts.id, enabled: marketplaceAccounts.enabled, accessExpiresAt: marketplaceAccounts.accessExpiresAt, health: marketplaceAccounts.health })
    .from(marketplaceAccounts).where(and(eq(marketplaceAccounts.workspaceId, workspaceId), isNotNull(marketplaceAccounts.credentialRef)))
}

/**
 * Removes ONE blob if no account points at it (a flow that failed after its adapter stored the grant, a refresh whose commit lost its claim). One
 * statement, so a concurrent commit that makes the account point at it wins. Needs no key. Returns whether a blob was removed.
 */
export async function removeCredentialIfUnreferenced(db: DbOrTx, scopeOf: { workspaceId: string; accountId: string }, ref: string): Promise<boolean> {
  const rows = await db.delete(marketplaceCredentials).where(and(
    eq(marketplaceCredentials.workspaceId, scopeOf.workspaceId), eq(marketplaceCredentials.accountId, scopeOf.accountId), eq(marketplaceCredentials.ref, ref),
    notExists(db.select({ one: sql`1` }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, marketplaceCredentials.accountId), eq(marketplaceAccounts.credentialRef, marketplaceCredentials.ref)))),
  )).returning({ id: marketplaceCredentials.id })
  return rows.length > 0
}

/**
 * Deletes blobs that no account points at (an abandoned callback, a refresh whose commit was lost, a replaced credential) once they were last WRITTEN
 * (`updated_at`, which every `put` moves, also when it reuses a reference) before `olderThan`: a reused reference cannot be purged between its `put`
 * and the commit that makes an account point at it. A blob the account currently references is never touched. Needs no key.
 */
export async function purgeOrphanCredentials(db: DbOrTx, olderThan: Date): Promise<number> {
  const rows = await db.delete(marketplaceCredentials).where(and(
    lt(marketplaceCredentials.updatedAt, olderThan),
    notExists(db.select({ one: sql`1` }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, marketplaceCredentials.accountId), eq(marketplaceAccounts.credentialRef, marketplaceCredentials.ref)))),
  )).returning({ id: marketplaceCredentials.id })
  return rows.length
}

/** Deletes authorisation attempts that expired before `before`. */
export async function purgeExpiredOAuthAttempts(db: DbOrTx, before: Date): Promise<number> {
  const rows = await db.delete(marketplaceOauthStates).where(lt(marketplaceOauthStates.expiresAt, before)).returning({ id: marketplaceOauthStates.id })
  return rows.length
}

