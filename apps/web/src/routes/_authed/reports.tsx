import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { useCallback, useMemo } from 'react'
import { ReportsScreen } from '@/components/screens/reports-view'
import { ReportsProvider } from '@/hooks/use-reports'
import { browserReportExportApi } from '@/lib/report-export-api.browser'
import { browserReportsApi } from '@/lib/reports-api.browser'
import { browserSavedReportsApi } from '@/lib/saved-reports-api.browser'
import { compactReportSearch, parseReportSearch, type ReportSearch } from '@/lib/reports'

const authed = getRouteApi('/_authed')

// Reports (docs/product-design.md section 4.7). Section and filters are in the URL; a filter the page cannot read is NOT applied and is named on screen (`ignored`).
export const Route = createFileRoute('/_authed/reports')({
  validateSearch: (raw: Record<string, unknown>): ReportSearch => parseReportSearch(raw),
  head: () => ({ meta: [{ title: 'Reports · Marketplace Manager' }] }),
  component: ReportsPage,
})

function ReportsPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { session } = Route.useRouteContext()
  const { workspace } = authed.useLoaderData()
  const value = useMemo(() => ({ api: browserReportsApi, saved: browserSavedReportsApi, exportApi: browserReportExportApi, queryClient: session.queryClient, timeZone: workspace.timezone }), [session.queryClient, workspace.timezone])
  const go = useCallback((next: ReportSearch, replace = false) => void navigate({ search: compactReportSearch(next), replace }), [navigate])
  return (
    <ReportsProvider value={value}>
      <ReportsScreen search={search} go={go} />
    </ReportsProvider>
  )
}
