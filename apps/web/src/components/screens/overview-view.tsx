import { Link } from '@tanstack/react-router'
import { ChevronRight, Package, Plus } from '@untitledui/icons'
import { EmptyState, ErrorState, Notice, PageHeader, Skeleton } from '@/components/app/states'
import { Button } from '@/components/base/buttons/button'
import { formatCount } from '@/lib/format'
import { publicMessage } from '@/lib/messages'
import type { ProductsSearch } from '@/lib/products-search'

export type CountState = { status: 'loading' | 'error' | 'ready'; total?: number; error?: unknown; refetch: () => unknown }

/** Overview (docs/product-design.md §4.1), limited to what exists: REAL counts from the server's list totals. Nothing is estimated. */
export function OverviewView({ all, unlisted, listed, sold, review }: { all: CountState; unlisted: CountState; listed: CountState; sold: CountState; review: CountState }) {
  const parts = [all, unlisted, listed, sold, review]
  const failed = parts.find((p) => p.status === 'error')
  const loading = parts.some((p) => p.status === 'loading')

  const rows: { label: string; hint: string; count: number | undefined; search: ProductsSearch }[] = [
    { label: 'Unlisted', hint: 'In your inventory, not published on a marketplace yet', count: unlisted.total, search: { view: 'unlisted' } },
    { label: 'Listed', hint: 'Published on at least one marketplace', count: listed.total, search: { view: 'listed' } },
    { label: 'Sold', hint: 'All time. The monthly figure arrives with sales tracking', count: sold.total, search: { view: 'sold' } },
    { label: 'Needs review', hint: 'Draft details waiting for your check', count: review.total, search: { review: 'needs_review' } },
  ]

  return (
    <div className="space-y-6">
      <PageHeader title="Overview" description="Your inventory at a glance." actions={<Button href="/products/new" size="md" iconLeading={Plus}>Add product</Button>} />

      {failed ? (
        <ErrorState
          title="Could not load your inventory"
          message={publicMessage(failed.error)}
          actions={<Button size="sm" color="secondary" onPress={() => void Promise.all(parts.map((p) => p.refetch()))}>Try again</Button>}
        />
      ) : loading ? (
        <div role="status" aria-label="Loading inventory counts" className="space-y-3">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      ) : all.total === 0 ? (
        <section aria-label="Empty inventory" className="rounded-xl border border-secondary">
          <EmptyState
            icon={Package}
            title="No products yet"
            actions={<Button href="/products/new" size="md" iconLeading={Plus}>Add your first product</Button>}
          >
            Add an item by hand to start your inventory: a title, a currency, a price and how many you have. Photos are added on the product page. Capturing items through Telegram is not connected yet.
          </EmptyState>
        </section>
      ) : (
        <section aria-labelledby="inventory-heading" className="space-y-3">
          <h2 id="inventory-heading" className="text-md font-semibold text-primary">
            Inventory <span className="ml-1 text-sm font-normal text-tertiary tabular-nums">{formatCount(all.total ?? 0)} products</span>
          </h2>
          <ul className="divide-y divide-secondary overflow-hidden rounded-xl border border-secondary">
            {rows.map((row) => (
              <li key={row.label}>
                <Link to="/products" search={row.search} className="flex items-center gap-4 px-4 py-3.5 outline-focus-ring transition duration-100 ease-linear hover:bg-primary_hover focus-visible:outline-2 focus-visible:-outline-offset-2">
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-primary">{row.label}</span>
                    <span className="block text-sm text-tertiary">{row.hint}</span>
                  </span>
                  <span className="text-lg font-semibold text-primary tabular-nums">{row.count === undefined ? '—' : formatCount(row.count)}</span>
                  <ChevronRight className="size-5 shrink-0 text-fg-quaternary" aria-hidden="true" />
                  <span className="sr-only">View these products</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Notice title="Not available yet">Revenue, sales charts, marketplace sync status, backups and alerts will appear here once those features are built. Nothing on this page is estimated.</Notice>
    </div>
  )
}
