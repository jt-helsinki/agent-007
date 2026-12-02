// Saved and scheduled reports (task RPT04): the repository behind `saved_reports` and `saved_report_runs`. Nothing here authenticates: the web core passes `context.workspace.id`
// and `context.user.id`; the scheduler (`runDueSavedReports`) is called by the worker only. Every write records ONE audit event in its transaction (ids, counts and codes only: no
// report name, no filter text). A run is ALWAYS an RPT03 export (`createReportExportTx`): generation, retention, the fixed error codes and the authorised download are reused.
// Lock order is saved report, then workspace (the export creation locks the workspace row), everywhere, so no two paths can deadlock.
import { and, asc, desc, eq, inArray, lte, ne, sql } from 'drizzle-orm'
import {
  EXPORT_FORMATS, isScopeProblem, normaliseReportName, normaliseSavedScope, nextScheduledRun, parseSavedScope, resolveSavedScope, SAVED_REPORT_MAX, SAVED_REPORT_MAX_SCHEDULES,
  SAVED_REPORT_RUN_HISTORY_LIMIT, SAVED_REPORT_SCOPE_VERSION, scheduledRunsBetween, validateSchedule,
  type ExportFormat, type MetricId, type ReportSchedule, type ReportScope, type SavedReportRunOutcome, type SavedReportRunTrigger, type SavedScope, type SavedScopeInput, type ScheduleInput,
  type ScheduleProblem, type ScopeProblem,
} from '@marketplace/domain'
import type { Db, DbOrTx, Tx } from './client.ts'
import { recordAudit } from './audit.ts'
import { createReportExportTx, normaliseMetricIds, ReportExportError, type ReportExportRow } from './report-exports.ts'
import { marketplaceAccounts, reportExports, savedReportRuns, savedReports, workspaces } from './schema/index.ts'

export type SavedReportErrorCode =
  | 'not_found' | 'name_taken' | 'invalid_name' | 'invalid_metrics' | 'invalid_format' | 'too_many_reports' | 'too_many_schedules' | 'too_many_open' | 'schedule_required' | ScopeProblem | ScheduleProblem
export class SavedReportError extends Error {
  readonly code: SavedReportErrorCode
  constructor(code: SavedReportErrorCode) {
    super(code)
    this.name = 'SavedReportError'
    this.code = code
  }
}

export type SavedReportRow = {
  id: string
  workspaceId: string
  createdByUserId: string
  name: string
  /** Null when the stored JSON is not a scope this build understands (the schedule is then refused with `scope_unreadable`, never guessed). */
  scope: SavedScope | null
  metricIds: MetricId[]
  format: ExportFormat
  schedule: ReportSchedule | null
  scheduleEnabled: boolean
  disabledReason: ScopeProblem | null
  nextRunAt: Date | null
  lastRunAt: Date | null
  createdAt: Date
  updatedAt: Date
  version: number
}

type Raw = typeof savedReports.$inferSelect
function scheduleOf(row: Raw): ReportSchedule | null {
  if (row.scheduleCadence === null || row.scheduleTime === null || row.scheduleTimezone === null) return null
  return { cadence: row.scheduleCadence as ReportSchedule['cadence'], time: row.scheduleTime, weekday: row.scheduleWeekday, dayOfMonth: row.scheduleDayOfMonth, timezone: row.scheduleTimezone }
}
export function toSavedReportRow(row: Raw): SavedReportRow {
  return {
    id: row.id, workspaceId: row.workspaceId, createdByUserId: row.createdByUserId, name: row.name, scope: parseSavedScope(row.scope), metricIds: row.metricIds as MetricId[], format: row.format as ExportFormat,
    schedule: scheduleOf(row), scheduleEnabled: row.scheduleEnabled, disabledReason: isScopeProblem(row.disabledReason) ? row.disabledReason : null, nextRunAt: row.nextRunAt, lastRunAt: row.lastRunAt,
    createdAt: row.createdAt, updatedAt: row.updatedAt, version: row.version,
  }
}

const scheduleColumns = (schedule: ReportSchedule | null) => ({
  scheduleCadence: schedule?.cadence ?? null, scheduleTime: schedule?.time ?? null, scheduleWeekday: schedule?.weekday ?? null, scheduleDayOfMonth: schedule?.dayOfMonth ?? null, scheduleTimezone: schedule?.timezone ?? null,
})

function metricsOrThrow(input: readonly string[] | undefined): MetricId[] {
  try {
    return normaliseMetricIds(input)
  } catch (error) {
    if (error instanceof ReportExportError && error.code === 'invalid_metrics') throw new SavedReportError('invalid_metrics')
    throw error
  }
}

/** Every account id in a filter must be an account of THIS workspace (a report on a deleted or foreign account would be empty without saying why). */
async function accountsAllExist(db: DbOrTx, workspaceId: string, ids: readonly string[] | null): Promise<boolean> {
  if (!ids || ids.length === 0) return true
  const rows = await db.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.workspaceId, workspaceId), inArray(marketplaceAccounts.id, [...ids])))
  return rows.length === new Set(ids).size
}

const enabledCount = async (tx: DbOrTx, workspaceId: string, exceptId?: string): Promise<number> => {
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(savedReports).where(and(eq(savedReports.workspaceId, workspaceId), eq(savedReports.scheduleEnabled, true), exceptId ? ne(savedReports.id, exceptId) : undefined))
  return row?.n ?? 0
}

async function workspaceTimezone(tx: Tx, workspaceId: string): Promise<string | null> {
  const [workspace] = await tx.select({ timezone: workspaces.timezone }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update')
  if (!workspace) throw new SavedReportError('not_found')
  return workspace.timezone
}

export type CreateSavedReportInput = {
  workspaceId: string
  actorUserId: string
  name: string
  scope: SavedScopeInput
  metricIds?: readonly string[]
  format?: string
  /** Absent or null: no schedule. */
  schedule?: ScheduleInput | null
  /** With a schedule: default true. */
  enabled?: boolean
}

export async function createSavedReport(db: Db, input: CreateSavedReportInput, now: Date = new Date()): Promise<SavedReportRow> {
  return db.transaction(async (tx) => {
    const timezone = await workspaceTimezone(tx, input.workspaceId) // also serialises creates, so the caps below are exact
    const name = normaliseReportName(input.name)
    if (name === null) throw new SavedReportError('invalid_name')
    const metricIds = metricsOrThrow(input.metricIds)
    const format = input.format ?? 'xlsx'
    if (!(EXPORT_FORMATS as readonly string[]).includes(format)) throw new SavedReportError('invalid_format')
    const scope = normaliseSavedScope(input.scope, { timezone }, now)
    if (!scope.ok) throw new SavedReportError(scope.code)
    if (!(await accountsAllExist(tx, input.workspaceId, scope.scope.accountIds))) throw new SavedReportError('account_missing')
    const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(savedReports).where(eq(savedReports.workspaceId, input.workspaceId))
    if ((count?.n ?? 0) >= SAVED_REPORT_MAX) throw new SavedReportError('too_many_reports')
    const [same] = await tx.select({ id: savedReports.id }).from(savedReports).where(and(eq(savedReports.workspaceId, input.workspaceId), sql`lower(${savedReports.name}) = lower(${name})`))
    if (same) throw new SavedReportError('name_taken')
    let schedule: ReportSchedule | null = null
    let enabled = false
    let nextRunAt: Date | null = null
    if (input.schedule) {
      const checked = validateSchedule(input.schedule, { timezone: scope.scope.timezone })
      if (!checked.ok) throw new SavedReportError(checked.code)
      schedule = checked.schedule
      enabled = input.enabled ?? true
      if (enabled) {
        if ((await enabledCount(tx, input.workspaceId)) >= SAVED_REPORT_MAX_SCHEDULES) throw new SavedReportError('too_many_schedules')
        nextRunAt = nextScheduledRun(schedule, now)
        if (!nextRunAt) throw new SavedReportError('invalid_time')
      }
    } else if (input.enabled) throw new SavedReportError('schedule_required')
    const [created] = await tx.insert(savedReports).values({
      workspaceId: input.workspaceId, createdByUserId: input.actorUserId, name, scope: scope.scope, scopeVersion: SAVED_REPORT_SCOPE_VERSION, metricIds, format,
      ...scheduleColumns(schedule), scheduleEnabled: enabled, nextRunAt,
    }).returning()
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: 'ui', action: 'saved_report.created', targetType: 'saved_report', targetId: created!.id,
      change: { format, metrics: metricIds.length, cadence: schedule?.cadence ?? null, scheduled: enabled },
    })
    return toSavedReportRow(created!)
  })
}

export type UpdateSavedReportInput = {
  workspaceId: string
  actorUserId: string
  id: string
  expectedVersion: number
  name?: string
  scope?: SavedScopeInput
  metricIds?: readonly string[]
  format?: string
  /** Undefined keeps the schedule, null removes it, an object replaces it (and turns it on unless `enabled` is false). */
  schedule?: ScheduleInput | null
  /** True turns the schedule on (re-validating the saved scope: a broken one is refused with its code), false turns it off. */
  enabled?: boolean
}
export type UpdateSavedReportResult = { kind: 'updated'; row: SavedReportRow } | { kind: 'conflict'; latest: SavedReportRow }

export async function updateSavedReport(db: Db, input: UpdateSavedReportInput, now: Date = new Date()): Promise<UpdateSavedReportResult> {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(savedReports).where(and(eq(savedReports.workspaceId, input.workspaceId), eq(savedReports.id, input.id))).for('update')
    if (!current) throw new SavedReportError('not_found')
    if (current.version !== input.expectedVersion) return { kind: 'conflict', latest: toSavedReportRow(current) }
    const timezone = await workspaceTimezone(tx, input.workspaceId)
    const patch: Partial<typeof savedReports.$inferInsert> = {}
    const changed: string[] = []

    if (input.name !== undefined) {
      const name = normaliseReportName(input.name)
      if (name === null) throw new SavedReportError('invalid_name')
      const [same] = await tx.select({ id: savedReports.id }).from(savedReports).where(and(eq(savedReports.workspaceId, input.workspaceId), ne(savedReports.id, input.id), sql`lower(${savedReports.name}) = lower(${name})`))
      if (same) throw new SavedReportError('name_taken')
      patch.name = name
      changed.push('name')
    }
    if (input.metricIds !== undefined) { patch.metricIds = metricsOrThrow(input.metricIds); changed.push('metrics') }
    if (input.format !== undefined) {
      if (!(EXPORT_FORMATS as readonly string[]).includes(input.format)) throw new SavedReportError('invalid_format')
      patch.format = input.format
      changed.push('format')
    }
    let scope: SavedScope | null = parseSavedScope(current.scope)
    if (input.scope !== undefined) {
      const normalised = normaliseSavedScope(input.scope, { timezone }, now)
      if (!normalised.ok) throw new SavedReportError(normalised.code)
      if (!(await accountsAllExist(tx, input.workspaceId, normalised.scope.accountIds))) throw new SavedReportError('account_missing')
      scope = normalised.scope
      patch.scope = normalised.scope
      patch.scopeVersion = SAVED_REPORT_SCOPE_VERSION
      changed.push('filters')
    }

    let schedule = scheduleOf(current)
    let scheduleChanged = false
    if (input.schedule === null) {
      schedule = null
      scheduleChanged = true
    } else if (input.schedule !== undefined) {
      const checked = validateSchedule(input.schedule, { timezone: scope?.timezone ?? timezone })
      if (!checked.ok) throw new SavedReportError(checked.code)
      schedule = checked.schedule
      scheduleChanged = true
    }
    let enabled = current.scheduleEnabled
    if (input.enabled !== undefined) enabled = input.enabled
    else if (scheduleChanged) enabled = schedule !== null
    if (schedule === null) {
      if (input.enabled) throw new SavedReportError('schedule_required')
      enabled = false
    }
    const turnsOn = enabled && (!current.scheduleEnabled || scheduleChanged)
    if (enabled) {
      // A schedule may only be on for a scope that would run today: the owner finds out now, not when the scheduler disables it.
      if (!scope) throw new SavedReportError('scope_unreadable')
      const resolved = resolveSavedScope(scope, now)
      if (!resolved.ok) throw new SavedReportError(resolved.code)
      if (!(await accountsAllExist(tx, input.workspaceId, scope.accountIds))) throw new SavedReportError('account_missing')
    }
    if (turnsOn && !current.scheduleEnabled && (await enabledCount(tx, input.workspaceId, input.id)) >= SAVED_REPORT_MAX_SCHEDULES) throw new SavedReportError('too_many_schedules')

    if (scheduleChanged) { Object.assign(patch, scheduleColumns(schedule)); changed.push('schedule') }
    if (enabled !== current.scheduleEnabled) changed.push(enabled ? 'schedule_on' : 'schedule_off')
    patch.scheduleEnabled = enabled
    if (!enabled) {
      patch.nextRunAt = null
      // Switched off by the owner just now, or no schedule any more: the old automatic reason no longer applies. A schedule the scheduler switched off keeps its reason until the owner acts on it.
      if (schedule === null || current.scheduleEnabled) patch.disabledReason = null
    } else if (turnsOn) {
      patch.nextRunAt = nextScheduledRun(schedule!, now)
      patch.disabledReason = null
    }
    const [updated] = await tx.update(savedReports).set({ ...patch, version: sql`${savedReports.version} + 1`, updatedAt: sql`now()` }).where(eq(savedReports.id, input.id)).returning()
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: 'ui', action: 'saved_report.updated', targetType: 'saved_report', targetId: input.id, change: { changed },
    })
    return { kind: 'updated', row: toSavedReportRow(updated!) }
  })
}

export async function deleteSavedReport(db: Db, workspaceId: string, actorUserId: string, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [current] = await tx.select({ id: savedReports.id }).from(savedReports).where(and(eq(savedReports.workspaceId, workspaceId), eq(savedReports.id, id))).for('update')
    if (!current) throw new SavedReportError('not_found')
    // No cascading foreign keys in this schema: the run links are removed explicitly, then the report. The exports stay until they expire.
    await tx.delete(savedReportRuns).where(eq(savedReportRuns.savedReportId, id))
    await tx.delete(savedReports).where(eq(savedReports.id, id))
    await recordAudit(tx, { workspaceId, actor: { type: 'user', userId: actorUserId }, source: 'ui', action: 'saved_report.deleted', targetType: 'saved_report', targetId: id, change: {} })
  })
}

export async function getSavedReport(db: DbOrTx, workspaceId: string, id: string): Promise<SavedReportRow | null> {
  const [row] = await db.select().from(savedReports).where(and(eq(savedReports.workspaceId, workspaceId), eq(savedReports.id, id)))
  return row ? toSavedReportRow(row) : null
}

export async function listSavedReports(db: DbOrTx, workspaceId: string): Promise<SavedReportRow[]> {
  const rows = await db.select().from(savedReports).where(eq(savedReports.workspaceId, workspaceId)).orderBy(asc(sql`lower(${savedReports.name})`), asc(savedReports.id))
  return rows.map(toSavedReportRow)
}

export type SavedReportRunRow = {
  id: string
  savedReportId: string
  trigger: SavedReportRunTrigger
  scheduledFor: Date | null
  outcome: SavedReportRunOutcome
  errorCode: ScopeProblem | null
  missedRuns: number
  createdAt: Date
  /** The export of a queued run (its own status, fixed error code, expiry and download); null for a refused run. */
  export: ReportExportRow | null
}

const runColumns = {
  run: { id: savedReportRuns.id, savedReportId: savedReportRuns.savedReportId, trigger: savedReportRuns.trigger, scheduledFor: savedReportRuns.scheduledFor, outcome: savedReportRuns.outcome, errorCode: savedReportRuns.errorCode, missedRuns: savedReportRuns.missedRuns, createdAt: savedReportRuns.createdAt },
  export: reportExports,
}
type RunJoin = { run: { id: string; savedReportId: string; trigger: string; scheduledFor: Date | null; outcome: string; errorCode: string | null; missedRuns: number; createdAt: Date }; export: typeof reportExports.$inferSelect | null }
const toRun = ({ run, export: exp }: RunJoin): SavedReportRunRow => ({
  ...run, trigger: run.trigger as SavedReportRunTrigger, outcome: run.outcome as SavedReportRunOutcome, errorCode: isScopeProblem(run.errorCode) ? run.errorCode : null, export: exp ? (exp as unknown as ReportExportRow) : null,
})

/** The history of one saved report, newest first (at most `SAVED_REPORT_RUN_HISTORY_LIMIT`). */
export async function listSavedReportRuns(db: DbOrTx, workspaceId: string, savedReportId: string, limit: number = SAVED_REPORT_RUN_HISTORY_LIMIT): Promise<SavedReportRunRow[]> {
  const rows = await db.select(runColumns).from(savedReportRuns).leftJoin(reportExports, eq(reportExports.id, savedReportRuns.exportId))
    .where(and(eq(savedReportRuns.workspaceId, workspaceId), eq(savedReportRuns.savedReportId, savedReportId)))
    .orderBy(desc(savedReportRuns.createdAt), desc(savedReportRuns.id)).limit(Math.min(Math.max(1, limit), 100))
  return rows.map(toRun)
}

/** The newest run of each saved report of the workspace (for the list). */
export async function latestSavedReportRuns(db: DbOrTx, workspaceId: string): Promise<Map<string, SavedReportRunRow>> {
  const rows = await db.selectDistinctOn([savedReportRuns.savedReportId], runColumns).from(savedReportRuns).leftJoin(reportExports, eq(reportExports.id, savedReportRuns.exportId))
    .where(eq(savedReportRuns.workspaceId, workspaceId)).orderBy(savedReportRuns.savedReportId, desc(savedReportRuns.createdAt), desc(savedReportRuns.id))
  return new Map(rows.map((r) => [r.run.savedReportId, toRun(r)]))
}

/** The scope a saved report resolves to at an instant, or the fixed code why not. Used by every run path. */
async function resolveForRun(tx: DbOrTx, row: SavedReportRow, now: Date): Promise<{ ok: true; scope: ReportScope } | { ok: false; code: ScopeProblem }> {
  if (!row.scope) return { ok: false, code: 'scope_unreadable' }
  const resolved = resolveSavedScope(row.scope, now)
  if (!resolved.ok) return { ok: false, code: resolved.code }
  if (!(await accountsAllExist(tx, row.workspaceId, row.scope.accountIds))) return { ok: false, code: 'account_missing' }
  return { ok: true, scope: resolved.scope }
}

/**
 * "Run now": resolves the saved scope at `now`, requests an export (the owner's open-export limit applies) and records the run, in one transaction. A scope that does not resolve
 * is REFUSED with its code (nothing is queued, nothing is recorded as a run: the owner is looking at the answer).
 */
export async function requestSavedReportRun(db: Db, input: { workspaceId: string; actorUserId: string; id: string; correlationId?: string }, now: Date = new Date()): Promise<{ run: SavedReportRunRow; export: ReportExportRow }> {
  return db.transaction(async (tx) => {
    const row = await getSavedReport(tx, input.workspaceId, input.id)
    if (!row) throw new SavedReportError('not_found')
    const resolved = await resolveForRun(tx, row, now)
    if (!resolved.ok) throw new SavedReportError(resolved.code)
    let created: ReportExportRow
    try {
      created = await createReportExportTx(tx, { workspaceId: input.workspaceId, actorUserId: input.actorUserId, format: row.format, scope: resolved.scope, metricIds: row.metricIds, ...(input.correlationId ? { correlationId: input.correlationId } : {}) })
    } catch (error) {
      if (error instanceof ReportExportError) throw new SavedReportError(error.code)
      throw error
    }
    const [run] = await tx.insert(savedReportRuns).values({ workspaceId: input.workspaceId, savedReportId: row.id, trigger: 'manual', outcome: 'queued', exportId: created.id }).returning()
    await tx.update(savedReports).set({ lastRunAt: sql`now()` }).where(eq(savedReports.id, row.id))
    await recordAudit(tx, { workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: 'ui', action: 'saved_report.run_requested', targetType: 'saved_report', targetId: row.id, change: { exportId: created.id }, correlationId: input.correlationId ?? null })
    return { run: toRun({ run: run!, export: created as unknown as typeof reportExports.$inferSelect }), export: created }
  })
}

export type DueRunResult =
  | { kind: 'queued'; exportId: string; missedRuns: number }
  | { kind: 'disabled'; code: ScopeProblem }
  | { kind: 'already_run' }
  | { kind: 'not_due' }

/**
 * One due schedule, in ONE transaction under a row lock (`SKIP LOCKED`: a second scheduler instance moves on). The scheduled instant is `next_run_at`; the unique
 * (saved report, instant) key and the run row make a redelivery or a crash after commit create nothing twice. A catch-up after downtime runs ONCE: the later instants it skipped
 * are counted in `missed_runs` and `next_run_at` moves past `now`. A relative period resolves at `now` in the saved zone. A scope that no longer resolves DISABLES the schedule
 * with its code and leaves a `refused` run in the history; it is never skipped silently.
 */
export async function runDueSavedReport(db: Db, id: string, now: Date): Promise<DueRunResult> {
  return db.transaction(async (tx) => {
    const [locked] = await tx.select().from(savedReports).where(and(eq(savedReports.id, id), eq(savedReports.scheduleEnabled, true), lte(savedReports.nextRunAt, now))).for('update', { skipLocked: true })
    if (!locked) return { kind: 'not_due' }
    const row = toSavedReportRow(locked)
    const due = locked.nextRunAt!
    const schedule = row.schedule
    if (!schedule) throw new Error('an enabled saved report has no schedule') // the table forbids it; a loud failure, not a skip
    const next = nextScheduledRun(schedule, now)
    if (!next) throw new Error('the next run of a schedule could not be computed')
    const missedRuns = scheduledRunsBetween(schedule, due, now)

    const [existing] = await tx.select({ id: savedReportRuns.id }).from(savedReportRuns).where(and(eq(savedReportRuns.savedReportId, id), eq(savedReportRuns.scheduledFor, due)))
    if (existing) {
      await tx.update(savedReports).set({ nextRunAt: next }).where(eq(savedReports.id, id))
      return { kind: 'already_run' }
    }
    const refuse = async (code: ScopeProblem): Promise<DueRunResult> => {
      await tx.insert(savedReportRuns).values({ workspaceId: row.workspaceId, savedReportId: id, trigger: 'schedule', scheduledFor: due, outcome: 'refused', errorCode: code, missedRuns })
      await tx.update(savedReports).set({ scheduleEnabled: false, nextRunAt: null, disabledReason: code, lastRunAt: now }).where(eq(savedReports.id, id))
      await recordAudit(tx, { workspaceId: row.workspaceId, actor: { type: 'system' }, source: 'worker', action: 'saved_report.schedule_disabled', targetType: 'saved_report', targetId: id, change: { code } })
      return { kind: 'disabled', code }
    }
    const resolved = await resolveForRun(tx, row, now)
    if (!resolved.ok) return refuse(resolved.code)
    let created: ReportExportRow
    try {
      created = await createReportExportTx(tx, { workspaceId: row.workspaceId, actorUserId: row.createdByUserId, format: row.format, scope: resolved.scope, metricIds: row.metricIds, scheduled: true, correlationId: id })
    } catch (error) {
      // Only a JavaScript-level refusal (no statement has failed, so the transaction is intact): the stored scope or metric list no longer validates.
      if (error instanceof ReportExportError && isScopeProblem(error.code)) return refuse(error.code)
      if (error instanceof ReportExportError && error.code === 'invalid_metrics') return refuse('scope_unreadable')
      throw error
    }
    await tx.insert(savedReportRuns).values({ workspaceId: row.workspaceId, savedReportId: id, trigger: 'schedule', scheduledFor: due, outcome: 'queued', exportId: created.id, missedRuns })
    await tx.update(savedReports).set({ nextRunAt: next, lastRunAt: now }).where(eq(savedReports.id, id))
    await recordAudit(tx, { workspaceId: row.workspaceId, actor: { type: 'system' }, source: 'worker', action: 'saved_report.run_scheduled', targetType: 'saved_report', targetId: id, change: { exportId: created.id, missedRuns } })
    return { kind: 'queued', exportId: created.id, missedRuns }
  })
}

export type DueRunsSummary = { queued: number; disabled: number; alreadyRun: number; caughtUp: number; failures: unknown[] }

/** Runs every due schedule (oldest first, bounded). A failure of one does not stop the others; the caller logs the causes and fails the job so it is visible. */
export async function runDueSavedReports(db: Db, now: Date, limit = 25): Promise<DueRunsSummary> {
  const due = await db.select({ id: savedReports.id }).from(savedReports).where(and(eq(savedReports.scheduleEnabled, true), lte(savedReports.nextRunAt, now))).orderBy(asc(savedReports.nextRunAt)).limit(limit)
  const summary: DueRunsSummary = { queued: 0, disabled: 0, alreadyRun: 0, caughtUp: 0, failures: [] }
  for (const { id } of due) {
    try {
      const result = await runDueSavedReport(db, id, now)
      if (result.kind === 'queued') { summary.queued += 1; if (result.missedRuns > 0) summary.caughtUp += 1 } else if (result.kind === 'disabled') summary.disabled += 1
      else if (result.kind === 'already_run') summary.alreadyRun += 1
    } catch (error) {
      summary.failures.push(error)
    }
  }
  return summary
}

export const SAVED_REPORT_SCHEDULE_JOB_KEY = 'schedule'
/** How often the scheduler looks for due schedules. A schedule fires at most this late (and a downtime catches up once). */
export const SAVED_REPORT_SCHEDULE_INTERVAL_MS = 5 * 60 * 1000
export const SAVED_REPORT_RUN_RETENTION_DAYS = 180

/** Deletes run links older than the retention (the history is bounded; the exports have their own expiry). Returns how many. */
export async function pruneSavedReportRuns(db: Db, olderThanDays: number = SAVED_REPORT_RUN_RETENTION_DAYS): Promise<number> {
  const rows = await db.delete(savedReportRuns).where(sql`${savedReportRuns.createdAt} < now() - ${olderThanDays}::int * interval '1 day'`).returning({ id: savedReportRuns.id })
  return rows.length
}
