import type { ReactNode } from 'react'
import { PageHeader } from '@/components/app/states'
import { ProductStatusBadge, ReviewBadge } from '@/components/app/status-badge'
import { Tabs } from '@/components/application/tabs/tabs'
import { formatDateTime } from '@/lib/format'
import type { ProductDto } from '@/server/product-dto'

/** The product page frame: title, status, stock, version, the Overview / History tabs. Photos, editor and history arrive as slots. */
export function ProductDetailView({ product, timeZone, back, tab, onTab, banner, guard, photos, editor, history }: {
  product: ProductDto
  timeZone?: string | null
  back: ReactNode
  tab: 'overview' | 'history'
  onTab: (tab: 'overview' | 'history') => void
  banner?: ReactNode
  guard?: ReactNode
  photos: ReactNode
  editor: ReactNode
  history: ReactNode
}) {
  const displayTitle = product.title ?? product.originalTitle
  return (
    <div className="space-y-6">
      {guard}
      <PageHeader
        breadcrumb={back}
        title={displayTitle}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="font-medium text-secondary tabular-nums">{product.sku}</span>
            <ProductStatusBadge status={product.status} />
            <ReviewBadge status={product.reviewStatus} />
            <span className="tabular-nums">Stock {product.available}{product.reserved > 0 ? ` (${product.onHand} on hand, ${product.reserved} reserved)` : ''}</span>
            <span className="tabular-nums">Version {product.version}</span>
          </span>
        }
      />
      {banner}

      <Tabs selectedKey={tab} onSelectionChange={(key) => onTab(key === 'history' ? 'history' : 'overview')} keyboardActivation="automatic">
        <Tabs.List type="underline" size="md" aria-label="Product sections" className="mb-6">
          <Tabs.Item id="overview">Overview</Tabs.Item>
          <Tabs.Item id="history">History</Tabs.Item>
        </Tabs.List>
        <Tabs.Panel id="overview">
          <div className="grid gap-8 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            {photos}
            {editor}
          </div>
          <p className="mt-8 text-sm text-tertiary">
            Created <time dateTime={product.createdAt} className="tabular-nums">{formatDateTime(product.createdAt, undefined, timeZone)}</time>
            {' · '}Updated <time dateTime={product.updatedAt} className="tabular-nums">{formatDateTime(product.updatedAt, undefined, timeZone)}</time>
          </p>
        </Tabs.Panel>
        <Tabs.Panel id="history">{history}</Tabs.Panel>
      </Tabs>
    </div>
  )
}
