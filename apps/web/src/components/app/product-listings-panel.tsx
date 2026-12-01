import { useQuery } from '@tanstack/react-query'
import { Package } from '@untitledui/icons'
import { productListingsKey, useListingsContext, useOpenIntentRefresh } from '@/hooks/use-listings'
import { hasOpenIntent } from '@/lib/listings'
import type { ListingsApi } from '@/lib/listings-api'
import { publicMessage } from '@/lib/messages'
import type { AccountColumnDto, CellDto } from '@/server/listing-dto'
import type { ProductListItemDto } from '@/server/product-dto'
import { Button } from '@/components/base/buttons/button'
import { ListingCell } from './listing-cell'
import { useListingActions } from './listing-actions'
import { AccountHeading, cellHandlers, targetOf } from './listing-matrix'
import { EmptyState, ErrorState, Notice, Skeleton } from './states'

type ProductListings = { columns: AccountColumnDto[]; cells: CellDto[] | null; hiddenLiveListings: number }

/**
 * The matrix has no "one product" filter yet (reported as a contract gap), so the product tab searches the matrix for its SKU and picks its
 * own row; the SKU always matches itself, and the natural SKU order puts it on the first page unless a custom SKU is a substring of many others.
 */
export async function fetchProductListings(api: ListingsApi, product: { id: string; sku: string }): Promise<ProductListings> {
  let columns: AccountColumnDto[] = []
  let hidden = 0
  for (let page = 1; page <= 4; page++) {
    const result = await api.matrix({ search: product.sku, archived: 'include', sort: 'sku', pageSize: 50, page })
    columns = result.columns
    hidden = result.hiddenLiveListings
    const row = result.rows.find((r) => r.product.id === product.id)
    if (row) return { columns, cells: row.cells, hiddenLiveListings: hidden }
    if (page >= result.pageCount) break
  }
  return { columns, cells: null, hiddenLiveListings: hidden }
}

/** The "Marketplace listings" tab of a product: the same cells, panel and commands as the matrix, for this product's accounts. */
export function ProductListingsPanel({ product }: { product: Pick<ProductListItemDto, 'id' | 'sku' | 'title' | 'originalTitle'> }) {
  const { api, queryClient, timeZone } = useListingsContext()
  const refresh = useOpenIntentRefresh()
  const q = useQuery({ queryKey: productListingsKey(product.id, product.sku), queryFn: () => fetchProductListings(api, product), retry: false, refetchInterval: (query) => refresh(hasOpenIntent(query.state.data?.cells ?? []), query.state.dataUpdateCount), refetchIntervalInBackground: false }, queryClient)
  const data = q.data
  const { actions, overlays, bar, message } = useListingActions((id) => data?.columns.find((c) => c.id === id)?.displayName ?? 'an account')

  if (q.status === 'pending') return <div role="status" aria-label="Loading marketplace listings" className="space-y-3"><Skeleton className="h-6 w-48" /><Skeleton className="h-40 w-full" /></div>
  if (!data) return <ErrorState title="Could not load the marketplace listings" message={publicMessage(q.error)} actions={<Button size="sm" color="secondary" onPress={() => void q.refetch()}>Try again</Button>} />
  return (
    <section aria-label="Marketplace listings of this product" className="space-y-4">
      {q.isError && <Notice tone="warning" role="status" title="Showing older results">The latest refresh failed ({publicMessage(q.error)}). <Button size="sm" color="link-color" onPress={() => void q.refetch()}>Retry</Button></Notice>}
      {data.hiddenLiveListings > 0 && <Notice tone="warning" role="status" title="Some listings are on accounts that are turned off">They have no card here but may still be live. The Marketplace listings screen lists them.</Notice>}
      {data.columns.length === 0 ? (
        <EmptyState icon={Package} title="No marketplace account is enabled yet">Listings need an account on a marketplace. Accounts are set up in a later step, so there is nothing to list this product on yet.</EmptyState>
      ) : !data.cells ? (
        <ErrorState title="This product was not found in the listing matrix" message="Open the Marketplace listings screen and search for its SKU." />
      ) : (
        <>
          {message}
          {bar}
          <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-label="Accounts">
            {data.columns.map((column, i) => {
              const cell = data.cells![i]!
              const target = targetOf(product, column, cell)
              return (
                <li key={column.id} className="space-y-3 rounded-xl border border-secondary p-4">
                  <AccountHeading column={column} />
                  <ListingCell cell={cell} target={target} handlers={cellHandlers(actions, target)} timeZone={timeZone} />
                </li>
              )
            })}
          </ul>
        </>
      )}
      {overlays}
    </section>
  )
}
