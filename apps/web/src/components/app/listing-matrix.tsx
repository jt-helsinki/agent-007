import { Link as AriaLink } from 'react-aria-components'
import { Badge } from '@/components/base/badges/badges'
import { Checkbox } from '@/components/base/checkbox/checkbox'
import type { AccountColumnDto, CellDto, FlatListingDto, MatrixRowDto } from '@/server/listing-dto'
import type { ProductListItemDto } from '@/server/product-dto'
import { isSelectable, targetLabel, type Selection, type Target } from '@/lib/listings'
import { ListingCell, type CellHandlers } from './listing-cell'
import { ProductStatusBadge } from './status-badge'
import { ProductThumb } from './product-thumb'

export type MatrixActions = {
  selection: Selection
  onSelect: (target: Target, on: boolean) => void
  onSelectMany: (targets: Target[], on: boolean) => void
  onOpenChannel: CellHandlers['onOpenChannel']
  onCommand: CellHandlers['onCommand']
  onPrepare: CellHandlers['onPrepare']
  preparing: (productId: string, accountId: string) => boolean
}

export const targetOf = (product: Pick<ProductListItemDto, 'id' | 'sku' | 'title' | 'originalTitle'>, column: AccountColumnDto, cell: CellDto): Target => ({
  listingId: cell.listingId ?? '', productId: product.id, accountId: column.id, label: targetLabel(product, column),
})
/** Handlers of ONE cell, taken from the shared actions. */
export function cellHandlers(actions: MatrixActions, target: Target): CellHandlers {
  return {
    selected: actions.selection.has(target.listingId), onSelect: actions.onSelect, onOpenChannel: actions.onOpenChannel, onCommand: actions.onCommand, onPrepare: actions.onPrepare,
    preparing: actions.preparing(target.productId, target.accountId),
  }
}

const ENVIRONMENT: Record<string, string> = { mock: 'Mock account', sandbox: 'Sandbox account' }
// `healthy` shows nothing. `unknown` (never checked) and any health from a newer server are a WARNING: the connection is not confirmed.
const HEALTH: Record<string, { label: string; color: 'warning' | 'error' }> = {
  unknown: { label: 'Connection not checked', color: 'warning' },
  degraded: { label: 'Connection degraded', color: 'warning' },
  failing: { label: 'Connection failing', color: 'error' },
  reauth_required: { label: 'Needs reconnecting', color: 'error' },
}
const NOT_CHECKED = HEALTH.unknown!
const healthNote = (health: string) => (health === 'healthy' ? null : Object.hasOwn(HEALTH, health) ? HEALTH[health]! : NOT_CHECKED)

/** Who an account column is: the owner's label, the provider name from its stored manifest, region, and anything the owner must know (mock, sandbox, health, turned off). */
export function AccountHeading({ column }: { column: AccountColumnDto }) {
  const note = healthNote(column.health)
  return (
    <div className="min-w-0 space-y-0.5 text-left">
      <p className="font-semibold text-primary [overflow-wrap:anywhere]">{column.displayName}</p>
      <p className="text-xs font-normal text-tertiary [overflow-wrap:anywhere]">
        {column.provider.known ? (column.provider.name ?? column.providerKey) : column.providerKey}{column.region ? `, ${column.region}` : ''}
      </p>
      <div className="flex flex-wrap gap-1 pt-0.5">
        {!column.enabled && <Badge type="pill-color" size="sm" color="gray">Turned off</Badge>}
        {Object.hasOwn(ENVIRONMENT, column.environment) && <Badge type="pill-color" size="sm" color="gray">{ENVIRONMENT[column.environment]}</Badge>}
        {note && <Badge type="pill-color" size="sm" color={note.color}>{note.label}</Badge>}
        {!column.provider.known && <Badge type="pill-color" size="sm" color="warning">Capabilities unknown</Badge>}
      </div>
    </div>
  )
}

export function ProductCell({ product }: { product: ProductListItemDto }) {
  return (
    <div className="flex min-w-0 items-start gap-3">
      <div className="hidden shrink-0 md:block"><ProductThumb imageId={product.primaryImageId} /></div>
      <div className="min-w-0 space-y-1">
        <AriaLink href={`/products/${product.id}?tab=listings`} className="line-clamp-2 min-h-6 rounded-sm font-medium text-primary outline-focus-ring hover:underline focus-visible:outline-2 focus-visible:outline-offset-2">
          {product.title ?? product.originalTitle}
        </AriaLink>
        <p className="text-xs text-tertiary tabular-nums">{product.sku} · stock {product.available}</p>
        <ProductStatusBadge status={product.status} />
      </div>
    </div>
  )
}

/**
 * The matrix: one row per product, one column per ENABLED account (from the server, never a fixed list). The product column is sticky; the
 * columns scroll inside this bounded, focusable, named region, so the page never scrolls sideways. A semantic table (not a grid), because
 * every cell holds its own buttons and links.
 */
export function ListingMatrixTable({ columns, rows, actions, timeZone, locale }: { columns: AccountColumnDto[]; rows: MatrixRowDto[]; actions: MatrixActions; timeZone?: string | null; locale?: string }) {
  const selectAll = (index: number) => {
    const targets = rows.flatMap((r) => (isSelectable(r.cells[index]!) ? [targetOf(r.product, columns[index]!, r.cells[index]!)] : []))
    const selected = targets.filter((t) => actions.selection.has(t.listingId)).length
    return { targets, selected }
  }
  return (
    <div role="region" aria-label="Listing matrix, scrolls sideways when there are many accounts" tabIndex={0} className="max-h-[min(72dvh,56rem)] overflow-auto rounded-xl border border-secondary outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2">
      <table className="min-w-full border-separate border-spacing-0 text-sm">
        <caption className="sr-only">Marketplace listings: one row per product, one column per account</caption>
        <thead>
          <tr>
            <th scope="col" className="sticky top-0 left-0 z-30 w-64 min-w-56 border-r border-b border-secondary bg-secondary px-4 py-3 text-left text-xs font-semibold text-quaternary">Product</th>
            {columns.map((c, i) => {
              const { targets, selected } = selectAll(i)
              return (
                <th key={c.id} scope="col" className="sticky top-0 z-20 w-72 min-w-64 border-b border-secondary bg-secondary px-4 py-3 align-top text-xs">
                  <AccountHeading column={c} />
                  {targets.length > 0 && (
                    <Checkbox
                      size="sm"
                      className="mt-2 min-h-6"
                      label="Select all on this page"
                      aria-label={`Select all on this page, ${c.displayName}`}
                      isSelected={selected === targets.length}
                      isIndeterminate={selected > 0 && selected < targets.length}
                      onChange={(on) => actions.onSelectMany(targets, on)}
                    />
                  )}
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.product.id}>
              <th scope="row" className="sticky left-0 z-10 w-64 min-w-56 border-r border-b border-secondary bg-primary px-4 py-3 text-left align-top font-normal">
                <ProductCell product={row.product} />
              </th>
              {row.cells.map((cell, i) => {
                const column = columns[i]!
                const target = targetOf(row.product, column, cell)
                return (
                  <td key={column.id} className="border-b border-secondary px-4 py-3 align-top">
                    <ListingCell cell={cell} target={target} handlers={cellHandlers(actions, target)} timeZone={timeZone} locale={locale} />
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Below `sm`: one card per product, each account as its own labelled block (no sideways scrolling at 360px). */
export function ListingCards({ columns, rows, actions, timeZone, locale }: { columns: AccountColumnDto[]; rows: MatrixRowDto[]; actions: MatrixActions; timeZone?: string | null; locale?: string }) {
  return (
    <ul className="space-y-4" aria-label="Products and their marketplace listings">
      {rows.map((row) => (
        <li key={row.product.id}>
          <article aria-label={`${row.product.sku} ${row.product.title ?? row.product.originalTitle}`} className="space-y-3 rounded-xl border border-secondary p-4">
            <ProductCell product={row.product} />
            <div className="divide-y divide-secondary">
              {row.cells.map((cell, i) => {
                const column = columns[i]!
                const target = targetOf(row.product, column, cell)
                return (
                  <div key={column.id} role="group" aria-label={column.displayName} className="space-y-2 py-3 first:pt-0 last:pb-0">
                    <AccountHeading column={column} />
                    <ListingCell cell={cell} target={target} handlers={cellHandlers(actions, target)} timeZone={timeZone} locale={locale} />
                  </div>
                )
              })}
            </div>
          </article>
        </li>
      ))}
    </ul>
  )
}

/** Flat view: one row per listing (many accounts). Narrow screens get cards. */
export function FlatListingsTable({ items, actions, narrow, timeZone, locale }: { items: FlatListingDto[]; actions: MatrixActions; narrow: boolean; timeZone?: string | null; locale?: string }) {
  if (narrow) {
    return (
      <ul className="space-y-4" aria-label="Marketplace listings">
        {items.map((item) => {
          const target = targetOf(item.product, item.account, item.cell)
          return (
            <li key={`${item.product.id}:${item.account.id}`}>
              <article aria-label={`${item.product.sku} on ${item.account.displayName}`} className="space-y-3 rounded-xl border border-secondary p-4">
                <ProductCell product={item.product} />
                <AccountHeading column={item.account} />
                <ListingCell cell={item.cell} target={target} handlers={cellHandlers(actions, target)} timeZone={timeZone} locale={locale} />
              </article>
            </li>
          )
        })}
      </ul>
    )
  }
  return (
    <div role="region" aria-label="Listings table, scrolls sideways when narrow" tabIndex={0} className="max-h-[min(72dvh,56rem)] overflow-auto rounded-xl border border-secondary outline-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2">
      <table className="min-w-full border-separate border-spacing-0 text-sm">
        <caption className="sr-only">Marketplace listings, one row per listing</caption>
        <thead>
          <tr>
            <th scope="col" className="sticky top-0 z-10 w-64 border-b border-secondary bg-secondary px-4 py-3 text-left text-xs font-semibold text-quaternary">Product</th>
            <th scope="col" className="sticky top-0 z-10 w-56 border-b border-secondary bg-secondary px-4 py-3 text-left text-xs font-semibold text-quaternary">Account</th>
            <th scope="col" className="sticky top-0 z-10 border-b border-secondary bg-secondary px-4 py-3 text-left text-xs font-semibold text-quaternary">Listing</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const target = targetOf(item.product, item.account, item.cell)
            return (
              <tr key={`${item.product.id}:${item.account.id}`}>
                <th scope="row" className="border-b border-secondary px-4 py-3 text-left align-top font-normal"><ProductCell product={item.product} /></th>
                <td className="border-b border-secondary px-4 py-3 align-top"><AccountHeading column={item.account} /></td>
                <td className="border-b border-secondary px-4 py-3 align-top"><ListingCell cell={item.cell} target={target} handlers={cellHandlers(actions, target)} timeZone={timeZone} locale={locale} /></td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
