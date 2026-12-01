// The credential key ring and the AES-256-GCM seal (task M03, decision #114). Keys come from the environment variable
// MARKETPLACE_CREDENTIAL_KEYS (`id:base64` entries, the first is current; format rules in `parseCredentialKeys`, @marketplace/domain). The
// ring FAILS CLOSED: with no or malformed keys every seal and open throws a VaultError with a fixed code. Nothing here logs, and no
// error ever carries a key, a plaintext, a ciphertext or a library message (a VaultError's message IS its code).
//
// Blob layout (`sealed`): 1 version byte (0x01) | 12 random nonce bytes | ciphertext | 16 tag bytes. The additional authenticated data (AAD)
// is supplied by the caller and binds the blob to its owner row (workspace id, account id, reference): a blob copied elsewhere fails to open.
// A fresh random 96-bit nonce per seal is safe for far more blobs than this application will ever write under one key (the 2^32 bound of
// NIST SP 800-38D is not approachable: a handful of rows, a few refreshes a day).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { parseCredentialKeys, type VaultConfigCode } from '@marketplace/domain'

export const VAULT_FAILURE_CODES = ['vault_unconfigured', 'vault_key_invalid', 'vault_key_missing', 'credential_not_found', 'credential_unreadable', 'credential_invalid'] as const
export type VaultFailureCode = (typeof VAULT_FAILURE_CODES)[number]

/** A vault failure. The message is the code: it never contains a value, so it is safe to log. */
export class VaultError extends Error {
  readonly code: VaultFailureCode
  constructor(code: VaultFailureCode) {
    super(code)
    this.name = 'VaultError'
    this.code = code
  }
}

const VERSION = 1
const NONCE_BYTES = 12
const TAG_BYTES = 16

/** AAD of a credential blob: the blob belongs to this workspace, account and reference and to nothing else. */
export const credentialAad = (workspaceId: string, accountId: string, ref: string): Buffer => Buffer.from(`mm-credential/v1\n${workspaceId}\n${accountId}\n${ref}`, 'utf8')
/** AAD of a sealed PKCE verifier: bound to its authorisation attempt. */
export const verifierAad = (workspaceId: string, attemptId: string): Buffer => Buffer.from(`mm-oauth-verifier/v1\n${workspaceId}\n${attemptId}`, 'utf8')

export type Sealed = { readonly keyId: string; readonly sealed: Buffer }

export class Keyring {
  readonly #keys: ReadonlyMap<string, Buffer>
  readonly #currentId: string | null
  readonly #failure: VaultConfigCode | null

  private constructor(keys: ReadonlyMap<string, Buffer>, currentId: string | null, failure: VaultConfigCode | null) {
    this.#keys = keys
    this.#currentId = currentId
    this.#failure = failure
  }

  /** Reads MARKETPLACE_CREDENTIAL_KEYS (or any value). Never throws: a bad value yields a ring that refuses every operation. */
  static fromEnv(raw: string | undefined): Keyring {
    const parsed = parseCredentialKeys(raw)
    if (!parsed.ok) return new Keyring(new Map(), null, parsed.code)
    const keys = new Map(parsed.keys.map((k) => [k.id, Buffer.from(k.material, 'base64')]))
    return new Keyring(keys, parsed.keys[0]!.id, null)
  }

  /** An unusable ring (no key configured). */
  static unconfigured(): Keyring {
    return new Keyring(new Map(), null, 'vault_unconfigured')
  }

  /** The failure code when the ring cannot be used, else null. */
  get failure(): VaultConfigCode | null {
    return this.#failure
  }

  get usable(): boolean {
    return this.#failure === null
  }

  /** The id that seals new blobs. Not a secret. Null when the ring is unusable. */
  get currentKeyId(): string | null {
    return this.#currentId
  }

  /** Ids this ring can open (not secret). */
  get keyIds(): readonly string[] {
    return [...this.#keys.keys()]
  }

  seal(aad: Buffer, plaintext: Buffer): Sealed {
    if (this.#failure !== null || this.#currentId === null) throw new VaultError(this.#failure ?? 'vault_unconfigured')
    const key = this.#keys.get(this.#currentId)!
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
    cipher.setAAD(aad)
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return { keyId: this.#currentId, sealed: Buffer.concat([Buffer.from([VERSION]), nonce, body, cipher.getAuthTag()]) }
  }

  /** Opens a blob sealed under `keyId`. Wrong key, wrong AAD, tampering and a malformed blob all fail the same way: `credential_unreadable`. */
  open(keyId: string, aad: Buffer, sealed: Buffer): Buffer {
    if (this.#failure !== null) throw new VaultError(this.#failure)
    const key = this.#keys.get(keyId)
    if (!key) throw new VaultError('vault_key_missing')
    if (sealed.length < 1 + NONCE_BYTES + TAG_BYTES || sealed[0] !== VERSION) throw new VaultError('credential_unreadable')
    try {
      const nonce = sealed.subarray(1, 1 + NONCE_BYTES)
      const tag = sealed.subarray(sealed.length - TAG_BYTES)
      const body = sealed.subarray(1 + NONCE_BYTES, sealed.length - TAG_BYTES)
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
      decipher.setAAD(aad)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(body), decipher.final()])
    } catch {
      throw new VaultError('credential_unreadable')
    }
  }
}
