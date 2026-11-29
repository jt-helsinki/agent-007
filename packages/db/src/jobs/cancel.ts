import { and, eq, sql } from 'drizzle-orm'
import { jobRecords } from '../schema/operations.ts'
import type { DbOrTx } from '../client.ts'
import { GRAPHILE_SCHEMA } from './constants.ts'
import type { TaskName } from './catalogue.ts'

/**
 * Removes the PENDING job stored under `<task>:<jobKey>` (the same key `enqueueJob` built) and marks its ledger row `cancelled`, on the
 * caller's connection (so inside a transaction both vanish or both stay). Graphile's `remove_job` does not stop a job that is already
 * RUNNING (it is locked): such a job finishes, so handlers must recheck their own state (docs/worker.md). Returns whether a pending
 * job was removed. Idempotent: a second call finds nothing and returns false.
 */
export async function cancelJobByKey(db: DbOrTx, input: { workspaceId: string; task: TaskName; jobKey: string }): Promise<boolean> {
  const removed = await db.execute<{ id: string }>(sql`select id::text as id from ${sql.identifier(GRAPHILE_SCHEMA)}.remove_job(${`${input.task}:${input.jobKey}`}::text)`)
  const queueJobId = removed.rows[0]?.id
  if (!queueJobId) return false
  await db
    .update(jobRecords)
    .set({ status: 'cancelled', finishedAt: sql`now()`, version: sql`${jobRecords.version} + 1` })
    .where(and(eq(jobRecords.workspaceId, input.workspaceId), eq(jobRecords.queueJobId, queueJobId), eq(jobRecords.status, 'queued')))
  return true
}
