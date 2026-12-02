// Fictional fixtures and an in-memory fake server layer for the saved-reports UI tests (never imported by production code).
import { vi } from 'vitest'
import type { SavedReportsApi } from '../../src/lib/saved-reports-api'
import type { ReportExportDto } from '../../src/server/report-export-dto'
import type { SavedReportDto, SavedReportListDto, SavedReportRunDto } from '../../src/server/saved-report-dto'

export const sid = (n: number) => `20000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
export const SCOPE_TZ = { timezone: 'Europe/Helsinki', dateBasis: 'ordered', currency: null, accountIds: null, category: null, groupBy: 'none' } as const

export const exportDto = (over: Partial<ReportExportDto> = {}): ReportExportDto => ({
  id: '30000000-0000-4000-8000-000000000001', format: 'xlsx', status: 'ready', errorCode: null, errorMessage: null,
  scope: { ...SCOPE_TZ, from: '2026-11-01', to: '2026-11-30' } as never, metricIds: ['sales.revenue'], requestedAt: '2026-12-01T05:30:00.000Z', readyAt: '2026-12-01T05:31:00.000Z', expiresAt: '2026-12-08T05:31:00.000Z',
  bytes: 1200, rowCount: 12, asOf: '2026-12-01T05:30:10.000Z', fileName: 'report-2026-11-01-to-2026-11-30.xlsx', downloadUrl: '/api/exports/30000000-0000-4000-8000-000000000001', ...over,
})

export const runDto = (over: Partial<SavedReportRunDto> = {}): SavedReportRunDto => ({
  id: '40000000-0000-4000-8000-000000000001', trigger: 'schedule', scheduledFor: '2026-12-01T05:30:00.000Z', outcome: 'queued', errorCode: null, errorMessage: null, missedRuns: 0, requestedAt: '2026-12-01T05:30:05.000Z', export: exportDto(), ...over,
})

export const savedDto = (over: Partial<SavedReportDto> = {}): SavedReportDto => ({
  id: sid(1), name: 'Monthly sales', readable: true, period: { kind: 'relative', preset: 'lastMonth' }, scope: { ...SCOPE_TZ, accountIds: null } as never,
  resolved: { from: '2026-11-01', to: '2026-11-30', timezone: 'Europe/Helsinki' }, problem: null, problemMessage: null, metricIds: ['sales.revenue', 'sales.contribution', 'finance.fees_refunds'], format: 'xlsx',
  schedule: { cadence: 'weekly', time: '08:30', weekday: 1, dayOfMonth: null, timezone: 'Europe/Helsinki' }, scheduleText: 'Every Monday at 08:30 (Europe/Helsinki)', scheduleStatus: 'on',
  disabledReason: null, disabledMessage: null, nextRunAt: '2026-12-07T06:30:00.000Z', lastRunAt: '2026-12-01T05:30:05.000Z', version: 3, createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-20T10:00:00.000Z',
  lastRun: runDto(), ...over,
})

export const listDto = (reports: SavedReportDto[]): SavedReportListDto => ({ reports, limits: { maxReports: 50, maxSchedules: 10, schedulesOn: reports.filter((r) => r.scheduleStatus === 'on').length } })

export type FakeSaved = SavedReportsApi & { [K in keyof SavedReportsApi]: ReturnType<typeof vi.fn> }

/** An in-memory server: create, update (version-checked), delete and run behave like the real one for the cases the tests need; every function is a spy. */
export function fakeSavedApi(initial: SavedReportDto[] = [], over: Partial<SavedReportsApi> = {}): FakeSaved {
  let reports = [...initial]
  let n = 10
  const api = {
    list: vi.fn(async () => listDto(reports)),
    create: vi.fn(async (input: Parameters<SavedReportsApi['create']>[0]) => {
      const dto = savedDto({
        id: sid(++n), name: input.name, version: 1, lastRun: null, nextRunAt: input.schedule ? '2026-12-07T06:30:00.000Z' : null, scheduleStatus: input.schedule ? 'on' : 'none', format: input.format ?? 'xlsx',
        schedule: input.schedule ? { cadence: input.schedule.cadence, time: input.schedule.time, weekday: input.schedule.weekday ?? null, dayOfMonth: input.schedule.dayOfMonth ?? null, timezone: input.schedule.timezone ?? 'Europe/Helsinki' } : null,
        scheduleText: input.schedule ? 'Every Monday at 08:30 (Europe/Helsinki)' : null,
      })
      reports = [...reports, dto]
      return dto
    }),
    update: vi.fn(async (input: Parameters<SavedReportsApi['update']>[0]) => {
      const current = reports.find((r) => r.id === input.id)
      if (!current) throw new Error('not_found')
      if (current.version !== input.version) return { ok: false as const, code: 'version_conflict' as const, latest: current }
      const next: SavedReportDto = { ...current, version: current.version + 1, ...(input.name ? { name: input.name } : {}), ...(input.format ? { format: input.format } : {}) }
      if (input.enabled !== undefined) { next.scheduleStatus = input.enabled ? 'on' : 'off'; next.nextRunAt = input.enabled ? '2026-12-07T06:30:00.000Z' : null; next.disabledReason = null; next.disabledMessage = null }
      if (input.schedule === null) { next.schedule = null; next.scheduleText = null; next.scheduleStatus = 'none'; next.nextRunAt = null }
      reports = reports.map((r) => (r.id === input.id ? next : r))
      return { ok: true as const, report: next }
    }),
    remove: vi.fn(async (id: string) => { if (!reports.some((r) => r.id === id)) throw new Error('not_found'); reports = reports.filter((r) => r.id !== id); return { deleted: true as const } }),
    run: vi.fn(async (id: string) => {
      const run = runDto({ id: `40000000-0000-4000-8000-0000000000${++n}`, trigger: 'manual', scheduledFor: null, export: exportDto({ status: 'requested', downloadUrl: null, fileName: null, readyAt: null, expiresAt: null }) })
      reports = reports.map((r) => (r.id === id ? { ...r, lastRun: run } : r))
      return run
    }),
    runs: vi.fn(async () => ({ runs: [runDto()] })),
    ...over,
  }
  return api as never
}
