// Pure helpers of the Marketplace accounts section (task M03): the sentences for every fixed code, how an environment, a connection and a health
// look, the OAuth callback parameters and the check of the authorisation URL. No React and no server calls here, so every rule is unit-tested
// without a DOM. The server sends CODES only; an unknown code gets a generic sentence and the raw value is never shown.
import { AlertCircle, AlertTriangle, Beaker01, CheckCircle, Globe01, HelpCircle, Link01, LinkBroken01, PauseCircle, Tool01, XCircle } from '@untitledui/icons'
import type { FC } from 'react'
import { messageForCode } from './messages'

type Tone = 'gray' | 'brand' | 'success' | 'warning' | 'error' | 'blue' | 'orange'
type IconType = FC<{ className?: string }>

/** Health checks: how often `getMarketplaceAccount` is read after "Check connection", how many times in all and how many failures in a row end it. */
export const HEALTH_POLL_MS = 3000
export const HEALTH_POLL_MAX = 20
export const HEALTH_POLL_MAX_FAILURES = 3

// ------------------------------------------------------------------------------------------------------------------ sentences

/** Every value the OAuth callback can put in `?accounts=` (docs/ui-data-contract.md, *Marketplace accounts*), apart from `connected`. */
export const CALLBACK_ERROR_CODES = [
  'state_invalid', 'state_expired', 'state_used', 'invalid_request', 'authorization_denied', 'authorization_rejected', 'provider_unavailable', 'provider_error', 'provider_not_found',
  'credential_missing', 'account_exists', 'account_mismatch', 'not_found', 'redirect_mismatch', 'vault_unconfigured', 'vault_key_invalid', 'internal_error',
] as const

/** Codes of the account server functions and of the manage results that are not callback codes. */
export const ACCOUNT_ACTION_CODES = [
  'provider_not_connectable', 'environment_not_supported', 'region_not_supported', 'region_required', 'invalid_input', 'account_disconnected', 'account_reauth_required', 'version_conflict',
] as const

export const ACCOUNT_MESSAGES: Record<string, string> = {
  state_invalid: 'The connection attempt could not be verified. It may have been started in another browser session. Start the connection again.',
  state_expired: 'The connection attempt took too long and expired. Start the connection again.',
  state_used: 'That connection attempt was already used. If the account is not in the list, start the connection again.',
  invalid_request: 'The marketplace sent back an incomplete answer. Start the connection again.',
  authorization_denied: 'Access was declined at the marketplace, so nothing was connected.',
  authorization_rejected: 'The marketplace refused the connection. Check the account and the environment, then try again.',
  provider_unavailable: 'The marketplace is not responding right now. Try again later.',
  provider_error: 'The marketplace answered with an error. Try again later.',
  provider_not_found: 'That marketplace is not available in this app.',
  credential_missing: 'The marketplace did not return a usable sign-in. Start the connection again.',
  account_exists: 'That marketplace account is already connected here. Use Reconnect on the existing account instead.',
  account_mismatch: 'That is a different marketplace account from the one you are reconnecting. Sign in to the original account at the marketplace and try again.',
  not_found: 'The account to reconnect no longer exists.',
  redirect_mismatch: 'The return address did not match this app. Start the connection again from this page.',
  vault_unconfigured: 'Connections are unavailable: the credential key is not set on the server. Set it, restart the app, then connect again.',
  vault_key_invalid: 'Connections are unavailable: the credential key on the server is not valid. Correct it, restart the app, then connect again.',
  internal_error: 'Something went wrong on our side. Try again in a moment.',
  provider_not_connectable: 'This marketplace cannot be connected from here: it has no sign-in flow in this app.',
  environment_not_supported: 'This marketplace does not offer that environment.',
  region_not_supported: 'This marketplace does not offer that region.',
  region_required: 'Choose a region for this marketplace.',
  invalid_input: 'Some of the values were not accepted. Check them and try again.',
  account_disconnected: 'This account is disconnected. Reconnect it before you turn it on.',
  account_reauth_required: 'The marketplace no longer accepts this account’s sign-in. Reconnect it before you turn it on.',
  version_conflict: 'This account changed since you opened it (for example by a background check). The latest values are shown; review them and try again.',
}

/** The sentence for a code of this section; anything else falls back to the general public sentence. Own keys only. */
export function accountMessage(code: string | undefined): string {
  return code !== undefined && Object.hasOwn(ACCOUNT_MESSAGES, code) ? (ACCOUNT_MESSAGES[code] as string) : messageForCode(code)
}

export const CONNECTED_MESSAGE = 'Account connected. It starts turned off: check the details below, then turn it on when you are ready.'

/** What the owner sees after the redirect from the marketplace. `connected` is the one success. */
export type CallbackNotice = { tone: 'success' | 'error'; text: string; accountId: string | null }

export const ENABLE_BLOCK_TEXT: Record<string, string> = {
  account_disconnected: 'Reconnect the account first: it has no sign-in stored.',
  account_reauth_required: 'Reconnect the account first: the marketplace no longer accepts its sign-in.',
}
/** Why Enable is unavailable, as a sentence (`null` when it is available). An unknown reason from a newer server is still a sentence, never raw text. */
export function enableBlockText(reason: string | null): string | null {
  if (reason === null) return null
  return Object.hasOwn(ENABLE_BLOCK_TEXT, reason) ? (ENABLE_BLOCK_TEXT[reason] as string) : 'This account cannot be turned on right now.'
}

/** Fixed health reason codes (the worker's own, plus the adapter error codes it may pass on). */
export const HEALTH_REASON_TEXT: Record<string, string> = {
  token_expired: 'The sign-in expired and could not be renewed.',
  scope_missing: 'The marketplace did not grant every permission this app asks for.',
  refresh_refused: 'The marketplace refused to renew the sign-in.',
  refresh_unsupported: 'This marketplace cannot renew the sign-in; connect the account again.',
  refresh_not_stored: 'The renewed sign-in could not be saved.',
  provider_unavailable: 'The marketplace could not be reached.',
  provider_error: 'The marketplace answered with an error.',
  credential_missing: 'The stored sign-in is missing.',
  disconnected: 'The account is disconnected.',
  internal: 'An internal error stopped the check.',
  auth_expired: 'The sign-in expired.',
  rate_limited: 'The marketplace asked us to slow down.',
  validation_rejected: 'The marketplace rejected the request.',
  not_found: 'The marketplace could not find the account.',
  conflict: 'The marketplace reported a conflict.',
  stale_revision: 'The marketplace data changed during the check.',
  duplicate: 'The marketplace reported a duplicate.',
  timeout_after_write: 'The marketplace did not answer in time.',
  unavailable: 'The marketplace is not available.',
  unsupported_capability: 'The marketplace does not support this check.',
  // Reasons the Etsy and eBay adapters report from `auth.health` (tasks E04 and E02).
  scope_unexpected: 'The marketplace granted more permissions than this app asks for; connect the account again.',
  identity_mismatch: 'The signed-in marketplace seller is not the one this account was connected with; connect the right seller again.',
  policies_not_enabled: 'The marketplace seller account has not turned on business policies yet.',
}
export const UNKNOWN_HEALTH_REASON = 'The last check reported a problem this screen does not recognise.'
export function healthReasonText(reason: string | null): string | null {
  if (reason === null) return null
  return Object.hasOwn(HEALTH_REASON_TEXT, reason) ? (HEALTH_REASON_TEXT[reason] as string) : UNKNOWN_HEALTH_REASON
}

// ------------------------------------------------------------------------------------------------------------------ looks

export type Display = { label: string; tone: Tone; icon: IconType; note?: string }

/** `production` is called Live. Three different colours AND icons AND words: an owner must never mistake a live account for a test one. */
export const ENVIRONMENT_DISPLAY: Record<'mock' | 'sandbox' | 'production', Display & { description: string }> = {
  mock: { label: 'Mock', tone: 'gray', icon: Beaker01, description: 'A built-in pretend marketplace for trying the app. Nothing real is published.' },
  sandbox: { label: 'Sandbox', tone: 'blue', icon: Tool01, description: 'The marketplace’s own test environment. Listings are not public and no real sales happen.' },
  production: { label: 'Live', tone: 'orange', icon: Globe01, description: 'Your real marketplace account. Listings are public and real buyers can buy.' },
}
export const environmentDisplay = (environment: string): Display & { description: string } =>
  Object.hasOwn(ENVIRONMENT_DISPLAY, environment)
    ? ENVIRONMENT_DISPLAY[environment as keyof typeof ENVIRONMENT_DISPLAY]
    : { label: 'Unknown environment', tone: 'warning', icon: HelpCircle, description: 'This environment is not recognised by this screen.' }

export const CONNECTION_DISPLAY: Record<'disconnected' | 'reauth_required' | 'disabled' | 'connected', Display> = {
  disconnected: { label: 'Disconnected', tone: 'gray', icon: LinkBroken01 },
  reauth_required: { label: 'Needs reconnecting', tone: 'warning', icon: AlertTriangle },
  disabled: { label: 'Connected, not enabled', tone: 'gray', icon: PauseCircle },
  connected: { label: 'Connected and enabled', tone: 'success', icon: Link01 },
}
/** A state from a newer server is a warning, never a quiet gray. */
export const connectionDisplay = (state: string): Display =>
  Object.hasOwn(CONNECTION_DISPLAY, state) ? CONNECTION_DISPLAY[state as keyof typeof CONNECTION_DISPLAY] : { label: 'Connection not confirmed', tone: 'warning', icon: HelpCircle }

export const HEALTH_DISPLAY: Record<'unknown' | 'healthy' | 'degraded' | 'failing' | 'reauth_required', Display> = {
  unknown: { label: 'Not checked yet', tone: 'gray', icon: HelpCircle },
  healthy: { label: 'Healthy', tone: 'success', icon: CheckCircle },
  degraded: { label: 'Degraded', tone: 'warning', icon: AlertTriangle },
  failing: { label: 'Failing', tone: 'error', icon: XCircle },
  reauth_required: { label: 'Sign-in needed', tone: 'warning', icon: AlertCircle },
}
export const healthDisplay = (health: string): Display =>
  Object.hasOwn(HEALTH_DISPLAY, health) ? HEALTH_DISPLAY[health as keyof typeof HEALTH_DISPLAY] : { label: 'Health not confirmed', tone: 'warning', icon: HelpCircle }

const WORDS: Record<string, string> = { sandbox: 'sandbox', production: 'live', mock: 'mock' }
export const environmentWord = (environment: string): string => (Object.hasOwn(WORDS, environment) ? (WORDS[environment] as string) : 'unknown environment')

export const OPERATION_LABEL: Record<string, string> = {
  'auth.begin': 'Sign in', 'auth.complete': 'Sign in', 'auth.refresh': 'Renew sign-in', 'auth.health': 'Check connection',
  'listing.validate': 'Check listings', 'listing.create': 'Publish listings', 'listing.update': 'Update listings', 'listing.end': 'End listings', 'listing.relist': 'Relist listings',
  'listing.get': 'Read listings', 'listing.set_price': 'Change prices', 'listing.set_quantity': 'Change quantities',
  'taxonomy.search_categories': 'Search categories', 'taxonomy.get_category': 'Read categories', 'taxonomy.get_attributes': 'Read category fields', 'taxonomy.get_conditions': 'Read conditions',
  'taxonomy.get_policies': 'Read shipping and return policies', 'orders.list': 'Read orders', 'orders.get': 'Read orders', 'reconcile.listings': 'Compare listings', 'reconcile.orders': 'Compare orders',
}
/** The distinct labels of a list of operations, in order. */
export const operationLabels = (operations: readonly string[]): string[] => [...new Set(operations.map(operationLabel))]
/** An operation name as words: known ones by label, others as plain words (letters, digits, dots and underscores only; anything else is dropped). */
export function operationLabel(operation: string): string {
  if (Object.hasOwn(OPERATION_LABEL, operation)) return OPERATION_LABEL[operation] as string
  if (!/^[a-z][a-z0-9_.]{0,59}$/.test(operation)) return 'Another operation'
  const words = operation.replace(/[._]/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}
export const MODE_LABEL: Record<string, string> = { fixed_price: 'Fixed price', auction: 'Auction', classified: 'Classified' }
export function modeLabel(mode: string): string {
  if (Object.hasOwn(MODE_LABEL, mode)) return MODE_LABEL[mode] as string
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(mode)) return 'Another mode'
  const words = mode.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}
export const AUTH_METHOD_LABEL: Record<string, string> = { oauth2: 'Sign in at the marketplace (OAuth)', oauth2_pkce: 'Sign in at the marketplace (OAuth)', api_key: 'API key', none: 'No sign-in' }
export function authMethodLabel(method: string): string {
  return Object.hasOwn(AUTH_METHOD_LABEL, method) ? (AUTH_METHOD_LABEL[method] as string) : 'Another sign-in method'
}

// ------------------------------------------------------------------------------------------------------------------ callback + URL

const CODE_RE = /^[a-z][a-z_]{0,39}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The `accounts` and `account` query parameters of `/settings`, kept only when they have the shape of a fixed code and an id. */
export type AccountsCallbackSearch = { accounts?: string; account?: string }
export function parseCallbackSearch(raw: Record<string, unknown>): AccountsCallbackSearch {
  const out: AccountsCallbackSearch = {}
  if (typeof raw.accounts === 'string' && CODE_RE.test(raw.accounts)) out.accounts = raw.accounts
  if (typeof raw.account === 'string' && UUID_RE.test(raw.account)) out.account = raw.account
  return out
}

export function callbackNotice(search: AccountsCallbackSearch): CallbackNotice | null {
  if (!search.accounts) return null
  if (search.accounts === 'connected') return { tone: 'success', text: CONNECTED_MESSAGE, accountId: search.account ?? null }
  return { tone: 'error', text: accountMessage(search.accounts), accountId: null }
}

/**
 * The authorisation URL goes to `window.location.assign` only when it is a plain http(s) address (no `javascript:`, `data:`, `blob:`, relative or
 * credential-carrying URL, no control characters). It is never rendered as text and never logged. Returns the normalised address or null.
 */
export function safeAuthorizationUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return null
  if (/[\u0000- \u007f-\u009f\\]/.test(raw)) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (url.username !== '' || url.password !== '' || url.hostname === '') return null
    return url.href
  } catch {
    return null
  }
}

/** The toggle sentence of the connect dialogs: where a new account starts. */
export const NEW_ACCOUNT_NOTE = 'A new connection starts turned off. Turning it on is a separate step, after you have checked the details.'
