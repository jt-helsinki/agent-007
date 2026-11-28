import { Plus, SearchLg } from '@untitledui/icons'
import { EmptyState, ErrorState, Notice, PageHeader, TableSkeleton } from '@/components/app/states'
import { ProductsTable } from '@/components/app/products-table'
import { ProductsToolbar } from '@/components/app/products-toolbar'
import { Button } from '@/components/base/buttons/button'
import { Tabs } from '@/components/application/tabs/tabs'
import type { Breakpoint } from '@/hooks/use-breakpoint'
import { formatCount } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import {
  clearFilters, DEFAULT_DIRECTION, DEFAULT_SORT, hasActiveFilters, PAGE_SIZE, withPage, withSort, withSortValue, type ProductsSearch,
} from '@/lib/products-search'
import type { ProductListItemDto } from '@/server/product-dto'

const VIEW_TABS = [
  { id: 'all', label: 'All' },
  { id: 'unlisted', label: 'Unlisted' },
  { id: 'listed', label: 'Listed' },
  { id: 'sold', label: 'Sold' },
] as const

export type ListState = { status: 'loading' | 'error' | 'ready'; rows: ProductListItemDto[]; total?: number; pageCount?: number; stale: boolean; error?: unknown; refetch: () => unknown }

/** The Products screen body (docs/product-design.md §4.2). Its state is the URL search; `go` and `change` write it back. */
export function ProductsView({ search, facets, list, timeZone, go, change, onOpen, breakpoint }: {
  search: ProductsSearch
  facets: { categories: string[]; conditions: string[]; failed: boolean }
  list: ListState
  timeZone?: string | null
  go: (next: ProductsSearch, replace?: boolean) => void
  change: (patch: Partial<ProductsSearch>, options?: { replace?: boolean }) => void
  onOpen: (id: string) => void
  breakpoint?: Breakpoint
}) {
  const page = search.page ?? 1
  const filtered = hasActiveFilters(search)
  const from = list.total ? (page - 1) * PAGE_SIZE + 1 : 0
  const to = list.total ? Math.min(page * PAGE_SIZE, list.total) : 0

  return (
    <div className="space-y-5">
      <PageHeader title="Products" description="Everything in your inventory. Open a product to edit its details and photos." actions={<Button href="/products/new" size="md" iconLeading={Plus}>Add product</Button>} />

      <Tabs selectedKey={search.view ?? 'all'} onSelectionChange={(key) => change({ view: key as ProductsSearch['view'] })} keyboardActivation="automatic">
        <Tabs.List type="underline" size="md" aria-label="Product view" items={[...VIEW_TABS]} className="mb-5">
          {(tab) => <Tabs.Item id={tab.id}>{tab.label}</Tabs.Item>}
        </Tabs.List>
        <ProductsToolbar search={search} categories={facets.categories} conditions={facets.conditions} facetsFailed={facets.failed} onChange={change} onSort={(value) => go(withSortValue(search, value))} breakpoint={breakpoint} onClear={() => go(clearFilters(search))} />

        <Tabs.Panel id={search.view ?? 'all'} className="mt-5 space-y-3">
          {list.stale && (
            <Notice tone="warning" role="status" title="Showing older results">
              The latest refresh failed ({publicMessage(list.error)}).{' '}
              <Button size="sm" color="link-color" onPress={() => void list.refetch()}>Retry</Button>
            </Notice>
          )}

          <section aria-label="Product results" aria-busy={list.status === 'loading'} className="overflow-hidden rounded-xl border border-secondary">
            {list.status === 'loading' ? (
              <TableSkeleton />
            ) : list.status === 'error' ? (
              <div className="p-4">
                <ErrorState title="Could not load products" message={publicMessage(list.error)} actions={<Button size="sm" color="secondary" onPress={() => void list.refetch()}>Try again</Button>} />
              </div>
            ) : list.total === 0 ? (
              filtered ? (
                <EmptyState icon={SearchLg} title="No products match these filters" actions={<Button size="md" color="secondary" onPress={() => go(clearFilters(search))}>Clear all filters</Button>}>
                  Nothing in your inventory fits the current view, search and filters. Loosen them to see more.
                </EmptyState>
              ) : (
                <EmptyState title="No products yet" actions={<Button href="/products/new" size="md" iconLeading={Plus}>Add your first product</Button>}>
                  Add an item by hand to start your inventory. Photos are added on the product page.
                </EmptyState>
              )
            ) : list.rows.length === 0 ? (
              <EmptyState title="No products on this page" actions={<Button size="md" color="secondary" onPress={() => go(withPage(search, 1))}>Go to the first page</Button>}>
                There are {formatCount(list.total ?? 0)} products, but page {page} is past the end.
              </EmptyState>
            ) : (
              <ProductsTable
                rows={list.rows}
                sort={search.sort ?? DEFAULT_SORT}
                direction={search.dir ?? DEFAULT_DIRECTION}
                onSort={(key) => go(withSort(search, key))}
                onOpen={onOpen}
                timeZone={timeZone}
                breakpoint={breakpoint}
              />
            )}
          </section>

          {list.status === 'ready' && (list.total ?? 0) > 0 && (
            <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
              <p role="status" className="text-sm text-tertiary tabular-nums">
                Rows {formatCount(from)}–{formatCount(to)} of {formatCount(list.total ?? 0)}
                {(list.pageCount ?? 1) > 1 ? `, page ${formatCount(page)} of ${formatCount(list.pageCount ?? 1)}` : ''}
              </p>
              {(list.pageCount ?? 1) > 1 && (
                <div className="flex gap-3" role="group" aria-label="Pagination">
                  <Button size="sm" color="secondary" isDisabled={page <= 1} onPress={() => go(withPage(search, page - 1))}>Previous</Button>
                  <Button size="sm" color="secondary" isDisabled={page >= (list.pageCount ?? 1)} onPress={() => go(withPage(search, page + 1))}>Next</Button>
                </div>
              )}
            </div>
          )}
        </Tabs.Panel>
      </Tabs>
    </div>
  )
}
