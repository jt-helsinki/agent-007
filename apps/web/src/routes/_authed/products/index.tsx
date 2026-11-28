import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo } from 'react'
import { ProductsView } from '@/components/screens/products-view'
import { useProductList } from '@/hooks/use-products'
import { rememberProductsSearch } from '@/lib/list-memory'
import { productsSearchSchema, searchToListInput, withFilters, type ProductsSearch } from '@/lib/products-search'
import { getProductFacets } from '../../../server/products'

const authed = getRouteApi('/_authed')

// Products (docs/product-design.md §4.2). All state is in the URL; search, filters, sort and pages run on the server.
export const Route = createFileRoute('/_authed/products/')({
  validateSearch: (raw: Record<string, unknown>): ProductsSearch => productsSearchSchema.parse(raw),
  head: () => ({ meta: [{ title: 'Products · Marketplace Manager' }] }),
  // Filter choices. A failure must not block the table: it degrades to empty choices and a note.
  loader: async () => getProductFacets().then((facets) => ({ ...facets, failed: false })).catch(() => ({ categories: [] as string[], conditions: [] as string[], failed: true })),
  component: ProductsPage,
})

function ProductsPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const facets = Route.useLoaderData()
  const { session } = Route.useRouteContext()
  const { workspace } = authed.useLoaderData()

  const searchKey = JSON.stringify(search)
  const params = useMemo(() => searchToListInput(search), [searchKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const list = useProductList(session, params)
  useEffect(() => rememberProductsSearch(search), [searchKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const go = useCallback((next: ProductsSearch, replace = false) => void navigate({ search: next, replace }), [navigate])
  // Typing in the search box REPLACES the history entry (one back-button step per search, not one per pause); other changes push one.
  const change = useCallback((patch: Partial<ProductsSearch>, options?: { replace?: boolean }) => go(withFilters(search, patch), options?.replace), [go, search])

  return (
    <ProductsView
      search={search}
      facets={facets}
      list={list}
      timeZone={workspace.timezone}
      go={go}
      change={change}
      onOpen={(id) => void navigate({ to: '/products/$id', params: { id } })}
    />
  )
}
