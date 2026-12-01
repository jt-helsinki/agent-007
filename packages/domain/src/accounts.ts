// Marketplace account management rules (task M03). PURE: no clock, no randomness, no I/O; the caller passes times in. Nothing here names a provider.
// The credential vault, the OAuth state store and the account repository (packages/db) and the flow (apps/web, apps/worker) apply these rules.
import { ACCOUNT_ENVIRONMENTS, type ACCOUNT_HEALTH } from './values.ts'

type AccountHealth = (typeof ACCOUNT_HEALTH)[number]
export type AccountEnvironment = (typeof ACCOUNT_ENVIRONMENTS)[number]

/** An authorisation attempt (state + PKCE verifier) lives 10 minutes and is used once. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000
/** A refresh claim (one refresher per account across web and worker) expires after this, so a crashed refresher cannot block an account for ever. */
export const REFRESH_LEASE_MS = 60 * 1000
/**
 * The longest a single provider `auth.refresh` call may take. INVARIANT: well under REFRESH_LEASE_MS (at most a third), so a refresher that is still
 * waiting for the provider still holds its claim when the answer arrives; the claim is therefore not taken over while a call is in flight.
 */
export const REFRESH_CALL_TIMEOUT_MS = 15 * 1000
/** An access token that expires within this window is refreshed before it is used. */
export const REFRESH_SKEW_MS = 5 * 60 * 1000
export const ACCOUNT_LABEL_MAX = 80

// ---- the credential key ring (environment variable MARKETPLACE_CREDENTIAL_KEYS) --------------------------------------------------
/** Key ids: lower-case, start with a letter, at most 24 characters (`k1`, `k2025-06`). Stored next to every blob. */
export const KEY_ID_PATTERN = /^[a-z][a-z0-9_-]{0,23}$/
/** A 256-bit key as standard base64 (44 characters, one `=`). Anything else is refused: a short or hand-typed value is never accepted. */
export const KEY_MATERIAL_PATTERN = /^[A-Za-z0-9+/]{43}=$/
export const MAX_KEYS = 5
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
/** Canonical: 32 bytes leave 4 spare bits in the last base64 character, and they must be zero (else two texts decode to one key). */
function isCanonicalBase64Key(material: string): boolean {
  const last = B64.indexOf(material[42] ?? '')
  return last >= 0 && last % 4 === 0
}

export const VAULT_CONFIG_CODES = ['vault_unconfigured', 'vault_key_invalid'] as const
export type VaultConfigCode = (typeof VAULT_CONFIG_CODES)[number]
export type ParsedKeys = { readonly ok: true; readonly keys: readonly { readonly id: string; readonly material: string }[] } | { readonly ok: false; readonly code: VaultConfigCode }

/**
 * `id:base64` entries separated by commas; the FIRST entry is the current key (new blobs are sealed with it), the others only open older blobs
 * (rotation). Missing or blank: `vault_unconfigured`. Any malformed entry, a duplicate id, more than MAX_KEYS entries or two entries with the same
 * material: `vault_key_invalid`. Never echoes the value.
 */
export function parseCredentialKeys(raw: string | undefined): ParsedKeys {
  const text = (raw ?? '').trim()
  if (text === '') return { ok: false, code: 'vault_unconfigured' }
  const keys: { id: string; material: string }[] = []
  for (const part of text.split(',')) {
    const entry = part.trim()
    const cut = entry.indexOf(':')
    if (cut < 0) return { ok: false, code: 'vault_key_invalid' }
    const id = entry.slice(0, cut)
    const material = entry.slice(cut + 1)
    if (!KEY_ID_PATTERN.test(id) || !KEY_MATERIAL_PATTERN.test(material) || !isCanonicalBase64Key(material)) return { ok: false, code: 'vault_key_invalid' }
    // Compare the DECODED bytes: with the canonical check above two texts of one key cannot differ, but the rule must not depend on that.
    const decoded = atob(material)
    if (keys.some((k) => k.id === id || atob(k.material) === decoded)) return { ok: false, code: 'vault_key_invalid' }
    keys.push({ id, material })
  }
  if (keys.length > MAX_KEYS) return { ok: false, code: 'vault_key_invalid' }
  return { ok: true, keys }
}

/** A credential reference is reference-shaped (the integrations contract uses the same pattern): letters, digits and `_ . : / -`. */
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/

/** An instant an ADAPTER supplied (an ISO string): a valid `Date`, else null (treated as absent; never throws, never echoes the value). */
export function parseAdapterInstant(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 40) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

// ---- OAuth state -------------------------------------------------------------------------------------------------------------
export const OAUTH_STATE_FAILURES = ['state_invalid', 'state_expired', 'state_used'] as const
export type OAuthStateFailure = (typeof OAUTH_STATE_FAILURES)[number]

export type OAuthStateFacts = {
  readonly workspaceId: string
  readonly userId: string
  readonly sessionId: string
  readonly expiresAtMs: number
  readonly consumed: boolean
}
export type OAuthStateExpectation = { readonly workspaceId: string; readonly userId: string; readonly sessionId: string; readonly nowMs: number }

/**
 * Judges a stored authorisation attempt. Unknown, foreign (another workspace, user or session) and malformed states all answer `state_invalid`
 * so the answer is no oracle; `state_used` and `state_expired` are only given to the session that created the state.
 */
export function judgeOAuthState(facts: OAuthStateFacts | null, expected: OAuthStateExpectation): OAuthStateFailure | null {
  if (!facts) return 'state_invalid'
  if (facts.workspaceId !== expected.workspaceId || facts.userId !== expected.userId || facts.sessionId !== expected.sessionId) return 'state_invalid'
  if (facts.consumed) return 'state_used'
  if (expected.nowMs >= facts.expiresAtMs) return 'state_expired'
  return null
}

// ---- connection state ----------------------------------------------------------------------------------------------------------
export const CONNECTION_STATES = ['disconnected', 'reauth_required', 'disabled', 'connected'] as const
export type ConnectionState = (typeof CONNECTION_STATES)[number]
export type AccountFacts = { readonly enabled: boolean; readonly hasCredential: boolean; readonly health: AccountHealth }

/** What the owner sees: no credential = disconnected (listings stay remote); a credential the provider no longer accepts = reauth_required. */
export function connectionState(a: AccountFacts): ConnectionState {
  if (!a.hasCredential) return 'disconnected'
  if (a.health === 'reauth_required') return 'reauth_required'
  return a.enabled ? 'connected' : 'disabled'
}

export const ENABLE_REFUSALS = ['account_disconnected', 'account_reauth_required'] as const
export type EnableRefusal = (typeof ENABLE_REFUSALS)[number]
/** Disabling is always allowed. Enabling needs a credential the provider still accepts. */
export function enableRefusal(a: AccountFacts): EnableRefusal | null {
  if (!a.hasCredential) return 'account_disconnected'
  if (a.health === 'reauth_required') return 'account_reauth_required'
  return null
}

/** Environments the owner may pick for a provider: those its manifest lists, nothing else (the environment is never guessed). */
export function environmentAllowed(manifestEnvironments: readonly string[], environment: string): environment is AccountEnvironment {
  return (ACCOUNT_ENVIRONMENTS as readonly string[]).includes(environment) && manifestEnvironments.includes(environment)
}

/** True when the access token must be refreshed before it is used (unknown expiry is not refreshed: the provider will say `auth_expired`). */
export function needsRefresh(accessExpiresAtMs: number | null, nowMs: number, skewMs: number = REFRESH_SKEW_MS): boolean {
  return accessExpiresAtMs !== null && accessExpiresAtMs - skewMs <= nowMs
}

export type ScopeSummary = { readonly granted: number; readonly requested: number; readonly missing: readonly string[] }
/** Granted scopes against the ones the manifest asks for: counts and the missing names (scope names are not secrets). */
export function summariseScopes(granted: readonly string[], requested: readonly string[]): ScopeSummary {
  const have = new Set(granted)
  return { granted: have.size, requested: new Set(requested).size, missing: [...new Set(requested)].filter((s) => !have.has(s)).sort() }
}

/** The label of a new account when the owner gave none: the provider's display name and the environment, bounded. */
export function defaultAccountLabel(providerDisplayName: string, environment: string): string {
  const base = providerDisplayName.trim() || 'Account'
  const text = environment === 'production' ? base : `${base} (${environment})`
  return text.length > ACCOUNT_LABEL_MAX ? text.slice(0, ACCOUNT_LABEL_MAX) : text
}

export const HEALTH_REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
