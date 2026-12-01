// The credential vault interface (task M03). An adapter is constructed with an account-bound vault and reads its secrets (access token,
// refresh token) ONLY through it; results of every operation carry a credential REFERENCE, scopes and expiry times, never a secret
// (see account.ts and auth.ts). The implementation (AES-256-GCM, PostgreSQL) lives in packages/db; this file is types only, so the
// contract stays pure. Failures are fixed codes: no message, no value, no provider text.
export const VAULT_FAILURE_CODES = ['vault_unconfigured', 'vault_key_invalid', 'vault_key_missing', 'credential_not_found', 'credential_unreadable', 'credential_invalid'] as const
export type VaultFailureCode = (typeof VAULT_FAILURE_CODES)[number]

/** What is stored for one credential reference. Secret: never log, return or put it in an error. */
export type CredentialSecrets = {
  readonly accessToken: string
  readonly refreshToken: string | null
  /** ISO timestamp, or null when the provider gives none. */
  readonly accessExpiresAt: string | null
  readonly scopes: readonly string[]
}

export type VaultReadResult = { readonly ok: true; readonly secrets: CredentialSecrets } | { readonly ok: false; readonly code: VaultFailureCode }
export type VaultWriteResult = { readonly ok: true } | { readonly ok: false; readonly code: VaultFailureCode }

/** A vault bound to ONE account of ONE workspace: the reference alone selects the credential, and a blob cannot be read under another account. */
export type AccountVault = {
  read(credentialRef: string): Promise<VaultReadResult>
  /** Stores (or replaces) the credential under a new or existing reference of this account. */
  write(credentialRef: string, secrets: CredentialSecrets): Promise<VaultWriteResult>
}

/** A vault for code that must be constructible without any storage (catalog validation, tests): every call fails closed. */
export const unavailableVault: AccountVault = {
  read: async () => ({ ok: false, code: 'vault_unconfigured' }),
  write: async () => ({ ok: false, code: 'vault_unconfigured' }),
}
