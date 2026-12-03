import type { TaskList } from 'graphile-worker'
import {
  assertSafePayload,
  describeError,
  JobError,
  markJobAttemptFailed,
  markJobRunning,
  markJobSucceeded,
  NonRetryableError,
  parsePayload,
  recordJobRetry,
  type Db,
  type TaskName,
} from '@marketplace/db'
import { retryReasonCode } from '@marketplace/domain'
import { causeOf } from './cause.ts'
import type { WorkerServices } from './media/services.ts'
import type { TaskHandlers } from './tasks/index.ts'

export type BuildOptions = {
  /** Catalogue tasks registered in this environment (test aids only when enabled). */
  enabled: readonly TaskName[]
  /** Task identifiers found in the queue that this worker does not know: each fails in ONE attempt instead of waiting forever. */
  unknown?: readonly string[]
  secrets?: readonly string[]
  services: WorkerServices
  log?: (line: string) => void
}

/**
 * Wraps every enabled catalogue handler for Graphile Worker and keeps the application ledger (`job_records`) in step. The order matters:
 * the ledger is updated BEFORE Graphile is told the outcome, so a crash in between re-runs the job (at-least-once) instead of
 * losing the record. A failed ledger write fails the attempt (the job is retried; handlers are idempotent).
 *
 * A NonRetryableError, an invalid payload and an unknown task are final: the ledger row becomes `failed` and the job is COMPLETED
 * (returned normally) so Graphile does not retry it. Any other error retries with backoff.
 *
 * Errors leave this function as ONE redacted line (`Name: short message`, no stack): Graphile stores and logs the message of what
 * is thrown, so the original error (which may quote a payload value, a URL or a credential) must never get that far.
 */
export function buildTaskList(handlers: TaskHandlers, db: Db, options: BuildOptions): TaskList {
  const secrets = options.secrets ?? []
  const log = options.log ?? ((line: string) => console.log(line))
  const list: TaskList = {}

  const run =
    (name: string, handler: ((payload: unknown, context: unknown) => Promise<void>) | undefined): TaskList[string] =>
    async (rawPayload, helpers) => {
      const job = helpers.job
      const jobId = String(job.id)
      const attempt = job.attempts
      let correlationId: string | null = null
      try {
        if (!handler) throw new NonRetryableError(`unknown task "${name.slice(0, 60)}"`)
        assertSafePayload(rawPayload) // the enqueue side validated it; a job added by hand may not have been
        const payload = parsePayload(name as TaskName, rawPayload)
        const marked = await markJobRunning(db, jobId, attempt)
        correlationId = marked?.correlationId ?? null
        const tag = `worker: ${name} job ${jobId}${correlationId ? ` corr=${describeError(correlationId, secrets).replace(/^Error: /, '')}` : ''}`
        await handler(payload, {
          db,
          services: options.services,
          jobId,
          attempt,
          maxAttempts: job.max_attempts,
          correlationId,
          abortSignal: helpers.abortSignal,
          log: (message: string) => log(`${tag}: ${describeError(message, secrets).replace(/^Error: /, '')}`),
        })
        await markJobSucceeded(db, jobId, attempt)
      } catch (error) {
        const safe = describeError(error, secrets)
        // A bad payload will never become good by waiting: treat it like an explicit NonRetryableError.
        const final = error instanceof NonRetryableError || (error instanceof JobError && error.code === 'invalid_payload')
        try {
          // The retry ledger (task S06): one row per failed attempt, a FIXED reason code only (never the error text), written BEFORE the job's ledger row changes state so that
          // nothing happens between the final state becoming visible and Graphile being told. Best effort: a failed write must not change the outcome.
          const exhausted = !final && attempt >= job.max_attempts
          await recordJobRetry(db, jobId, { attempt, maxAttempts: job.max_attempts, reasonCode: final ? (error instanceof NonRetryableError ? 'non_retryable' : 'invalid_payload') : retryReasonCode(error), outcome: final ? 'non_retryable' : exhausted ? 'exhausted' : 'retry_scheduled' }).catch((ledgerError: unknown) => void log(`worker: could not record the retry for job ${jobId}: ${causeOf(ledgerError)}`))
          await markJobAttemptFailed(db, jobId, attempt, job.max_attempts, error, secrets, final)
        } catch (ledgerError) {
          log(`worker: could not update the job ledger for job ${jobId}: ${describeError(ledgerError, secrets)}`)
        }
        if (final) {
          log(`worker: job ${jobId} (${name}) failed without retry: ${safe}${correlationId ? ` corr=${describeError(correlationId, secrets).replace(/^Error: /, '')}` : ''}`)
          return // completing the job is what stops the retries
        }
        const redacted = new Error(safe)
        redacted.name = 'TaskError'
        redacted.stack = undefined // Graphile prints and stores what we throw: nothing but the redacted line
        throw redacted
      }
    }

  for (const name of options.enabled) list[name] = run(name, handlers[name] as (payload: unknown, context: unknown) => Promise<void>)
  for (const name of options.unknown ?? []) if (!(name in list)) list[name] = run(name, undefined)
  return list
}
