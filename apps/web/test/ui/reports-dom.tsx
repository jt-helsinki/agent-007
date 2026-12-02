// Render helpers of the Reports DOM tests: the screen inside the provider with a fake server layer and a fresh QueryClient. "Now" is fixed so the default period is stable.
import { QueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { ReportsScreen } from '../../src/components/screens/reports-view'
import { ReportsProvider } from '../../src/hooks/use-reports'
import type { Breakpoint } from '../../src/hooks/use-breakpoint'
import { compactReportSearch, type ReportSearch } from '../../src/lib/reports'
import type { ReportExportApi } from '../../src/lib/report-export-api'
import type { ReportsApi } from '../../src/lib/reports-api'
import type { SavedReportsApi } from '../../src/lib/saved-reports-api'
import { renderInRouter } from './dom'

export const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
export const NOW = () => new Date('2026-12-02T09:00:00Z')

function Harness({ initial, breakpoint, onSearch }: { initial: ReportSearch; breakpoint: Breakpoint; onSearch?: (s: ReportSearch) => void }) {
  const [search, setState] = useState<ReportSearch>(initial)
  const go = (next: ReportSearch) => { const n = { ...compactReportSearch(next) }; setState(n); onSearch?.(n) }
  return <ReportsScreen search={search} go={go} breakpoint={breakpoint} />
}

export async function renderReports(api: ReportsApi, { search = {}, breakpoint = 'lg', onSearch, queryClient = newClient(), saved, exportApi, pollMs }: { search?: ReportSearch; breakpoint?: Breakpoint; onSearch?: (s: ReportSearch) => void; queryClient?: QueryClient; saved?: SavedReportsApi; exportApi?: ReportExportApi; pollMs?: number } = {}) {
  const result = await renderInRouter(<ReportsProvider value={{ api, queryClient, timeZone: 'Europe/Helsinki', now: NOW, ...(saved ? { saved } : {}), ...(exportApi ? { exportApi } : {}), ...(pollMs ? { pollMs } : {}) }}><Harness initial={search} breakpoint={breakpoint} onSearch={onSearch} /></ReportsProvider>)
  return { ...result, queryClient }
}
