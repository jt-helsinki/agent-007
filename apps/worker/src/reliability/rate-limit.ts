// The worker's side of the shared rate-limit policy (task S06): ONE place that turns "the provider said wait" into a delay and a per-account state, so the
// order poller, reconciliation, the listing commands and the quantity sync no longer keep their own copies. The pure rules are `@marketplace/domain`
// (rate-limit.ts), the stored state is `@marketplace/db` (rate-limit.ts); see docs/worker.md *Reliability*.
import { clearRateLimit, recordJobRetry, recordRateLimit, type Db } from '@marketplace/db'
import type { RateLimitCode } from '@marketplace/domain'

/** An adapter error code that asks for a wait: `rate_limited` stays itself, anything else that is retryable counts as the provider being unavailable. */
export const limitCodeOf = (code: string): RateLimitCode => (code === 'rate_limited' ? 'rate_limited' : 'unavailable')

/** The job that is deferring (`TaskContext`: `jobId`, `attempt`, `maxAttempts`); when given, the deferral is written to the retry ledger. */
export type DeferringJob = { readonly jobId: string; readonly attempt: number; readonly maxAttempts: number }

/** Records one more limit of the account and returns the wait in milliseconds (the provider's hint honoured, escalated, jittered, capped). */
export async function rateLimitDelayMs(db: Db, input: { workspaceId: string; accountId: string; code: string; hintSeconds: number | undefined; now?: Date; job?: DeferringJob }): Promise<number> {
  const now = input.now ?? new Date()
  const code = limitCodeOf(input.code)
  const { delayMs } = await recordRateLimit(db, { workspaceId: input.workspaceId, accountId: input.accountId, code, hintSeconds: input.hintSeconds, now })
  if (input.job) await noteDeferred(db, input.job, code, new Date(now.getTime() + delayMs))
  return delayMs
}

/** Writes a `deferred` event (the attempt was not spent; a follow-up runs at `nextRunAt`). Best effort. */
export const noteDeferred = (db: Db, job: DeferringJob, reasonCode: string, nextRunAt: Date | null): Promise<unknown> =>
  recordJobRetry(db, job.jobId, { attempt: job.attempt, maxAttempts: job.maxAttempts, reasonCode, outcome: 'deferred', nextRunAt }).catch(() => undefined)

/** The account answered normally: forget its rate-limit state. */
export const noteProviderAnswered = (db: Db, workspaceId: string, accountId: string): Promise<void> => clearRateLimit(db, workspaceId, accountId)
