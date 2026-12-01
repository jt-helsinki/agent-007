import { Package, SearchLg } from '@untitledui/icons'
import { useEffect, useRef } from 'react'
import { Button } from '@/components/base/buttons/button'
import { Tabs } from '@/components/application/tabs/tabs'
import { EmptyState, ErrorState, Notice, PageHeader, Skeleton } from '@/components/app/states'
import { ListingCards, ListingMatrixTable, FlatListingsTable } from '@/components/app/listing-matrix'
import { useListingActions } from '@/components/app/listing-actions'
import { ListingsToolbar } from '@/components/app/listings-toolbar'
import { Pager } from '@/components/app/pager'
import { useAccountsQuery, useFlatQuery, useListingsContext, useMatrixQuery } from '@/hooks/use-listings'
import { atLeast, useBreakpoint, type Breakpoint } from '@/hooks/use-breakpoint'
import { formatCount } from '@/lib/format'
import { SELECT_MAX, clearListingFilters, hasListingFilters, searchScopeKey, searchToFlatInput, searchToMatrixInput, withListingsPage, type ListingsSearch } from '@/lib/listings'
import { publicMessage } from '@/lib/messages'

const VIEWS = [{ id: 'matrix', label: 'Matrix' }, { id: 'flat', label: 'Flat list' }] as const

function ResultsSkeleton() {
  return (
    <div role="status" aria-label="Loading marketplace listings" className="divide-y divide-secondary">
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="flex items-start gap-4 px-4 py-4">
          <Skeleton className="h-10 w-48 shrink-0" />
          <Skeleton className="hidden h-24 flex-1 sm:block" />
          <Skeleton className="hidden h-24 flex-1 md:block" />
          <Skeleton className="h-24 flex-1 sm:hidden" />
        </div>
      ))}
    </div>
  )
}

/**
 * The Marketplace listings screen (docs/product-design.md section 4.4): the matrix of products against the enabled accounts (columns come
 * from the server), the flat list, filters in the URL, the explicit selection with bulk commands, and the channel panel.
 */
export function ListingsScreen({ search, go, change, breakpoint }: {
  search: ListingsSearch
  go: (next: ListingsSearch, replace?: boolean) => void
  change: (patch: Partial<ListingsSearch>, options?: { replace?: boolean }) => void
  breakpoint?: Breakpoint
}) {
  const { timeZone } = useListingsContext()
  const measured = useBreakpoint()
  const width = breakpoint ?? measured
  const narrow = !atLeast(width, 'sm')
  const view = search.view ?? 'matrix'
  const page = search.page ?? 1
  const filtered = hasListingFilters(search)

  const accounts = useAccountsQuery()
  const matrix = useMatrixQuery(searchToMatrixInput(search), view === 'matrix')
  const flat = useFlatQuery({ ...searchToFlatInput(search), includeDisabledAccounts: true }, view === 'flat')
  const columns = accounts.data?.columns ?? []
  const names = new Map<string, string>([...columns.map((c) => [c.id, c.displayName] as const), ...(matrix.data?.columns ?? []).map((c) => [c.id, c.displayName] as const), ...(flat.data?.items ?? []).map((i) => [i.account.id, i.account.displayName] as const)])
  const { actions, overlays, bar, message, clear } = useListingActions((id) => names.get(id) ?? 'an account')

  // The selection belongs to what is on screen: a new filter, page or view starts with nothing selected (hidden selected rows would be sent by a bulk command).
  const scope = searchScopeKey(search)
  const lastScope = useRef(scope)
  useEffect(() => {
    if (lastScope.current === scope) return
    lastScope.current = scope
    clear()
  }, [scope, clear])

  const list = view === 'matrix' ? matrix : flat
  const hidden = accounts.data?.hiddenLiveListings ?? matrix.data?.hiddenLiveListings ?? 0
  const noAccounts = accounts.status === 'ready' && columns.length === 0 && hidden === 0

  const results = () => {
    if (list.status === 'loading') return <ResultsSkeleton />
    if (list.status === 'error' || !list.data) {
      return <div className="p-4"><ErrorState title="Could not load the listings" message={publicMessage(list.error)} actions={<Button size="sm" color="secondary" onPress={() => void list.refetch()}>Try again</Button>} /></div>
    }
    const data = list.data
    const total = data.total
    const count = 'rows' in data ? data.rows.length : data.items.length
    if (noAccounts && !filtered) {
      return (
        <EmptyState icon={Package} title="No marketplace account is enabled yet">
          Listings need an account on a marketplace. Accounts are set up in a later step, so there is nothing to list on yet.
        </EmptyState>
      )
    }
    if (total === 0) {
      return filtered ? (
        <EmptyState icon={SearchLg} title="No listings match these filters" actions={<Button size="md" color="secondary" onPress={() => go(clearListingFilters(search))}>Clear all filters</Button>}>
          Nothing fits the current search and filters. Loosen them to see more.
        </EmptyState>
      ) : (
        <EmptyState title="No products yet" actions={<Button href="/products/new" size="md">Add your first product</Button>}>Add a product first: each product then has a row here for every enabled account.</EmptyState>
      )
    }
    if (count === 0) {
      return <EmptyState title="No listings on this page" actions={<Button size="md" color="secondary" onPress={() => go(withListingsPage(search, 1))}>Go to the first page</Button>}>There are {formatCount(total)} results, but page {page} is past the end.</EmptyState>
    }
    if ('rows' in data) {
      return data.columns.length === 0
        ? <EmptyState title="No account matches these filters" actions={<Button size="md" color="secondary" onPress={() => go(clearListingFilters(search))}>Clear all filters</Button>}>The account or provider you chose is not enabled.</EmptyState>
        : narrow ? <div className="p-3"><ListingCards columns={data.columns} rows={data.rows} actions={actions} timeZone={timeZone} /></div>
        : <ListingMatrixTable columns={data.columns} rows={data.rows} actions={actions} timeZone={timeZone} />
    }
    return narrow ? <div className="p-3"><FlatListingsTable items={data.items} actions={actions} narrow timeZone={timeZone} /></div> : <FlatListingsTable items={data.items} actions={actions} narrow={false} timeZone={timeZone} />
  }

  const inner = view === 'matrix' && !narrow
  return (
    <div className="space-y-5">
      <PageHeader title="Marketplace listings" description="Each product against each enabled marketplace account. Select listings to publish, update or delist them, and open a listing to change what is sent to that marketplace." />

      {accounts.status === 'error' && !accounts.data && (
        <Notice tone="warning" role="status" title="The account list could not be loaded">Filter choices are missing ({publicMessage(accounts.error)}). <Button size="sm" color="link-color" onPress={() => void accounts.refetch()}>Retry</Button></Notice>
      )}
      {view === 'matrix' && accounts.data?.flatSuggested && (
        <Notice title="Many accounts are enabled">The matrix gets wide with this many accounts. The flat list shows one row per listing. <Button size="sm" color="link-color" onPress={() => change({ view: 'flat' })}>Switch to the flat list</Button></Notice>
      )}
      {hidden > 0 && (
        <Notice tone="warning" role="status" title={`${formatCount(hidden)} ${hidden === 1 ? 'listing is' : 'listings are'} on accounts that are turned off`}>
          They have no column in the matrix but may still be live on the marketplace.{view === 'matrix' && <> <Button size="sm" color="link-color" onPress={() => change({ view: 'flat' })}>Show them in the flat list</Button></>}
        </Notice>
      )}

      <Tabs selectedKey={view} onSelectionChange={(key) => change({ view: key as ListingsSearch['view'] }, { replace: true })} keyboardActivation="automatic">
        <Tabs.List type="underline" size="md" aria-label="Listing view" items={[...VIEWS]} className="mb-5">
          {(tab) => <Tabs.Item id={tab.id}>{tab.label}</Tabs.Item>}
        </Tabs.List>
        <ListingsToolbar search={search} accounts={columns} onChange={change} onClear={() => go(clearListingFilters(search))} breakpoint={breakpoint} />

        <Tabs.Panel id={view} className="mt-5 space-y-3">
          {list.stale && (
            <Notice tone="warning" role="status" title="Showing older results">The latest refresh failed ({publicMessage(list.error)}). <Button size="sm" color="link-color" onPress={() => void list.refetch()}>Retry</Button></Notice>
          )}
          {message}
          {bar}
          {list.data && list.data.total > 0 && <p className="text-xs text-tertiary">Select up to {SELECT_MAX} listings at a time to publish, update or delist them together. Selecting changes nothing until you confirm.</p>}
          <section aria-label="Listing results" aria-busy={list.status === 'loading' || list.fetching} className={inner ? '' : 'overflow-hidden rounded-xl border border-secondary'}>
            {results()}
          </section>
          {list.data && <Pager page={page} pageSize={list.data.pageSize} total={list.data.total} pageCount={list.data.pageCount} onPage={(p) => go(withListingsPage(search, p))} noun={view === 'matrix' ? 'Products' : 'Listings'} />}
        </Tabs.Panel>
      </Tabs>
      {overlays}
    </div>
  )
}
