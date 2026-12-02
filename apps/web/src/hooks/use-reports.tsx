import { createCollection, localOnlyCollectionOptions, useLiveQuery } from '@tanstack/react-db'
import { useQuery, type QueryClient } from '@tanstack/react-query'
import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import type { ReportExportApi } from '@/lib/report-export-api'
import type { ReportsApi, ReportAccountChoice } from '@/lib/reports-api'
import type { SavedReportsApi } from '@/lib/saved-reports-api'
import type { ReportDto } from '@/server/reports-dto'
import type { ReportInput } from '@/server/reports-schemas'
import { load, type Load } from './use-listings'

// Reads of the Reports screen: plain TanStack Query for the report itself (the server returns the full, authorised result; a client collection never recomputes it) and ONE
// small TanStack DB collection for the STATUS of the current run (state, as-of, metric versions, last failure), so the status strip and anything else on the page read
// one live row. The collection is built per provider (per signed-in page), never at import time, and cleaned up on unmount.
/** The account list changes rarely: one read per five minutes is enough. */
const ACCOUNTS_STALE_MS = 5 * 60_000
export const REPORTS_KEY = ['reports'] as const
export const reportKey = (input: unknown) => [...REPORTS_KEY, 'run', input] as const
export const reportAccountsKey = [...REPORTS_KEY, 'accounts'] as const

export type ReportRunState = 'loading' | 'ready' | 'refreshing' | 'stale' | 'error'
export type ReportStatusRow = {
  id: 'current'
  state: ReportRunState
  /** The snapshot instant of the numbers on screen (ISO). Null before the first success. */
  asOf: string | null
  metrics: { id: string; version: number }[]
  /** Fixed code of the last failure, or null. Never server text. */
  errorCode: string | null
}
const INITIAL: ReportStatusRow = { id: 'current', state: 'loading', asOf: null, metrics: [], errorCode: null }
export const createReportStatusCollection = () =>
  createCollection(localOnlyCollectionOptions<ReportStatusRow, 'current'>({ id: `report-status-${Math.random().toString(36).slice(2)}`, getKey: (row) => row.id, initialData: [INITIAL] }))
export type ReportStatusCollection = ReturnType<typeof createReportStatusCollection>

export type ReportsContextValue = {
  api: ReportsApi
  queryClient: QueryClient
  timeZone?: string | null
  /** Saved and scheduled reports (task RPT04). Absent: the panel is not shown (older tests). */
  saved?: SavedReportsApi
  /** The export button (task RPT03 mounted by RPT04). Absent: no button. */
  exportApi?: ReportExportApi
  /** Tests fix "now"; the screen otherwise reads the clock. */ now?: () => Date
  /** Milliseconds between reads while a saved report has a run being prepared (tests shorten it). */
  pollMs?: number
}
type Inner = ReportsContextValue & { status: ReportStatusCollection }
const Context = createContext<Inner | null>(null)
export function ReportsProvider({ value, children }: { value: ReportsContextValue; children: ReactNode }) {
  const status = useMemo(() => createReportStatusCollection(), [])
  useEffect(() => () => { void status.cleanup() }, [status])
  const inner = useMemo<Inner>(() => ({ ...value, status }), [value, status])
  return <Context.Provider value={inner}>{children}</Context.Provider>
}
export function useReportsContext(): Inner {
  const value = useContext(Context)
  if (!value) throw new Error('ReportsProvider is missing')
  return value
}

export function useReport(input: ReportInput): Load<ReportDto> {
  const { api, queryClient } = useReportsContext()
  return load(useQuery({ queryKey: reportKey(input), queryFn: () => api.report(input), retry: false }, queryClient))
}
export function useReportAccounts(): Load<ReportAccountChoice[]> {
  const { api, queryClient } = useReportsContext()
  return load(useQuery({ queryKey: reportAccountsKey, queryFn: () => api.accounts(), staleTime: ACCOUNTS_STALE_MS, retry: false }, queryClient))
}

const codeOf = (error: unknown): string | null => (error instanceof Error && /^[a-z_]{3,40}$/.test(error.message) ? error.message : error ? 'unknown' : null)

/** Mirrors the run's state into the status collection (one row). Only writes when something changed, so it never loops. */
export function useReportStatusSync(report: Load<ReportDto>) {
  const { status } = useReportsContext()
  const state: ReportRunState = report.status === 'loading' ? 'loading' : report.status === 'error' && !report.data ? 'error' : report.stale ? 'stale' : report.fetching && report.data ? 'refreshing' : 'ready'
  const asOf = report.data?.asOf ?? null
  const versions = report.data ? Object.values(report.data.metrics).map((m) => `${m!.stamp.metricId}:${m!.stamp.metricVersion}`).join(',') : ''
  const errorCode = state === 'error' || state === 'stale' ? codeOf(report.error) : null
  useEffect(() => {
    const metrics = versions ? versions.split(',').map((v) => { const [id, version] = v.split(':'); return { id: id!, version: Number(version) } }) : []
    const current = status.get('current')
    if (current && current.state === state && current.asOf === asOf && current.errorCode === errorCode && JSON.stringify(current.metrics) === JSON.stringify(metrics)) return
    if (current) status.update('current', (draft) => { draft.state = state; draft.asOf = asOf; draft.errorCode = errorCode; draft.metrics = metrics })
    else status.insert({ id: 'current', state, asOf, metrics, errorCode })
  }, [status, state, asOf, errorCode, versions])
}

/** The live status row. */
export function useReportStatus(): ReportStatusRow {
  const { status } = useReportsContext()
  const live = useLiveQuery(status)
  return live.data?.[0] ?? INITIAL
}
