// One shared policy for "the provider asked us to wait" (task S06): `rate_limited` and `unavailable` answers with an optional `retryAfterSeconds`
// hint, for the order poller, reconciliation, the listing commands and the quantity sync. PURE: no clock and no randomness of its own (the caller passes
// `now` and `random`), so every rule here is a plain function.
//
// The rules, in one place:
//  - HONOUR the hint: the wait is never shorter than the provider's hint (bounded to 10 s .. 1 h, 60 s without a hint: `retryDelayMs`).
//  - ESCALATE: a limit that follows another within the decay window doubles the wait each time (at most 2^5 = 32 times the hint), because the
//    provider evidently did not mean the first hint.
//  - JITTER: up to +20 % on top, so accounts (and jobs) that were limited together do not come back together. Jitter only ever ADDS.
//  - CAP: never more than 1 hour.
//  - STATE per account (`RateLimitState`: when to come back, how many in a row, which code, when it was recorded): it lives in the database
//    (`@marketplace/db` rate-limit.ts) so every job of the account and the stale-sync alert see it. It decays: a limit more than 2 h after the
//    last one starts again at 1. A success clears it.
// A rate-limited run does NOT spend the job's attempt budget (the caller finishes the job and queues a follow-up at `until`), and one account's
// state never delays another account.
import { retryDelayMs } from './listing-commands.ts'

export const RATE_LIMIT_MAX_DELAY_MS = 3_600_000
export const RATE_LIMIT_JITTER_RATIO = 0.2
export const RATE_LIMIT_MAX_DOUBLINGS = 5
/** A limit recorded longer ago than this (counted from the end of its wait) no longer counts as "in a row". */
export const RATE_LIMIT_DECAY_MS = 2 * 3_600_000

export const RATE_LIMIT_CODES = ['rate_limited', 'unavailable'] as const
export type RateLimitCode = (typeof RATE_LIMIT_CODES)[number]
export type RateLimitState = { readonly until: string; readonly consecutive: number; readonly code: RateLimitCode; readonly at: string }

/** The wait for the `consecutive`-th limit in a row (1 = the first), from the provider's hint. `random` returns [0, 1). Result: whole milliseconds, 10 s .. 1 h. */
export function rateLimitDelayMs(input: { readonly hintSeconds: number | undefined; readonly consecutive: number; readonly random: () => number }): number {
  const base = retryDelayMs(input.hintSeconds)
  const doublings = Math.min(RATE_LIMIT_MAX_DOUBLINGS, Math.max(0, Math.trunc(input.consecutive) - 1))
  const jitter = 1 + RATE_LIMIT_JITTER_RATIO * Math.min(1, Math.max(0, input.random()))
  return Math.min(RATE_LIMIT_MAX_DELAY_MS, Math.round(base * 2 ** doublings * jitter))
}

/** Reads a stored value; anything malformed is "no state". */
export function parseRateLimitState(value: unknown): RateLimitState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const valid = (s: unknown): s is string => typeof s === 'string' && Number.isFinite(Date.parse(s))
  if (!valid(v.until) || !valid(v.at) || typeof v.consecutive !== 'number' || !Number.isInteger(v.consecutive) || v.consecutive < 1 || v.consecutive > 1000) return null
  if (!(RATE_LIMIT_CODES as readonly unknown[]).includes(v.code)) return null
  return { until: v.until, consecutive: v.consecutive, code: v.code as RateLimitCode, at: v.at }
}

/** The state after a new limit at `now`: the count continues while the previous limit is recent, else starts at 1. */
export function nextRateLimitState(
  previous: RateLimitState | null,
  input: { readonly now: Date; readonly code: RateLimitCode; readonly hintSeconds: number | undefined; readonly random: () => number },
): { readonly state: RateLimitState; readonly delayMs: number } {
  const recent = previous !== null && input.now.getTime() - Date.parse(previous.until) < RATE_LIMIT_DECAY_MS
  const consecutive = recent ? previous.consecutive + 1 : 1
  const delayMs = rateLimitDelayMs({ hintSeconds: input.hintSeconds, consecutive, random: input.random })
  return { delayMs, state: { until: new Date(input.now.getTime() + delayMs).toISOString(), consecutive, code: input.code, at: input.now.toISOString() } }
}

/** Is the account still inside its wait? */
export const isRateLimited = (state: RateLimitState | null, now: Date): boolean => state !== null && Date.parse(state.until) > now.getTime()

/** Milliseconds until the wait ends (0 when it is over or there is no state). */
export const rateLimitRemainingMs = (state: RateLimitState | null, now: Date): number => (state === null ? 0 : Math.max(0, Date.parse(state.until) - now.getTime()))
