import { describeAudit, actorLabel } from '@/lib/audit'
import { formatCount, formatDateTime } from '@/lib/format'
import type { ProductAuditDto } from '@/server/product-dto'
import { Button } from '@/components/base/buttons/button'
import { EmptyState, ErrorState, Skeleton } from './states'

/** Change history of one product (newest first): who, what, when, and the before and after of each field. Paginated by the server. */
export function HistoryPanel({ status, data, error, page, onPage, onRetry, timeZone }: {
  status: 'loading' | 'error' | 'ready'
  data?: ProductAuditDto
  error?: string
  page: number
  onPage: (page: number) => void
  onRetry: () => void
  timeZone?: string | null
}) {
  if (status === 'loading') return <div role="status" aria-label="Loading history" className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16 w-full" />)}</div>
  if (status === 'error' || !data) return <ErrorState title="Could not load the history" message={error} actions={<Button size="sm" color="secondary" onPress={onRetry}>Try again</Button>} />
  if (data.total === 0) return <EmptyState title="No history yet">Changes to this product are recorded here as they happen.</EmptyState>
  return (
    <section aria-labelledby="history-heading" className="space-y-4">
      <h2 id="history-heading" className="text-md font-semibold text-primary">History <span className="text-sm font-normal text-tertiary tabular-nums">({formatCount(data.total)} entries, newest first)</span></h2>
      <ol className="divide-y divide-secondary rounded-xl border border-secondary">
        {data.items.map((entry) => {
          const { title, details, versionText } = describeAudit(entry)
          return (
            <li key={entry.id} className="space-y-2 px-4 py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <p className="text-sm font-semibold text-primary">{title}</p>
                <p className="text-sm text-tertiary">
                  {actorLabel(entry.actor)} · <time dateTime={entry.occurredAt} title={`${entry.occurredAt} (UTC)`} className="tabular-nums">{formatDateTime(entry.occurredAt, undefined, timeZone)}</time>
                </p>
              </div>
              {details.length > 0 && (
                <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
                  {details.map((d) => (
                    <div key={d.label} className="contents">
                      <dt className="text-tertiary">{d.label}</dt>
                      <dd className="min-w-0 break-words text-secondary">
                        {d.text ?? (
                          <>
                            {d.from !== undefined && <><span className="sr-only">From </span><span className="text-tertiary line-through decoration-1">{d.from}</span><span aria-hidden="true"> → </span><span className="sr-only"> to </span></>}
                            <span className="text-primary">{d.to}</span>
                          </>
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
              {versionText && <p className="text-xs text-tertiary tabular-nums">{versionText}</p>}
            </li>
          )
        })}
      </ol>
      {data.pageCount > 1 && (
        <div className="flex items-center justify-between gap-3">
          <p role="status" className="text-sm text-tertiary tabular-nums">Page {page} of {data.pageCount}</p>
          <div className="flex gap-3" role="group" aria-label="History pages">
            <Button size="sm" color="secondary" isDisabled={page <= 1} onPress={() => onPage(page - 1)}>Newer</Button>
            <Button size="sm" color="secondary" isDisabled={page >= data.pageCount} onPress={() => onPage(page + 1)}>Older</Button>
          </div>
        </div>
      )}
    </section>
  )
}
