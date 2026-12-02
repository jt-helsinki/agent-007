// Report export tasks (task RPT03): `reports.generate_export` (one export, see ../exports/generate.ts) and the hourly, self-rescheduling
// `reports.sweep_exports` that deletes the files of expired exports and marks them `expired`, and fails exports stuck open. A file that cannot be
// deleted is NOT marked expired (the next sweep tries again) and the run FAILS visibly after the others were processed.
import {
  enqueueJob, EXPORT_SWEEP_INTERVAL_MS, EXPORT_SWEEP_JOB_KEY, failStuckReportExports, listExpiredExports, markReportExportExpired, pruneSavedReportRuns, runDueSavedReports, SAVED_REPORT_SCHEDULE_INTERVAL_MS,
  SAVED_REPORT_SCHEDULE_JOB_KEY, workspaces, type Db,
} from '@marketplace/db'
import { EXPORT_STUCK_MS } from '@marketplace/domain'
import { causeOf, generateExport } from '../exports/generate.ts'
import type { TaskHandler } from './types.ts'

export const reportsGenerateExport: TaskHandler<'reports.generate_export'> = async (payload, context) => {
  await generateExport(payload, context)
}

async function theWorkspaceId(db: Db): Promise<string | null> {
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).limit(1)
  return row?.id ?? null
}

/** Seeds the sweep chain, idempotently (`preserve_run_at`). False before the owner has set up the workspace (the caller retries later). */
export async function ensureExportSweepScheduled(db: Db, now: Date = new Date()): Promise<boolean> {
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return false
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'reports.sweep_exports', payload: {}, jobKey: EXPORT_SWEEP_JOB_KEY, keyMode: 'preserve_run_at', runAt: new Date(now.getTime() + 2 * 60_000) }))
  return true
}

export const reportsSweepExports: TaskHandler<'reports.sweep_exports'> = async (_payload, context) => {
  const { db, services, log } = context
  // Reschedule FIRST: the chain must survive a failing sweep.
  const workspaceId = await theWorkspaceId(db)
  if (workspaceId) {
    await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'reports.sweep_exports', payload: {}, jobKey: EXPORT_SWEEP_JOB_KEY, keyMode: 'replace', runAt: new Date(Date.now() + EXPORT_SWEEP_INTERVAL_MS) }))
  }
  const stuck = await failStuckReportExports(db, EXPORT_STUCK_MS)
  if (stuck > 0) log(`export sweep: ${stuck} stuck export(s) marked failed (timed_out)`)
  const expired = await listExpiredExports(db, 50)
  if (expired.length === 0) return
  if (!services.storage) throw new Error('storage is not configured')
  let deleted = 0
  let failures = 0
  for (const item of expired) {
    try {
      await services.storage.delete(item.storageKey) // false = the file was already gone: the row is still finished
      if (await markReportExportExpired(db, item.workspaceId, item.id)) deleted += 1
    } catch (error) {
      failures += 1
      log(`export sweep: could not expire one export: ${causeOf(error)}`)
    }
  }
  log(`export sweep: ${deleted} expired export(s) removed, ${failures} failed`)
  if (failures > 0) throw new Error(`${failures} expired export file(s) could not be removed`)
}

/** Seeds the schedule chain of saved reports (task RPT04), idempotently. False before the owner has set up the workspace. */
export async function ensureReportSchedulesScheduled(db: Db, now: Date = new Date()): Promise<boolean> {
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return false
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'reports.run_schedules', payload: {}, jobKey: SAVED_REPORT_SCHEDULE_JOB_KEY, keyMode: 'preserve_run_at', runAt: new Date(now.getTime() + 60_000) }))
  return true
}

/**
 * Task RPT04, every 5 minutes. Reschedules itself FIRST (a failing run never breaks the chain), then starts every due schedule: one RPT03 export each, under a row lock and a unique
 * (saved report, instant) key, so a redelivery or a crash creates nothing twice. A missed run (downtime) runs ONCE and is noted. One schedule failing does not stop the others; the
 * cause (class and code only) is logged and the job FAILS, so the failure is visible in the automation centre and the schedule is tried again at the next tick.
 */
export const reportsRunSchedules: TaskHandler<'reports.run_schedules'> = async (_payload, context) => {
  const { db, log } = context
  const workspaceId = await theWorkspaceId(db)
  if (workspaceId) {
    await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'reports.run_schedules', payload: {}, jobKey: SAVED_REPORT_SCHEDULE_JOB_KEY, keyMode: 'replace', runAt: new Date(Date.now() + SAVED_REPORT_SCHEDULE_INTERVAL_MS) }))
  }
  const summary = await runDueSavedReports(db, new Date())
  log(`report schedules: ${summary.queued} started (${summary.caughtUp} after a missed run), ${summary.disabled} switched off, ${summary.alreadyRun} already run, ${summary.failures.length} failed`)
  for (const failure of summary.failures) log(`report schedule failed: ${causeOf(failure)}`)
  const pruned = await pruneSavedReportRuns(db)
  if (pruned > 0) log(`report schedules: ${pruned} old run link(s) removed`)
  if (summary.failures.length > 0) throw new Error(`${summary.failures.length} scheduled report(s) could not be started`)
}
