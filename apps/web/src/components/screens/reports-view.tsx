import { BarChartSquare02, RefreshCw01 } from '@untitledui/icons'
import { useMemo } from 'react'
import { Tabs } from '@/components/application/tabs/tabs'
import { Button } from '@/components/base/buttons/button'
import { InventoryReport } from '@/components/app/report-inventory'
import { ListingsReport } from '@/components/app/report-listings'
import { OperationsReport } from '@/components/app/report-operations'
import { SalesReport } from '@/components/app/report-sales'
import { ExportReportButton } from '@/components/app/export-report-button'
import { ReportStatusStrip } from '@/components/app/report-status'
import { ReportsToolbar } from '@/components/app/reports-toolbar'
import { SavedReportsPanel } from '@/components/app/saved-reports-panel'
import { ErrorState, Notice, PageHeader, Skeleton } from '@/components/app/states'
import { useReport, useReportAccounts, useReportsContext, useReportStatusSync } from '@/hooks/use-reports'
import { formatDateTime } from '@/lib/format'
import { isScopeRefusal, reportErrorText } from '@/lib/report-messages'
import { compactReportSearch, ignoredByTab, ignoredFilterNames, REPORT_TABS, searchToReportInput, TAB_METRICS, todayIn, type ReportSearch, type ReportTab } from '@/lib/reports'
import type { Breakpoint } from '@/hooks/use-breakpoint'

const TAB_LABEL: Record<ReportTab, string> = { sales: 'Sales', inventory: 'Inventory', listings: 'Listings', operations: 'Automation' }

/**
 * The Reports screen (docs/product-design.md 4.7): filters, then one section per tab (Sales, Inventory, Listings, Automation). Every number comes from one server read in one
 * snapshot with its as-of time and metric versions; currencies are never added; unknown stays Unknown with its reason. A failed run shows its sentence and "Try again"; a failed
 * refresh keeps the older numbers and says so. Nothing here exports a file, calls a marketplace or uses AI.
 */
export function ReportsScreen({ search, go, breakpoint }: { search: ReportSearch; go: (next: ReportSearch, replace?: boolean) => void; breakpoint?: Breakpoint }) {
  const { timeZone, now, exportApi, queryClient, saved } = useReportsContext()
  const today = useMemo(() => todayIn(timeZone, (now ?? (() => new Date()))()), [timeZone, now])
  const tab: ReportTab = search.tab ?? 'sales'
  const input = useMemo(() => searchToReportInput(search, today), [search, today])
  const { metrics: _metrics, ...exportScope } = input
  const report = useReport(input)
  useReportStatusSync(report)
  const accounts = useReportAccounts()
  const ignored = ignoredFilterNames(search)
  const unused = report.data ? ignoredByTab(tab, search) : []
  const when = (iso: string) => formatDateTime(iso, undefined, report.data?.scope.timezone ?? timeZone)

  const body = () => {
    if (report.status === 'loading') return <div role="status" aria-label="Running the report" className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-24 w-full" />)}</div>
    if (report.status === 'error' || !report.data) {
      const refusal = isScopeRefusal(report.error)
      return (
        <ErrorState
          title={refusal ? 'These filters cannot be used' : 'Could not run the report'}
          message={reportErrorText(report.error)}
          actions={refusal
            ? <Button size="sm" color="secondary" onPress={() => go(compactReportSearch({ tab: search.tab }), true)}>Reset filters</Button>
            : <Button size="sm" color="secondary" onPress={() => void report.refetch()}>Try again</Button>}
        />
      )
    }
    const data = report.data
    return (
      <div className="space-y-6">
        {unused.length > 0 && <Notice title="Some filters do not apply to this section">{`These choices change nothing here: ${unused.join(', ')}. This section follows its own definition (see "How this is calculated").`}</Notice>}
        {tab === 'sales' && <SalesReport report={data} accounts={accounts.data ?? []} />}
        {tab === 'inventory' && <InventoryReport report={data} when={when} />}
        {tab === 'listings' && <ListingsReport report={data} />}
        {tab === 'operations' && <OperationsReport report={data} />}
        <p className="text-xs text-tertiary">Management figures, not tax accounting. Tax is never included, and amounts in different currencies are never added together.</p>
      </div>
    )
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="Reports"
        description="Sales, stock, listings and automation figures for a period. Every number says when it was taken and how it is defined."
        actions={(
          <>
            {exportApi && <ExportReportButton scope={exportScope} metricIds={TAB_METRICS[tab]} api={exportApi} queryClient={queryClient} label="Export" />}
            <Button size="md" color="secondary" iconLeading={RefreshCw01} data-refresh onPress={() => void report.refetch()}>Refresh</Button>
          </>
        )}
      />
      {ignored.length > 0 && (
        <Notice tone="warning" role="status" title="Some filters in the link were not applied" icon={BarChartSquare02}>
          {`The report is running without: ${ignored.join(', ')}. `}
          <Button size="sm" color="link-color" className="min-h-6" onPress={() => go(compactReportSearch(search), true)}>Dismiss</Button>
        </Notice>
      )}
      <ReportsToolbar
        search={search}
        today={today}
        accounts={accounts}
        breakpoint={breakpoint}
        onApply={(next) => go(compactReportSearch(next))}
        onReset={() => go(compactReportSearch({ tab: search.tab }))}
        onRetryAccounts={() => void accounts.refetch()}
      />
      {saved && <SavedReportsPanel search={search} today={today} metricIds={TAB_METRICS[tab]} go={(next) => go(compactReportSearch(next))} />}
      <ReportStatusStrip report={report.data} error={report.error} onRetry={() => void report.refetch()} />
      <Tabs selectedKey={tab} onSelectionChange={(key) => go(compactReportSearch({ ...search, tab: key as ReportTab }), true)} keyboardActivation="automatic">
        <Tabs.List type="underline" size="md" aria-label="Report sections" items={REPORT_TABS.map((id) => ({ id, label: TAB_LABEL[id] }))} className="mb-5">
          {(t) => <Tabs.Item id={t.id}>{t.label}</Tabs.Item>}
        </Tabs.List>
        {REPORT_TABS.map((id) => <Tabs.Panel key={id} id={id}>{id === tab ? body() : null}</Tabs.Panel>)}
      </Tabs>
    </div>
  )
}
