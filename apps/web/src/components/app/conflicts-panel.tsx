import { AlertCircle } from '@untitledui/icons'
import { Button } from '@/components/base/buttons/button'
import { formatCount, formatDateTime } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import type { Load } from '@/hooks/use-listings'
import type { ConflictListDto } from '@/server/sales-dto'
import { ConflictBadge } from './sales-badges'
import { SelectField } from './form-fields'
import { Pager } from './pager'
import { EmptyState, ErrorState, Notice, Skeleton } from './states'
import { NO_AUTOMATIC_ACTION } from './conflict-drawer'

const VIEWS = [{ value: 'open', label: 'Open conflicts' }, { value: 'closed', label: 'Closed conflicts' }, { value: 'all', label: 'All conflicts' }] as const

/** The Conflicts tab: orders that could not be fully allocated, open first. Opening one shows both orders and the resolution form. */
export function ConflictsPanel({ list, view, onView, page, onPage, onOpen, timeZone }: {
  list: Load<ConflictListDto>
  view: 'open' | 'closed' | 'all'
  onView: (view: 'open' | 'closed' | 'all') => void
  page: number
  onPage: (page: number) => void
  onOpen: (conflictId: string, label: string) => void
  timeZone?: string | null
}) {
  const body = () => {
    if (list.status === 'loading') return <div role="status" aria-label="Loading conflicts" className="space-y-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-20 w-full" />)}</div>
    if (list.status === 'error' || !list.data) return <ErrorState title="Could not load the conflicts" message={publicMessage(list.error)} actions={<Button size="sm" color="secondary" onPress={() => void list.refetch()}>Try again</Button>} />
    const data = list.data
    if (data.total === 0) {
      return (
        <EmptyState icon={AlertCircle} title={view === 'open' ? 'No open conflicts' : view === 'closed' ? 'No closed conflicts' : 'No conflicts yet'}>
          A conflict appears when an order arrives for more units than are in stock, for example when two marketplaces sell the last unit at nearly the same time. Nothing needs your attention here.
        </EmptyState>
      )
    }
    if (data.items.length === 0) return <EmptyState title="No conflicts on this page" actions={<Button size="md" color="secondary" onPress={() => onPage(1)}>Go to the first page</Button>}>There are {formatCount(data.total)} conflicts, but this page is past the end.</EmptyState>
    return (
      <ul aria-label="Conflicts" className="space-y-3">
        {data.items.map((c) => (
          <li key={c.id} className="space-y-2 rounded-xl border border-secondary p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button size="sm" color="link-color" className="min-h-6 [overflow-wrap:anywhere]" data-conflict-open={c.id} onPress={() => onOpen(c.id, c.orderReference)}>{c.orderReference}<span className="sr-only">, open the conflict</span></Button>
              <ConflictBadge status={c.status} />
            </div>
            <p className="text-secondary">{c.account.displayName} · {c.sku ?? 'No SKU'} · <time dateTime={c.orderedAt}>{formatDateTime(c.orderedAt, undefined, timeZone)}</time></p>
            <p className="text-secondary tabular-nums">Ordered {c.requestedQuantity}, in stock {c.allocatedQuantity}, short {c.unfulfilledQuantity}.</p>
            {c.status !== 'open' && c.resolutionNote && <p className="text-secondary [overflow-wrap:anywhere]">Note: {c.resolutionNote}</p>}
          </li>
        ))}
      </ul>
    )
  }
  return (
    <div className="space-y-4">
      <Notice title="What a conflict is">{NO_AUTOMATIC_ACTION}</Notice>
      <div className="max-w-xs"><SelectField label="Show" value={view} onChange={(e) => onView(e.target.value as typeof view)} options={VIEWS.map((v) => ({ value: v.value, label: v.label }))} /></div>
      {list.stale && <Notice tone="warning" role="status" title="Showing older results">The latest refresh failed ({publicMessage(list.error)}). <Button size="sm" color="link-color" className="min-h-6" onPress={() => void list.refetch()}>Retry</Button></Notice>}
      <section aria-label="Conflict results" aria-busy={list.status === 'loading' || list.fetching}>{body()}</section>
      {list.data && <Pager page={page} pageSize={list.data.pageSize} total={list.data.total} pageCount={Math.max(1, Math.ceil(list.data.total / list.data.pageSize))} onPage={onPage} noun="Conflicts" />}
    </div>
  )
}
