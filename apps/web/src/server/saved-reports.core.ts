// Saved-report functions without TanStack Start, so Vitest runs them against real PostgreSQL (task RPT04). The server functions in saved-reports.ts add the middleware
// (requireAuth + requireWorkspace) and validation; `ctx` comes from the middleware, never from input. A run only QUEUES an export (the worker generates it, the download route
// is the RPT03 one); nothing here computes a figure, reads a file or calls a marketplace.
import {
  createSavedReport, deleteSavedReport, getSavedReport, latestSavedReportRuns, listSavedReportRuns, listSavedReports, requestSavedReportRun, SavedReportError, updateSavedReport, type Db,
  type SavedReportErrorCode,
} from '@marketplace/db'
import type { z } from 'zod'
import type { Ctx } from './ctx'
import { PublicError } from './public-errors'
import { savedReportLimits, toSavedReportDto, toSavedReportRunDto, type SavedReportDto, type SavedReportListDto, type SavedReportRunDto, type UpdateSavedReportOutcome } from './saved-report-dto'
import type { createSavedReportInput, listSavedReportRunsInput, savedReportIdInput, updateSavedReportInput } from './saved-report-schemas'

const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

/** HTTP status of each expected refusal; the code itself is the message the client sees (the screen turns it into a sentence). */
export const SAVED_REPORT_ERROR_STATUS: Record<SavedReportErrorCode, number> = {
  not_found: 404, name_taken: 409, too_many_reports: 409, too_many_schedules: 409, too_many_open: 409, invalid_name: 422, invalid_metrics: 422, invalid_format: 422, schedule_required: 422,
  invalid_timezone: 422, invalid_date: 422, range_reversed: 422, range_too_long: 422, invalid_date_basis: 422, invalid_currency: 422, invalid_account: 422, invalid_group: 422, invalid_category: 422,
  invalid_period: 422, scope_unreadable: 422, account_missing: 422,
  invalid_cadence: 422, invalid_time: 422, invalid_weekday: 422, invalid_day_of_month: 422, invalid_schedule_timezone: 422,
}

/** SavedReportError -> PublicError(code, status); anything else passes up to `mapErrors`, which logs it redacted and answers 500. */
async function refusals<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof SavedReportError) throw new PublicError(error.code, SAVED_REPORT_ERROR_STATUS[error.code])
    throw error
  }
}

type ScopeIn = z.output<typeof createSavedReportInput>['scope']
const scopeOf = (scope: ScopeIn) => ({
  period: scope.period,
  ...defined({ timezone: scope.timezone, dateBasis: scope.dateBasis, currency: scope.currency, accountIds: scope.accountIds, category: scope.category, groupBy: scope.groupBy }),
})
type ScheduleIn = NonNullable<z.output<typeof createSavedReportInput>['schedule']>
const scheduleOf = (s: ScheduleIn) => ({ cadence: s.cadence, time: s.time, ...defined({ weekday: s.weekday, dayOfMonth: s.dayOfMonth, timezone: s.timezone }) })

export async function listSavedReportsCore(db: Db, ctx: Ctx): Promise<SavedReportListDto> {
  const now = new Date()
  const [rows, latest] = await Promise.all([listSavedReports(db, ctx.workspace.id), latestSavedReportRuns(db, ctx.workspace.id)])
  return { reports: rows.map((r) => toSavedReportDto(r, latest.get(r.id) ?? null, now)), limits: savedReportLimits(rows.filter((r) => r.scheduleEnabled).length) }
}

export async function createSavedReportCore(db: Db, ctx: Ctx, input: z.output<typeof createSavedReportInput>): Promise<SavedReportDto> {
  return refusals(async () => {
    const row = await createSavedReport(db, {
      workspaceId: ctx.workspace.id, actorUserId: ctx.userId, name: input.name, scope: scopeOf(input.scope),
      ...(input.metricIds ? { metricIds: input.metricIds } : {}), ...(input.format ? { format: input.format } : {}),
      ...(input.schedule ? { schedule: scheduleOf(input.schedule) } : {}), ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    })
    return toSavedReportDto(row, null)
  })
}

export async function updateSavedReportCore(db: Db, ctx: Ctx, input: z.output<typeof updateSavedReportInput>): Promise<UpdateSavedReportOutcome> {
  return refusals(async () => {
    const result = await updateSavedReport(db, {
      workspaceId: ctx.workspace.id, actorUserId: ctx.userId, id: input.id, expectedVersion: input.version,
      ...(input.name !== undefined ? { name: input.name } : {}), ...(input.scope ? { scope: scopeOf(input.scope) } : {}), ...(input.metricIds ? { metricIds: input.metricIds } : {}),
      ...(input.format ? { format: input.format } : {}), ...(input.schedule === null ? { schedule: null } : input.schedule ? { schedule: scheduleOf(input.schedule) } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    })
    const latest = (await latestSavedReportRuns(db, ctx.workspace.id)).get(input.id) ?? null
    return result.kind === 'conflict' ? { ok: false, code: 'version_conflict', latest: toSavedReportDto(result.latest, latest) } : { ok: true, report: toSavedReportDto(result.row, latest) }
  })
}

export async function deleteSavedReportCore(db: Db, ctx: Ctx, input: z.output<typeof savedReportIdInput>): Promise<{ deleted: true }> {
  return refusals(async () => {
    await deleteSavedReport(db, ctx.workspace.id, ctx.userId, input.id)
    return { deleted: true as const }
  })
}

/** "Run now": queues an export of the saved report resolved at this moment and returns the run (with the export, status `requested`). */
export async function runSavedReportCore(db: Db, ctx: Ctx, input: z.output<typeof savedReportIdInput>): Promise<SavedReportRunDto> {
  return refusals(async () => toSavedReportRunDto((await requestSavedReportRun(db, { workspaceId: ctx.workspace.id, actorUserId: ctx.userId, id: input.id })).run))
}

export async function listSavedReportRunsCore(db: Db, ctx: Ctx, input: z.output<typeof listSavedReportRunsInput>): Promise<{ runs: SavedReportRunDto[] }> {
  return refusals(async () => {
    if (!(await getSavedReport(db, ctx.workspace.id, input.id))) throw new SavedReportError('not_found') // an unknown or foreign id is 404, not an empty history
    const now = new Date()
    return { runs: (await listSavedReportRuns(db, ctx.workspace.id, input.id, input.limit)).map((r) => toSavedReportRunDto(r, now)) }
  })
}
