// Storage housekeeping tasks (task C03; I03 review). `storage.sweep_tmp` removes stale temp files of the storage root and
// reschedules itself every 6 hours (an APPLICATION schedule, like every schedule in this worker: docs/worker.md). `storage.report_orphans`
// is REPORT-ONLY: it lists nothing for deletion and deletes nothing; deletion stays an explicit, separate, age-limited call
// (`deleteOrphans` in @marketplace/storage) made by a person.
import { sql } from 'drizzle-orm'
import { enqueueJob, knownImageKeys, workspaces, type Db } from '@marketplace/db'
import { findOrphans } from '@marketplace/storage'
import type { TaskHandler } from './types.ts'

export const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000
/** A temp file older than this cannot belong to a write in progress (a write finishes in seconds; 25 MiB at a crawl in minutes). */
export const TMP_MAX_AGE_MS = 60 * 60 * 1000
export const SWEEP_JOB_KEY = 'sweep'
/** The report lists the whole store and reads every image row: at most one SUCCESSFUL run per hour (accepted residual: a burst of enqueues is cheap no-ops). */
export const REPORT_MIN_INTERVAL_MS = 60 * 60 * 1000

/** The single workspace's id (the system has exactly one), or null before the owner has set it up. */
async function theWorkspaceId(db: Db): Promise<string | null> {
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).limit(1)
  return row?.id ?? null
}

/**
 * Seeds the sweep chain, idempotently: `preserve_run_at` keeps the run time of a pending job that has not run yet, so calling this at
 * every worker start never pushes the schedule out or doubles it (one job per key). Returns false when there is no workspace yet
 * (the caller tries again later).
 */
export async function ensureSweepScheduled(db: Db, now: Date = new Date()): Promise<boolean> {
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return false
  await db.transaction((tx) =>
    enqueueJob(tx, { workspaceId, task: 'storage.sweep_tmp', payload: {}, jobKey: SWEEP_JOB_KEY, keyMode: 'preserve_run_at', runAt: new Date(now.getTime() + 60_000) }),
  )
  return true
}

export const storageSweepTmp: TaskHandler<'storage.sweep_tmp'> = async (_payload, context) => {
  const { db, services } = context
  // Reschedule FIRST: the chain must survive a failing sweep (the retries of this job re-run the sweep, not the chain).
  const workspaceId = await theWorkspaceId(db)
  if (workspaceId) {
    await db.transaction((tx) =>
      enqueueJob(tx, { workspaceId, task: 'storage.sweep_tmp', payload: {}, jobKey: SWEEP_JOB_KEY, keyMode: 'replace', runAt: new Date(Date.now() + SWEEP_INTERVAL_MS) }),
    )
  }
  if (!services.sweepTmp) throw new Error('storage is not configured')
  const removed = await services.sweepTmp(TMP_MAX_AGE_MS)
  context.log(`tmp sweep removed ${removed} stale file(s)`)
}

export const storageReportOrphans: TaskHandler<'storage.report_orphans'> = async ({ olderThanMs }, context) => {
  const { db, services } = context
  if (!services.storage) throw new Error('storage is not configured')
  const recent = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from job_records where job_type = 'storage.report_orphans' and status = 'succeeded' and finished_at > now() - (${REPORT_MIN_INTERVAL_MS}::bigint * interval '1 millisecond')`,
  )
  if ((recent.rows[0]?.n ?? 0) > 0) {
    context.log('orphan report skipped: one ran within the last hour')
    return
  }
  const known = await knownImageKeys(db)
  const cutoff = Date.now() - olderThanMs
  const orphans = findOrphans(await services.storage.list(), known).filter((entry) => entry.mtimeMs <= cutoff)
  const bytes = orphans.reduce((sum, entry) => sum + entry.bytes, 0)
  // Counts only: keys carry workspace and product ids and the report must stay safe to read in a log. Nothing is deleted.
  context.log(`orphan report: ${orphans.length} object(s) older than ${Math.round(olderThanMs / 3_600_000)} h, ${bytes} bytes, not referenced by any image row (report only, nothing deleted)`)
}

