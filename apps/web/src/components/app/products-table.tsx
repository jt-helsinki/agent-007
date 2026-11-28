import type { SortDescriptor } from 'react-aria-components'
import { Link as AriaLink } from 'react-aria-components'
import { Table } from '@/components/application/table/table'
import { atLeast, useBreakpoint, type Breakpoint } from '@/hooks/use-breakpoint'
import type { ProductListItemDto } from '@/server/product-dto'
import type { SortKey } from '@/lib/products-search'
import { formatDate, formatPrice } from '@/lib/format'
import { ProductStatusBadge } from './status-badge'
import { ProductThumb } from './product-thumb'

type Column = { id: string; label: string; min: Breakpoint; sort?: SortKey; align?: 'right'; hiddenLabel?: boolean; rowHeader?: boolean; className?: string }

// Which columns show at which width. The Title cell carries the SKU as its second line, so a narrow screen still names every row.
// Columns are left OUT of the table (not hidden with CSS) so keyboard grid navigation never lands on an invisible cell.
const COLUMNS: Column[] = [
  { id: 'photo', label: 'Photo', min: 'md', hiddenLabel: true, className: 'w-16' },
  { id: 'title', label: 'Title and SKU', min: 'base', sort: 'title', rowHeader: true, className: 'w-full min-w-44' },
  { id: 'category', label: 'Category', min: 'lg' },
  { id: 'condition', label: 'Condition', min: 'md' },
  { id: 'stock', label: 'Stock', min: 'base', sort: 'stock', align: 'right' },
  { id: 'status', label: 'Status', min: 'base' },
  { id: 'price', label: 'Price', min: 'sm', sort: 'price', align: 'right' },
  { id: 'updated', label: 'Updated', min: 'lg', sort: 'updated' },
]
const SORT_COLUMN: Partial<Record<SortKey, string>> = { title: 'title', stock: 'stock', price: 'price', updated: 'updated' }
const COLUMN_SORT: Record<string, SortKey | undefined> = Object.fromEntries(COLUMNS.filter((c) => c.sort).map((c) => [c.id, c.sort]))

/**
 * The Products table (docs/product-design.md §4.2). Presentational: rows, sort and navigation come from the route. A real grid for
 * keyboard users (arrow keys between cells, Enter opens the product), a real link on the title, sortable headers with aria-sort, a sticky
 * header inside a bounded, focusable, named scroll region.
 */
export function ProductsTable({ rows, sort, direction, onSort, onOpen, locale, timeZone, breakpoint }: {
  rows: ProductListItemDto[]
  sort: SortKey
  direction: 'asc' | 'desc'
  onSort: (key: SortKey) => void
  onOpen: (id: string) => void
  locale?: string
  timeZone?: string | null
  breakpoint?: Breakpoint
}) {
  const measured = useBreakpoint()
  const width = breakpoint ?? measured
  const columns = COLUMNS.filter((c) => atLeast(width, c.min))
  const sortColumn = SORT_COLUMN[sort]
  const descriptor: SortDescriptor | undefined = sortColumn ? { column: sortColumn, direction: direction === 'asc' ? 'ascending' : 'descending' } : undefined

  const cell = (id: string, item: ProductListItemDto) => {
    switch (id) {
      case 'photo': return <ProductThumb imageId={item.primaryImageId} />
      case 'title':
        return (
          <div className="min-w-0">
            <AriaLink href={`/products/${item.id}`} className="line-clamp-2 rounded-sm font-medium text-primary outline-focus-ring hover:underline focus-visible:outline-2 focus-visible:outline-offset-2">
              {item.title ?? item.originalTitle}
            </AriaLink>
            <span className="block text-xs text-tertiary tabular-nums">{item.sku}</span>
          </div>
        )
      case 'category': return item.category ?? '—'
      case 'condition': return item.condition ?? '—'
      case 'stock':
        return (
          <>
            <span className="block">{item.available}</span>
            {item.reserved > 0 && <span className="block text-xs text-tertiary">{item.reserved} reserved</span>}
          </>
        )
      case 'status': return <ProductStatusBadge status={item.status} />
      case 'price': return <span className="whitespace-nowrap">{formatPrice(item.defaultPrice, locale)}</span>
      case 'updated': return <time dateTime={item.updatedAt} title={`${item.updatedAt} (UTC)`}>{formatDate(item.updatedAt, locale, timeZone)}</time>
      default: return null
    }
  }

  return (
    <Table
      aria-label="Products"
      size="sm"
      sortDescriptor={descriptor}
      onSortChange={(next) => {
        const key = COLUMN_SORT[String(next.column)]
        if (key) onSort(key)
      }}
      onRowAction={(key) => onOpen(String(key))}
      containerClassName="max-h-[min(72dvh,52rem)] overflow-auto"
      containerProps={{ role: 'region', 'aria-label': 'Products table, scrolls sideways when narrow', tabIndex: 0 }}
      className="min-w-full"
    >
      <Table.Header className="sticky top-0 z-10" columns={columns}>
        {(c) => (
          <Table.Head id={c.id} isRowHeader={c.rowHeader} allowsSorting={Boolean(c.sort)} className={[c.align === 'right' ? 'text-right' : '', c.className ?? ''].join(' ')} label={c.hiddenLabel ? undefined : c.label}>
            {c.hiddenLabel ? <span className="sr-only">{c.label}</span> : null}
          </Table.Head>
        )}
      </Table.Header>
      <Table.Body items={rows}>
        {(item) => (
          <Table.Row id={item.id} columns={columns} textValue={`${item.title ?? item.originalTitle} ${item.sku}`} className="cursor-pointer">
            {(c) => (
              <Table.Cell className={[c.align === 'right' ? 'text-right tabular-nums' : '', c.id === 'title' ? 'max-w-72' : '', c.id === 'photo' ? 'w-16' : ''].join(' ')}>
                {cell(c.id, item)}
              </Table.Cell>
            )}
          </Table.Row>
        )}
      </Table.Body>
    </Table>
  )
}
