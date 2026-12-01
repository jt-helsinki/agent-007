import { Plus, SearchLg, ShoppingBag01 } from '@untitledui/icons'
import { useCallback, useRef, useState } from 'react'
import { Tabs } from '@/components/application/tabs/tabs'
import { Badge } from '@/components/base/badges/badges'
import { Button } from '@/components/base/buttons/button'
import { ConflictDrawer } from '@/components/app/conflict-drawer'
import { ConflictsPanel } from '@/components/app/conflicts-panel'
import { ManualSaleDialog } from '@/components/app/manual-sale-dialog'
import { Pager } from '@/components/app/pager'
import { SaleDetailDrawer } from '@/components/app/sale-detail-drawer'
import { SalesCards, SalesTable } from '@/components/app/sales-table'
import { SalesToolbar } from '@/components/app/sales-toolbar'
import { EmptyState, ErrorState, Notice, PageHeader, TableSkeleton } from '@/components/app/states'
import { atLeast, useBreakpoint, type Breakpoint } from '@/hooks/use-breakpoint'
import { useConflictsList, useOpenConflictCount, useSalesAccounts, useSalesContext, useSalesList } from '@/hooks/use-sales'
import { formatCount } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import { clearSalesFilters, compactSalesSearch, hasSalesFilters, restoreFocus, searchToConflictsInput, searchToSalesInput, withConflictsPage, withSalesPage, type SalesSearch } from '@/lib/sales'

const TABS = [{ id: 'orders', label: 'Orders' }, { id: 'conflicts', label: 'Conflicts' }] as const

/** Clicking the sorted column flips its direction; another column starts newest first (date) or A to Z. */
function nextSort(search: SalesSearch, key: NonNullable<SalesSearch['sort']>): Partial<SalesSearch> {
  const current = search.sort ?? 'ordered'
  const dir = search.dir ?? 'desc'
  return { sort: key, dir: current === key ? (dir === 'desc' ? 'asc' : 'desc') : key === 'ordered' ? 'desc' : 'asc' }
}

type Drawer = { kind: 'sale'; id: string; label: string } | { kind: 'conflict'; id: string; label: string } | null

/**
 * The Sales screen (docs/product-design.md 4.6): Orders (one row per order line, filters in the URL, exact money, unknown figures stay Unknown) and Conflicts
 * (orders that could not be fully allocated). Opening a sale or a conflict shows a drawer; a manual sale has its own dialog. Nothing is written until the owner confirms.
 */
export function SalesScreen({ search, go, change, breakpoint }: {
  search: SalesSearch
  go: (next: SalesSearch, replace?: boolean) => void
  change: (patch: Partial<SalesSearch>, options?: { replace?: boolean }) => void
  breakpoint?: Breakpoint
}) {
  const { timeZone } = useSalesContext()
  const measured = useBreakpoint()
  const width = breakpoint ?? measured
  const narrow = !atLeast(width, 'sm')
  const tab = search.tab ?? 'orders'
  const page = search.page ?? 1
  const filtered = hasSalesFilters(search)
  const [drawer, setDrawer] = useState<Drawer>(null)
  const [manualOpen, setManualOpen] = useState(false)
  const returnTo = useRef<string | null>(null)

  const accounts = useSalesAccounts()
  const list = useSalesList(searchToSalesInput(search))
  const conflicts = useConflictsList(searchToConflictsInput(search), tab === 'conflicts')
  const openCount = useOpenConflictCount()

  const mainTitle = () => document.querySelector<HTMLElement>('main [data-page-title]')
  /** Where focus goes when a drawer closes: the control that opened it if it is still there, otherwise the page title (always there). */
  const closeDrawer = useCallback(() => {
    const selector = returnTo.current
    setDrawer(null)
    restoreFocus(selector, mainTitle)
  }, [])
  const openSale = (id: string, label: string, selector: string | null = `[data-sale-open="${id}"]`) => { returnTo.current = selector; setDrawer({ kind: 'sale', id, label }) }
  const openConflict = (id: string, label: string) => { returnTo.current = `[data-conflict-open="${id}"]`; setDrawer({ kind: 'conflict', id, label }) }

  const orders = () => {
    if (list.status === 'loading') return <TableSkeleton label="Loading sales" rows={6} />
    if (list.status === 'error' || !list.data) {
      return <div className="p-4"><ErrorState title="Could not load the sales" message={publicMessage(list.error)} actions={<Button size="sm" color="secondary" onPress={() => void list.refetch()}>Try again</Button>} /></div>
    }
    const data = list.data
    if (data.total === 0) {
      return filtered ? (
        <EmptyState icon={SearchLg} title="No sales match these filters" actions={<Button size="md" color="secondary" onPress={() => go(clearSalesFilters(search))}>Clear all filters</Button>}>Nothing fits the current search and filters. Loosen them to see more.</EmptyState>
      ) : (
        <EmptyState icon={ShoppingBag01} title="No sales yet" actions={<><Button size="md" iconLeading={Plus} onPress={() => setManualOpen(true)}>Record a manual sale</Button><Button size="md" color="secondary" href="/settings">Marketplace accounts</Button></>}>
          Orders appear here after a marketplace account is connected and its orders are read. You can also record a sale you made yourself, for example in person.
        </EmptyState>
      )
    }
    if (data.items.length === 0) return <EmptyState title="No sales on this page" actions={<Button size="md" color="secondary" onPress={() => go(withSalesPage(search, 1))}>Go to the first page</Button>}>There are {formatCount(data.total)} sales, but page {page} is past the end.</EmptyState>
    const open = (sale: { orderLineId: string; orderReference: string; manual: boolean }) => openSale(sale.orderLineId, sale.manual ? 'Manual sale' : sale.orderReference)
    return narrow
      ? <div className="p-3"><SalesCards rows={data.items} onOpen={open} timeZone={timeZone} /></div>
      : <SalesTable rows={data.items} sort={search.sort ?? 'ordered'} direction={search.dir ?? 'desc'} onSort={(key) => change(nextSort(search, key))} onOpen={open} timeZone={timeZone} breakpoint={breakpoint} />
  }

  const count = openCount.data ?? 0
  return (
    <div className="space-y-5">
      <PageHeader
        title="Sales"
        description="Orders from your marketplaces and sales you record yourself, with their money, stock effect and any conflict."
        actions={<Button size="md" iconLeading={Plus} data-manual-sale-open onPress={() => setManualOpen(true)}>Record a manual sale</Button>}
      />
      {accounts.status === 'error' && !accounts.data && (
        <Notice tone="warning" role="status" title="The account list could not be loaded">Account choices are missing ({publicMessage(accounts.error)}). <Button size="sm" color="link-color" className="min-h-6" onPress={() => void accounts.refetch()}>Retry</Button></Notice>
      )}

      <Tabs selectedKey={tab} onSelectionChange={(key) => go({ ...search, tab: key as SalesSearch['tab'] }, true)} keyboardActivation="automatic">
        <Tabs.List type="underline" size="md" aria-label="Sales sections" items={[...TABS]} dependencies={[count]} className="mb-5">
          {(t) => (
            <Tabs.Item id={t.id}>
              {t.label}
              {/* Not the library's `badge` prop: that one is hidden below md, and the count matters most on a phone. */}
              {t.id === 'conflicts' && count > 0 && <Badge type="pill-color" size="sm" color="error" className="ml-1.5">{formatCount(count)}<span className="sr-only"> open</span></Badge>}
            </Tabs.Item>
          )}
        </Tabs.List>

        <Tabs.Panel id="orders" className="space-y-4">
          <SalesToolbar search={search} accounts={accounts.data ?? []} onChange={change} onClear={() => go(clearSalesFilters(search))} breakpoint={breakpoint} />
          {list.stale && <Notice tone="warning" role="status" title="Showing older results">The latest refresh failed ({publicMessage(list.error)}). <Button size="sm" color="link-color" className="min-h-6" onPress={() => void list.refetch()}>Retry</Button></Notice>}
          {list.data && list.data.total > 0 && <p className="text-xs text-tertiary">Each amount is in the currency of its sale and is never added across currencies. Unknown means the amount was not reported; it is not zero.</p>}
          <section aria-label="Sales results" aria-busy={list.status === 'loading' || list.fetching} className={narrow ? '' : 'overflow-hidden rounded-xl border border-secondary'}>{orders()}</section>
          {list.data && <Pager page={page} pageSize={list.data.pageSize} total={list.data.total} pageCount={Math.max(1, Math.ceil(list.data.total / list.data.pageSize))} onPage={(p) => go(withSalesPage(search, p))} noun="Sales" />}
        </Tabs.Panel>

        <Tabs.Panel id="conflicts">
          <ConflictsPanel list={conflicts} view={search.cview ?? 'open'} onView={(cview) => go(compactSalesSearch({ ...search, cview, cpage: undefined }), true)} page={search.cpage ?? 1} onPage={(p) => go(withConflictsPage(search, p))} onOpen={openConflict} timeZone={timeZone} />
        </Tabs.Panel>
      </Tabs>

      {drawer?.kind === 'sale' && (
        <SaleDetailDrawer orderLineId={drawer.id} label={drawer.label} onClose={closeDrawer} onOpenConflict={(id) => { returnTo.current = null; setDrawer({ kind: 'conflict', id, label: 'order' }) }} />
      )}
      {drawer?.kind === 'conflict' && (
        <ConflictDrawer conflictId={drawer.id} label={drawer.label} onClose={closeDrawer} onOpenSale={(id, label) => openSale(id, label, null)} />
      )}
      {manualOpen && (
        <ManualSaleDialog
          onClose={() => { setManualOpen(false); restoreFocus('[data-manual-sale-open]', mainTitle) }}
          onOpenConflict={(id) => { returnTo.current = null; setDrawer({ kind: 'conflict', id, label: 'order' }) }}
          onOpenSale={(id, label) => openSale(id, label, null)}
        />
      )}
    </div>
  )
}
