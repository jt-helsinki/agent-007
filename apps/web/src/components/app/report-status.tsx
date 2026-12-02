import { CheckCircle, Clock, RefreshCw01 } from '@untitledui/icons'
import { Button } from '@/components/base/buttons/button'
import { useReportStatus } from '@/hooks/use-reports'
import { formatDate, formatDateTime } from '@/lib/format'
import { dateBasisText } from '@/lib/report-messages'
import { reportErrorText } from '@/lib/report-messages'
import type { ReportDto } from '@/server/reports-dto'
import { Notice } from './states'

const day = (local: string) => formatDate(`${local}T00:00:00Z`, undefined, 'UTC')

/**
 * What the numbers on screen ARE: the snapshot instant (as-of), the period and date basis, the time zone, and the metric versions. Read from the TanStack DB status row of the
 * run plus the resolved scope the server returned (not the requested one), so it always describes the numbers shown. A failed refresh keeps the old numbers and says so.
 */
export function ReportStatusStrip({ report, error, onRetry }: { report: ReportDto | undefined; error: unknown; onRetry: () => void }) {
  const status = useReportStatus()
  const zone = report?.scope.timezone
  return (
    <div className="space-y-3" data-report-state={status.state}>
      {status.state === 'stale' && (
        <Notice tone="warning" role="status" icon={RefreshCw01} title="Showing the last report; the refresh failed">
          {reportErrorText(error)} The numbers below are as of {status.asOf ? formatDateTime(status.asOf, undefined, zone) : 'an earlier run'}. <Button size="sm" color="link-color" className="min-h-6" onPress={onRetry}>Try again</Button>
        </Notice>
      )}
      <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-secondary px-3 py-2 text-sm text-secondary">
        {status.state === 'loading' && <span className="inline-flex items-center gap-1.5"><Clock className="size-4 text-fg-quaternary" aria-hidden="true" />Running the report…</span>}
        {status.state === 'refreshing' && <span className="inline-flex items-center gap-1.5"><RefreshCw01 className="size-4 text-fg-quaternary" aria-hidden="true" />Refreshing…</span>}
        {report && status.asOf && (
          <>
            <span className="inline-flex items-center gap-1.5"><CheckCircle className="size-4 text-fg-quaternary" aria-hidden="true" /><span><span className="font-semibold text-primary">As of</span> <time dateTime={status.asOf}>{formatDateTime(status.asOf, undefined, zone)}</time> ({zone})</span></span>
            <span><span className="font-semibold text-primary">Period</span> {day(report.scope.from)} to {day(report.scope.to)}, by {dateBasisText(report.scope.dateBasis).toLowerCase()}</span>
            <span className="text-tertiary" data-metric-versions>{status.metrics.map((m) => `${m.id} v${m.version}`).join(', ')}</span>
          </>
        )}
      </div>
    </div>
  )
}
