// Stale sync detection (task S06, requirement N12: reliable sales monitoring). PURE: the caller passes `now` and the facts it read.
//
// Per connected account and per kind of sync (`orders`: the order poll, `reconcile`: the hourly listing check) the question is "has it SUCCEEDED recently?".
//  - The reference instant is the last success, or, before the first one, the connection time (the clock starts when the account was connected).
//  - The threshold is 2 poll intervals by default (`DEFAULT_STALE_FACTOR`, N12) and configurable through the internal setting `sync.stale`
//    (`{ ordersSeconds?, reconcileSeconds? }`). Reconciliation runs hourly, so its default is 2 hours.
//  - PROVIDER LATENCY IS NOT OUR STALE: past the threshold, an account that is inside a provider-requested wait (rate limit, or the provider answering
//    `unavailable`, `RateLimitState`) plus one interval of grace for the retried run, is `provider_delay`, shown as such and NEVER alerted. Our own failure to
//    run (worker down, a bug, a failing poll that is not a provider wait) is `stale`.
//  - One stale EPISODE = the same reference instant: its label (`episode`) is `<scope>-<epoch seconds of the reference>`. It stays the same while nothing
//    succeeds and changes when a success moves the reference, so a notification keyed by it is sent once per episode and never repeated (docs/notifications.md).
import { DEFAULT_POLL_INTERVAL_SECONDS } from './orders.ts'
import { isRateLimited, type RateLimitState } from './rate-limit.ts'

export const SYNC_SCOPES = ['orders', 'reconcile'] as const
export type SyncScope = (typeof SYNC_SCOPES)[number]
/** Internal settings key (hidden from generic listings like `telegram.*`, `orders.poll`). */
export const SYNC_STALE_SETTING_KEY = 'sync.stale'
export const DEFAULT_STALE_FACTOR = 2
export const RECONCILE_INTERVAL_SECONDS = 3600
export const MIN_STALE_SECONDS = 60
export const MAX_STALE_SECONDS = 7 * 86_400

export type StaleThresholds = { readonly orders: number; readonly reconcile: number }

const inRange = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= MIN_STALE_SECONDS && v <= MAX_STALE_SECONDS

/** Thresholds in seconds from the stored `sync.stale` value and the order poll interval; a missing or invalid field falls back to 2 intervals. */
export function staleThresholds(value: unknown, pollIntervalSeconds: number = DEFAULT_POLL_INTERVAL_SECONDS): StaleThresholds {
  const o = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  return {
    orders: inRange(o.ordersSeconds) ? o.ordersSeconds : DEFAULT_STALE_FACTOR * pollIntervalSeconds,
    reconcile: inRange(o.reconcileSeconds) ? o.reconcileSeconds : DEFAULT_STALE_FACTOR * RECONCILE_INTERVAL_SECONDS,
  }
}

export type SyncState = 'ok' | 'stale' | 'provider_delay'
export type SyncFacts = {
  readonly scope: SyncScope
  /** The last successful run (null: none yet). */
  readonly lastSuccessAt: Date | null
  /** When the account was connected: the reference before the first success. */
  readonly since: Date
  /** The account's provider-requested wait, if any. */
  readonly limited: RateLimitState | null
}
export type SyncVerdict = {
  readonly state: SyncState
  /** Seconds since the reference instant. */
  readonly ageSeconds: number
  readonly thresholdSeconds: number
  /** Why the provider is blamed (`provider_delay` only). */
  readonly cause: 'rate_limited' | 'unavailable' | null
  /** The stale episode label: stable until a success moves the reference. */
  readonly episode: string
}

export function evaluateSync(facts: SyncFacts, now: Date, thresholdSeconds: number, intervalSeconds: number): SyncVerdict {
  const reference = facts.lastSuccessAt ?? facts.since
  const ageSeconds = Math.max(0, Math.floor((now.getTime() - reference.getTime()) / 1000))
  const episode = `${facts.scope}-${Math.floor(reference.getTime() / 1000)}`
  if (ageSeconds <= thresholdSeconds) return { state: 'ok', ageSeconds, thresholdSeconds, cause: null, episode }
  // Inside the provider's wait, or within one interval after it (the retried run has not had its turn yet): the provider's delay, not our stale.
  const waiting = facts.limited !== null && (isRateLimited(facts.limited, now) || now.getTime() - Date.parse(facts.limited.until) <= intervalSeconds * 1000)
  if (waiting) return { state: 'provider_delay', ageSeconds, thresholdSeconds, cause: facts.limited!.code, episode }
  return { state: 'stale', ageSeconds, thresholdSeconds, cause: null, episode }
}

/** The sentence the banner shows for the stale accounts (counts only, no account name: the details are on the Settings screen). */
export const staleSyncSentence = (count: number): string => (count === 1 ? 'Order or listing sync is behind for 1 marketplace account.' : `Order or listing sync is behind for ${count} marketplace accounts.`)
