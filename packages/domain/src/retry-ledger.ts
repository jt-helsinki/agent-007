// The retry ledger vocabulary (task S06): what one retry event records and how an error becomes a FIXED reason code. PURE.
// A retry event is a row of `job_retry_events` (`@marketplace/db` retry-ledger.ts): job type, attempt, a fixed reason code, the next run time and an outcome.
// It NEVER holds a payload, a title, a provider message or a chat id: only codes from this vocabulary, so nothing sensitive can reach it, whatever an error says.

export const RETRY_OUTCOMES = ['retry_scheduled', 'deferred', 'exhausted', 'non_retryable'] as const
/**
 * - `retry_scheduled`: the attempt failed and the queue will try again at `next_run_at` (Graphile backoff); the attempt was spent.
 * - `deferred`: the provider asked us to wait (rate limit, outage): the job finished and a follow-up is queued at `next_run_at`; the attempt budget was NOT spent.
 * - `exhausted`: the last attempt failed; the job is `failed` in the ledger and nothing is queued.
 * - `non_retryable`: the error can never succeed (bad payload, missing row): final in one attempt.
 */
export type RetryOutcome = (typeof RETRY_OUTCOMES)[number]

/** The fixed reason codes. An error maps to one of these or to `handler_error`; free text never becomes a code. */
export const RETRY_REASON_CODES = [
  // adapter error codes (packages/integrations errors.ts)
  'auth_expired', 'rate_limited', 'validation_rejected', 'not_found', 'conflict', 'stale_revision', 'duplicate', 'timeout_after_write', 'unavailable', 'unsupported_capability', 'internal',
  // the worker and the database
  'handler_error', 'timeout', 'aborted', 'db_deadlock', 'db_serialization', 'db_error', 'vault_unavailable', 'provider_error', 'busy', 'unknown_task', 'invalid_payload', 'non_retryable',
  'reconcile_not_applied', 'reconcile_failed', 'sync_waiting',
] as const
export type RetryReasonCode = (typeof RETRY_REASON_CODES)[number]
const REASONS: ReadonlySet<string> = new Set(RETRY_REASON_CODES)
export const isRetryReasonCode = (code: string): code is RetryReasonCode => REASONS.has(code)

/** SQLSTATE 40P01 (deadlock detected) and 40001 (serialization failure): safe to retry at once. */
export const isRetryableDbError = (error: unknown): boolean => {
  const e = typeof error === 'object' && error !== null ? (error as { code?: unknown; cause?: { code?: unknown } }) : {}
  const code = e.cause?.code ?? e.code // drizzle wraps the driver error in `cause`
  return code === '40P01' || code === '40001'
}

/**
 * The fixed reason code of a failure. Looks only at structure, never at free text: a `code` property (a SQLSTATE or one of ours), an error name, or the
 * trailing `: <code>` of a handler's own message (`orders poll: internal`) when that token is in the vocabulary. Anything else is `handler_error`.
 */
export function retryReasonCode(error: unknown): RetryReasonCode {
  if (typeof error !== 'object' || error === null) return 'handler_error'
  const { code, name, message } = error as { code?: unknown; name?: unknown; message?: unknown }
  if (code === '40P01') return 'db_deadlock'
  if (code === '40001') return 'db_serialization'
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return 'db_error'
  if (typeof code === 'string' && isRetryReasonCode(code)) return code
  if (name === 'TimeoutError') return 'timeout'
  if (name === 'AbortError') return 'aborted'
  if (typeof message === 'string') {
    const tail = /:\s*([a-z][a-z0-9_]{1,40})$/.exec(message)?.[1]
    if (tail !== undefined && isRetryReasonCode(tail)) return tail
  }
  return 'handler_error'
}

/** How long retry events are kept (the table is a diagnostic aid, not history): `pruneRetryEvents` deletes older rows. */
export const RETRY_EVENT_RETENTION_DAYS = 30
