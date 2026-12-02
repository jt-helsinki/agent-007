// Saved-report DTOs (task RPT04): what the browser receives. Ids, fixed codes and words, counts, ISO timestamps, the stored scope and the scope it resolves to NOW; never a
// storage key, a path or an error text. Pure mapping.
import type { SavedReportRow, SavedReportRunRow } from '@marketplace/db'
import {
  describeSchedule, resolveSavedScope, SCOPE_PROBLEM_MESSAGES, SAVED_REPORT_MAX, SAVED_REPORT_MAX_SCHEDULES,
  type ExportFormat, type MetricId, type ReportScope, type ReportSchedule, type SavedPeriod, type SavedReportRunOutcome, type SavedReportRunTrigger, type SavedScope, type ScopeProblem,
} from '@marketplace/domain'
import { toReportExportDto, type ReportExportDto } from './report-export-dto'

export type SavedReportRunDto = {
  id: string
  trigger: SavedReportRunTrigger
  /** The scheduled instant (schedule runs only). */
  scheduledFor: string | null
  outcome: SavedReportRunOutcome
  /** Set exactly when `outcome` is `refused`. */
  errorCode: ScopeProblem | null
  errorMessage: string | null
  /** Earlier scheduled instants a downtime skipped (this run stands for them too). */
  missedRuns: number
  requestedAt: string
  /** The export this run requested (its own status, fixed error code, expiry and download link). Null for a refused run. */
  export: ReportExportDto | null
}

/** `none`: no schedule. `on`: runs at `nextRunAt`. `off`: switched off by the owner. `disabled`: switched off by the scheduler, with `disabledReason`. */
export type ScheduleStatus = 'none' | 'on' | 'off' | 'disabled'

export type SavedReportDto = {
  id: string
  name: string
  /** False when the stored filters could not be read (a schedule is then refused); `scope` and `period` are null. */
  readable: boolean
  period: SavedPeriod | null
  scope: Omit<SavedScope, 'schemaVersion' | 'period'> | null
  /** What the period resolves to right now in the saved time zone (null when the scope does not validate any more, with `problem`). */
  resolved: { from: string; to: string; timezone: string } | null
  problem: ScopeProblem | null
  problemMessage: string | null
  metricIds: MetricId[]
  format: ExportFormat
  schedule: ReportSchedule | null
  scheduleText: string | null
  scheduleStatus: ScheduleStatus
  disabledReason: ScopeProblem | null
  disabledMessage: string | null
  nextRunAt: string | null
  lastRunAt: string | null
  version: number
  createdAt: string
  updatedAt: string
  lastRun: SavedReportRunDto | null
}

export type SavedReportListDto = { reports: SavedReportDto[]; limits: { maxReports: number; maxSchedules: number; schedulesOn: number } }

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString())

export function toSavedReportRunDto(run: SavedReportRunRow, now: Date = new Date()): SavedReportRunDto {
  return {
    id: run.id, trigger: run.trigger, scheduledFor: iso(run.scheduledFor), outcome: run.outcome, errorCode: run.errorCode, errorMessage: run.errorCode ? SCOPE_PROBLEM_MESSAGES[run.errorCode] : null,
    missedRuns: run.missedRuns, requestedAt: run.createdAt.toISOString(), export: run.export ? toReportExportDto(run.export, now) : null,
  }
}

export function toSavedReportDto(row: SavedReportRow, lastRun: SavedReportRunRow | null, now: Date = new Date()): SavedReportDto {
  let resolved: SavedReportDto['resolved'] = null
  let problem: ScopeProblem | null = null
  if (!row.scope) problem = 'scope_unreadable'
  else {
    const r = resolveSavedScope(row.scope, now)
    if (r.ok) resolved = { from: r.scope.from, to: r.scope.to, timezone: r.scope.timezone }
    else problem = r.code
  }
  const scheduleStatus: ScheduleStatus = row.schedule === null ? 'none' : row.scheduleEnabled ? 'on' : row.disabledReason ? 'disabled' : 'off'
  const scope = row.scope ? { timezone: row.scope.timezone, dateBasis: row.scope.dateBasis, currency: row.scope.currency, accountIds: row.scope.accountIds, category: row.scope.category, groupBy: row.scope.groupBy } : null
  return {
    id: row.id, name: row.name, readable: row.scope !== null, period: row.scope?.period ?? null, scope, resolved, problem, problemMessage: problem ? SCOPE_PROBLEM_MESSAGES[problem] : null,
    metricIds: row.metricIds, format: row.format, schedule: row.schedule, scheduleText: row.schedule ? describeSchedule(row.schedule) : null, scheduleStatus,
    disabledReason: row.disabledReason, disabledMessage: row.disabledReason ? SCOPE_PROBLEM_MESSAGES[row.disabledReason] : null, nextRunAt: iso(row.nextRunAt), lastRunAt: iso(row.lastRunAt),
    version: row.version, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), lastRun: lastRun ? toSavedReportRunDto(lastRun, now) : null,
  }
}

/** `version_conflict`: the report changed since the editor loaded it; `latest` is the current state (nothing was written). */
export type UpdateSavedReportOutcome = { ok: true; report: SavedReportDto } | { ok: false; code: 'version_conflict'; latest: SavedReportDto }

export const savedReportLimits = (schedulesOn: number): SavedReportListDto['limits'] => ({ maxReports: SAVED_REPORT_MAX, maxSchedules: SAVED_REPORT_MAX_SCHEDULES, schedulesOn })
export type { ReportScope }
