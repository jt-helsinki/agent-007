import type { SortDescriptor } from 'react-aria-components'
import { Table } from '@/components/application/table/table'
import { atLeast, useBreakpoint, type Breakpoint } from '@/hooks/use-breakpoint'
import { formatDateTime, formatPrice } from '@/lib/format'
import { UNMATCHED_EXPLANATION } from '@/lib/sales-messages'
import type { SalesSearch } from '@/lib/sales'
import type { SaleRowDto } from '@/server/sales-dto'
import { ConflictBadge, FulfilmentBadge, Figure, MatchBadge, PaymentBadge, SyncBadge, CancellationBadge } from './sales-badges'

type SortKey = NonNullable<SalesSearch['sort']>
type Column = { id: string; label: string; min: Breakpoint; compactOnly?: boolean; fullOnly?: boolean; sort?: SortKey; align?: 'right'; rowHeader?: boolean; className?: string }

// Which columns show at which width. Below `lg` the order, payment, fulfilment, match, conflict and sync states share ONE column of badges and the order
// cell carries date, account and reference; at `lg` every figure and state has its own column. Columns are left OUT of the table (not hidden with CSS).
const COLUMNS: Column[] = [
  { id: 'date', label: 'Order date', min: 'lg', fullOnly: true, sort: 'ordered', className: 'min-w-36' },
  { id: 'account', label: 'Channel and account', min: 'lg', fullOnly: true, className: 'min-w-32' },
  { id: 'order', label: 'Order reference', min: 'lg', fullOnly: true, sort: 'order', rowHeader: true, className: 'min-w-36' },
  { id: 'orderCompact', label: 'Order', min: 'sm', compactOnly: true, sort: 'ordered', rowHeader: true, className: 'min-w-48' },
  { id: 'sku', label: 'SKU', min: 'sm', sort: 'sku' },
  { id: 'units', label: 'Units', min: 'sm', align: 'right' },
  { id: 'currency', label: 'Currency', min: 'lg', fullOnly: true },
  { id: 'gross', label: 'Gross item amount', min: 'md', align: 'right' },
  { id: 'fees', label: 'Fees', min: 'lg', fullOnly: true, align: 'right' },
  { id: 'refunds', label: 'Refunds', min: 'lg', fullOnly: true, align: 'right' },
  { id: 'shipping', label: 'Shipping', min: 'lg', fullOnly: true, align: 'right' },
  { id: 'net', label: 'Net item amount', min: 'sm', align: 'right' },
  { id: 'payment', label: 'Payment', min: 'lg', fullOnly: true },
  { id: 'fulfilment', label: 'Fulfilment', min: 'lg', fullOnly: true },
  { id: 'match', label: 'Match', min: 'lg', fullOnly: true },
  { id: 'conflict', label: 'Conflict', min: 'lg', fullOnly: true },
  { id: 'sync', label: 'Removal elsewhere', min: 'lg', fullOnly: true },
  { id: 'status', label: 'Status', min: 'sm', compactOnly: true },
]
const SORT_COLUMN: Record<SortKey, string> = { ordered: 'date', order: 'order', sku: 'sku' }

/** What a manual sale's reference shows: the key is a machine value, so it is cut short. */
export const referenceLabel = (sale: Pick<SaleRowDto, 'manual' | 'orderReference'>): string => (sale.manual ? `Manual sale ${sale.orderReference.replace(/^manual:/, '').slice(0, 8)}` : sale.orderReference)

function OpenButton({ sale, onOpen }: { sale: SaleRowDto; onOpen: (sale: SaleRowDto) => void }) {
  return (
    <button type="button" data-sale-open={sale.orderLineId} onClick={() => onOpen(sale)} className="min-h-6 rounded-sm text-left font-medium text-primary underline-offset-2 outline-focus-ring [overflow-wrap:anywhere] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2">
      {referenceLabel(sale)}<span className="sr-only">, open details</span>
    </button>
  )
}

/** Every state badge of a sale, wrapped. Unmatched carries its explanation as text, not only a tooltip. */
export function SaleStatuses({ sale, withSync = true }: { sale: SaleRowDto; withSync?: boolean }) {
  return (
    <div className="flex max-w-60 flex-wrap items-start gap-1.5">
      <PaymentBadge state={sale.paymentState} />
      {sale.cancellationState !== 'none' && <CancellationBadge state={sale.cancellationState} />}
      <FulfilmentBadge state={sale.fulfilmentState} />
      <MatchBadge state={sale.match} />
      {sale.conflict.status !== 'none' && <ConflictBadge status={sale.conflict.status} />}
      {withSync && sale.syncState !== 'none' && <SyncBadge state={sale.syncState} />}
      {sale.match === 'unmatched' && <p className="basis-full text-xs text-secondary">{UNMATCHED_EXPLANATION}</p>}
    </div>
  )
}

/**
 * The Orders table (docs/product-design.md 4.6). Presentational: rows, sort and opening a sale come from the screen. A real grid for keyboard users (arrow keys
 * between cells, Enter opens the sale), a real button on the order reference, sortable headers with aria-sort, a sticky header inside a bounded, focusable,
 * named scroll region. Money is exact and every amount carries its own currency: there is no total across currencies.
 */
export function SalesTable({ rows, sort, direction, onSort, onOpen, locale, timeZone, breakpoint }: {
  rows: SaleRowDto[]
  sort: SortKey
  direction: 'asc' | 'desc'
  onSort: (key: SortKey) => void
  onOpen: (sale: SaleRowDto) => void
  locale?: string
  timeZone?: string | null
  breakpoint?: Breakpoint
}) {
  const measured = useBreakpoint()
  const width = breakpoint ?? measured
  const full = atLeast(width, 'lg')
  const columns = COLUMNS.filter((c) => atLeast(width, c.min) && (full ? !c.compactOnly : !c.fullOnly))
  const descriptor: SortDescriptor = { column: full ? SORT_COLUMN[sort] : sort === 'ordered' ? 'orderCompact' : SORT_COLUMN[sort], direction: direction === 'asc' ? 'ascending' : 'descending' }
  const sortOf = (id: string): SortKey | undefined => COLUMNS.find((c) => c.id === id)?.sort

  const cell = (id: string, s: SaleRowDto) => {
    switch (id) {
      case 'date': return <time dateTime={s.orderedAt} title={`${s.orderedAt} (UTC)`} className="whitespace-nowrap">{formatDateTime(s.orderedAt, locale, timeZone)}</time>
      case 'account': return <span className="block max-w-44 truncate" title={`${s.account.providerKey}`}>{s.account.displayName}<span className="block text-xs text-tertiary">{s.manual ? 'No marketplace' : s.account.providerKey}</span></span>
      case 'order': return <OpenButton sale={s} onOpen={onOpen} />
      case 'orderCompact':
        return (
          <div className="min-w-0">
            <OpenButton sale={s} onOpen={onOpen} />
            <span className="block text-xs text-tertiary">{s.account.displayName} · <time dateTime={s.orderedAt} title={`${s.orderedAt} (UTC)`}>{formatDateTime(s.orderedAt, locale, timeZone)}</time></span>
          </div>
        )
      case 'sku': return s.sku ? <span className="block max-w-44 truncate tabular-nums" title={s.title ?? undefined}>{s.sku}{s.title && <span className="block truncate text-xs text-tertiary">{s.title}</span>}</span> : <span className="text-tertiary">No SKU</span>
      case 'units': return <>{s.units}{s.stock.restocked > 0 && <span className="block text-xs text-tertiary">{s.stock.restocked} restocked</span>}</>
      case 'currency': return <span className="tabular-nums">{s.gross.currency}</span>
      case 'gross': return <span className="whitespace-nowrap">{formatPrice(s.gross, locale)}</span>
      case 'fees': return <Figure figure={s.fees} locale={locale} />
      case 'refunds': return <Figure figure={s.refunds} locale={locale} />
      case 'shipping': return <Figure figure={s.shipping} locale={locale} />
      case 'net': return <Figure figure={s.net} locale={locale} />
      case 'payment': return <><PaymentBadge state={s.paymentState} />{s.cancellationState !== 'none' && <span className="mt-1 block"><CancellationBadge state={s.cancellationState} /></span>}</>
      case 'fulfilment': return <FulfilmentBadge state={s.fulfilmentState} />
      case 'match': return <><MatchBadge state={s.match} />{s.match === 'unmatched' && <span className="mt-1 block max-w-48 text-xs whitespace-normal text-secondary">{UNMATCHED_EXPLANATION}</span>}</>
      case 'conflict': return <ConflictBadge status={s.conflict.status} />
      case 'sync': return <SyncBadge state={s.syncState} />
      case 'status': return <SaleStatuses sale={s} />
      default: return null
    }
  }

  return (
    <Table
      aria-label="Sales"
      size="sm"
      sortDescriptor={descriptor}
      onSortChange={(next) => {
        const key = sortOf(String(next.column))
        if (key) onSort(key)
      }}
      onRowAction={(key) => { const sale = rows.find((r) => r.orderLineId === String(key)); if (sale) onOpen(sale) }}
      containerClassName="max-h-[min(72dvh,52rem)] overflow-auto"
      containerProps={{ role: 'region', 'aria-label': 'Sales table, scrolls sideways when narrow', tabIndex: 0 }}
      className="min-w-full"
    >
      <Table.Header className="sticky top-0 z-10" columns={columns}>
        {(c) => (
          <Table.Head id={c.id} isRowHeader={c.rowHeader} allowsSorting={Boolean(c.sort)} className={[c.align === 'right' ? 'text-right' : '', c.className ?? ''].join(' ')} label={c.label} />
        )}
      </Table.Header>
      <Table.Body items={rows}>
        {(item) => (
          <Table.Row id={item.orderLineId} columns={columns} textValue={`${referenceLabel(item)} ${item.sku ?? ''}`} className="cursor-pointer">
            {(c) => <Table.Cell className={[c.align === 'right' ? 'text-right tabular-nums' : '', 'align-top'].join(' ')}>{cell(c.id, item)}</Table.Cell>}
          </Table.Row>
        )}
      </Table.Body>
    </Table>
  )
}

/** Below `sm`: one card per sale (360px baseline), the same facts as the table row. */
export function SalesCards({ rows, onOpen, locale, timeZone }: { rows: SaleRowDto[]; onOpen: (sale: SaleRowDto) => void; locale?: string; timeZone?: string | null }) {
  return (
    <ul aria-label="Sales" className="space-y-3">
      {rows.map((s) => (
        <li key={s.orderLineId} className="space-y-3 rounded-xl border border-secondary p-3">
          <div className="min-w-0">
            <OpenButton sale={s} onOpen={onOpen} />
            <p className="text-xs text-tertiary">{s.account.displayName} · <time dateTime={s.orderedAt}>{formatDateTime(s.orderedAt, locale, timeZone)}</time></p>
            <p className="text-sm text-secondary [overflow-wrap:anywhere]">{s.sku ?? 'No SKU'}{s.title ? ` · ${s.title}` : ''}, {s.units} {s.units === 1 ? 'unit' : 'units'}</p>
          </div>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
            <div><dt className="text-xs text-tertiary">Gross</dt><dd className="tabular-nums">{formatPrice(s.gross, locale)}</dd></div>
            <div><dt className="text-xs text-tertiary">Net</dt><dd><Figure figure={s.net} locale={locale} /></dd></div>
            <div><dt className="text-xs text-tertiary">Fees</dt><dd><Figure figure={s.fees} locale={locale} /></dd></div>
            <div><dt className="text-xs text-tertiary">Refunds</dt><dd><Figure figure={s.refunds} locale={locale} /></dd></div>
            <div><dt className="text-xs text-tertiary">Shipping</dt><dd><Figure figure={s.shipping} locale={locale} /></dd></div>
            <div><dt className="text-xs text-tertiary">Currency</dt><dd className="tabular-nums">{s.gross.currency}</dd></div>
          </dl>
          <SaleStatuses sale={s} />
        </li>
      ))}
    </ul>
  )
}
