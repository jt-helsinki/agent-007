import { and, eq, sql } from 'drizzle-orm'
import { jobRecords } from '../schema/operations.ts'
import type { Db } from '../client.ts'
import { describeError } from './redact.ts'

// Ledger updates made by the worker as a job moves through its life. All are keyed by Graphile's job id (`queue_job_id`), which is
// unique across the single workspace. They run BEFORE Graphile is told the outcome (the worker awaits them inside the task
// wrapper), so a crash between the two re-runs the job (at-least-once) rather than losing the record.
//
// States: queued (waiting; after a failed attempt it is queued again with `run_at` = next attempt) -> running -> succeeded, or
// failed (attempts exhausted or NonRetryableError, final). `cancelled` is not set by anything in I04 (reserved for a future cancel operation). `attempts` counts started attempts.

/** Returns the ledger row's correlation id (null when it has none), or undefined when there is no ledger row for the job. */
export async function markJobRunning(db: Db, queueJobId: string, attempts: number): Promise<{ correlationId: string | null } | undefined> {
  const rows = await db
    .update(jobRecords)
    .set({ status: 'running', attempts, startedAt: sql`now()`, finishedAt: null })
    .where(eq(jobRecords.queueJobId, queueJobId))
    .returning({ correlationId: jobRecords.correlationId })
  return rows[0]
}

export async function markJobSucceeded(db: Db, queueJobId: string, attempts: number): Promise<void> {
  await db
    .update(jobRecords)
    .set({ status: 'succeeded', attempts, finishedAt: sql`now()` })
    .where(eq(jobRecords.queueJobId, queueJobId))
}

/**
 * A failed attempt. If it was the last one (`attempts >= maxAttempts`) the row becomes `failed` and final; otherwise it goes back
 * to `queued` with `run_at` set to Graphile's next attempt time, `now + exp(least(attempts, 10))` seconds (the same formula
 * Graphile applies; the queue's own `run_at` is authoritative and reconciliation can resync).
 */
// Stryker disable next-line ArrayDeclaration: the default list of extra secrets: a placeholder entry never occurs in an error message
export async function markJobAttemptFailed(db: Db, queueJobId: string, attempts: number, maxAttempts: number, error: unknown, secrets: readonly string[] = [], forceFinal = false): Promise<'retrying' | 'failed'> {
  const final = forceFinal || attempts >= maxAttempts
  const lastError = describeError(error, secrets)
  await db
    .update(jobRecords)
    .set(
      final
        ? { status: 'failed', attempts, lastError, finishedAt: sql`now()` }
        : { status: 'queued', attempts, lastError, runAt: sql`now() + (exp(least(${attempts}::int, 10)) * interval '1 second')` },
    )
    .where(and(eq(jobRecords.queueJobId, queueJobId)))
  return final ? 'failed' : 'retrying'
}
