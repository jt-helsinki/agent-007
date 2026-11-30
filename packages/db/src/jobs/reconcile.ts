import { and, eq, inArray, sql } from 'drizzle-orm'
import { jobRecords } from '../schema/operations.ts'
import { workspaces } from '../schema/workspace.ts'
import type { Db } from '../client.ts'
import { isTaskName } from './catalogue.ts'
import { GRAPHILE_SCHEMA } from './constants.ts'
import { scrubText } from './redact.ts'

type QueueJob = {
  id: string
  task_identifier: string
  attempts: number
  max_attempts: number
  last_error: string | null
  run_at: string // raw `execute` returns timestamps as strings
  priority: number
  queue_name: string | null
  locked_at: string | null
}

export type ReconcileResult = {
  /** Ledger rows that were queued/running but whose queue job is gone (completed or removed without a terminal ledger state): now `failed`. */
  lost: string[]
  /** Ledger rows whose queue job exhausted its attempts (permanently failed) but still said queued/running: now `failed`. */
  failedFromQueue: string[]
  /** Ledger rows that said `running` while the queue job is unlocked (the worker died): now `queued` again, the job will run. */
  requeued: string[]
  /** Queue jobs (Graphile ids) with no ledger row (added without `enqueueJob`): a ledger row was created for each. */
  adopted: string[]
  /** Queue jobs with no ledger row that could NOT be adopted (no workspace row yet). */
  untracked: string[]
}

/**
 * Compares the application ledger (`job_records`) with Graphile's queue and repairs the differences, in both directions. Graphile
 * deletes finished jobs and the ledger is written in the same transaction as the enqueue, so the two should agree except after a
 * crash or a manual change. Reads only Graphile's public `jobs` view. The payload is not stored in the ledger, so a lost job
 * cannot be re-enqueued here: the caller (OPS01, or the owning feature) decides from `job_type` and the entity. Safe to run
 * repeatedly and concurrently with the worker (each repair is a conditional update).
 */
export async function reconcileJobLedger(db: Db): Promise<ReconcileResult> {
  return db.transaction(async (tx) => {
    const result: ReconcileResult = { lost: [], failedFromQueue: [], requeued: [], adopted: [], untracked: [] }
    const queue = (
      await tx.execute<QueueJob>(
        sql`select id::text as id, task_identifier, attempts, max_attempts, last_error, run_at, priority, queue_name, locked_at from ${sql.identifier(GRAPHILE_SCHEMA)}.jobs`,
      )
    ).rows
    const byId = new Map(queue.map((j) => [j.id, j]))

    const open = await tx
      .select({ id: jobRecords.id, queueJobId: jobRecords.queueJobId, status: jobRecords.status })
      .from(jobRecords)
      .where(inArray(jobRecords.status, ['queued', 'running']))
    for (const row of open) {
      if (row.queueJobId === null) continue // never handed to the queue: not ours to judge
      const job = byId.get(row.queueJobId)
      const stillOpen = and(eq(jobRecords.id, row.id), inArray(jobRecords.status, ['queued', 'running']))
      if (!job) {
        await tx
          .update(jobRecords)
          .set({ status: 'failed', finishedAt: sql`now()`, lastError: 'ReconcileLost: the queue job vanished without a terminal ledger state' })
          .where(stillOpen)
        result.lost.push(row.id)
      } else if (job.locked_at === null && job.attempts >= job.max_attempts) {
        await tx
          .update(jobRecords)
          // Stryker disable next-line ArrayDeclaration: the second argument lists extra literal secrets to remove; a placeholder entry never occurs in a queue error
          .set({ status: 'failed', attempts: job.attempts, finishedAt: sql`now()`, lastError: scrubText(job.last_error ?? 'attempts exhausted', [], 300) })
          .where(stillOpen)
        result.failedFromQueue.push(row.id)
      } else if (job.locked_at === null && row.status === 'running') {
        await tx.update(jobRecords).set({ status: 'queued', runAt: new Date(job.run_at) }).where(and(eq(jobRecords.id, row.id), eq(jobRecords.status, 'running')))
        result.requeued.push(row.id)
      }
    }

    const known = new Set(
      (await tx.select({ q: jobRecords.queueJobId }).from(jobRecords).where(inArray(jobRecords.queueJobId, queue.map((j) => j.id)))).map((r) => r.q),
    )
    const missing = queue.filter((j) => !known.has(j.id))
    // Stryker disable next-line ConditionalExpression,EqualityOperator: an optimisation: with nothing missing the loop below does nothing and the workspace lookup is merely skipped
    if (missing.length > 0) {
      const [workspace] = await tx.select({ id: workspaces.id }).from(workspaces).limit(1)
      for (const job of missing) {
        if (!workspace) {
          result.untracked.push(job.id)
          continue
        }
        await tx.insert(jobRecords).values({
          workspaceId: workspace.id,
          jobType: isTaskName(job.task_identifier) ? job.task_identifier : 'unknown', // never copy an arbitrary identifier into the ledger
          queueJobId: job.id,
          queueName: job.queue_name,
          status: job.locked_at ? 'running' : job.attempts >= job.max_attempts ? 'failed' : 'queued',
          priority: job.priority,
          attempts: job.attempts,
          maxAttempts: job.max_attempts,
          runAt: new Date(job.run_at),
          lastError: 'ReconcileAdopted: queue job had no ledger row',
        })
        result.adopted.push(job.id)
      }
    }
    return result
  })
}
