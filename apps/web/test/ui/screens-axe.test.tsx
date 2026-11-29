// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { HistoryPanel } from '../../src/components/app/history-panel'
import { ImageGallery } from '../../src/components/app/image-gallery'
import { ProductEditor } from '../../src/components/app/product-editor'
import { SuggestionPanel } from '../../src/components/app/suggestion-panel'
import { NewProductView } from '../../src/components/screens/new-product-view'
import { OverviewView } from '../../src/components/screens/overview-view'
import { ProductDetailView } from '../../src/components/screens/product-detail-view'
import { ProductsView } from '../../src/components/screens/products-view'
import { axeViolations, renderInRouter } from './dom'
import { audit, image, listItem, product, readyPanel, video } from './fixtures'

const ready = (total: number) => ({ status: 'ready' as const, total, refetch: () => {} })
const noop = () => {}
const uploads = { items: [], add: noop, retry: noop, dismiss: noop, clearDone: noop }

const screens: Record<string, () => React.ReactNode> = {
  'Overview (filled)': () => <OverviewView all={ready(30)} unlisted={ready(24)} listed={ready(4)} sold={ready(2)} review={ready(3)} />,
  'Overview (empty)': () => <OverviewView all={ready(0)} unlisted={ready(0)} listed={ready(0)} sold={ready(0)} review={ready(0)} />,
  'Products (filled)': () => (
    <ProductsView search={{}} facets={{ categories: ['Homeware'], conditions: ['Used'], failed: false }} breakpoint="lg" timeZone="UTC" go={noop} change={noop} onOpen={noop}
      list={{ status: 'ready', rows: [listItem(1), listItem(2, { reserved: 1, onHand: 2, available: 1, status: 'LISTED' }), listItem(3, { status: 'SOLD', defaultPrice: null })], total: 3, pageCount: 1, stale: false, refetch: noop }} />
  ),
  'Products (empty, filtered)': () => (
    <ProductsView search={{ q: 'zzz', view: 'sold' }} facets={{ categories: [], conditions: [], failed: false }} breakpoint="lg" go={noop} change={noop} onOpen={noop}
      list={{ status: 'ready', rows: [], total: 0, pageCount: 1, stale: false, refetch: noop }} />
  ),
  'Products (error)': () => (
    <ProductsView search={{}} facets={{ categories: [], conditions: [], failed: true }} breakpoint="base" go={noop} change={noop} onOpen={noop}
      list={{ status: 'error', rows: [], stale: false, error: new Error('internal_error'), refetch: noop }} />
  ),
  'Add product': () => <NewProductView defaultCurrency={null} create={vi.fn()} afterCreate={vi.fn()} open={vi.fn()} />,
  'Product detail (overview + images)': () => {
    const p = product()
    return (
      <ProductDetailView
        product={p} timeZone="UTC" back={<a href="/products">Products</a>} tab="overview" onTab={noop}
        photos={<ImageGallery images={[image('a', 0), image('b', 1), image('c', 2, { state: 'derivatives_failed', urls: { original: '/api/images/c/original' } })]} status="ready" title="Brass holder" actions={{ setPrimary: async () => {}, move: async () => {}, remove: async () => {} }} uploads={uploads} onRetryLoad={noop} />}
        editor={<ProductEditor product={p} save={vi.fn()} />}
        ai={null}
        history={null}
      />
    )
  },
  'Product detail (video selected + video tile + upload with a video error)': () => {
    const p = product()
    const videoUploads = { ...uploads, items: [{ key: 'u1', file: new File([new Uint8Array(3)], 'clip.mov', { type: 'video/quicktime' }), name: 'clip.mov', state: 'error' as const, progress: 0, message: 'The video is larger than the upload limit.', retryable: false }] }
    return (
      <ProductDetailView
        product={p} timeZone="UTC" back={<a href="/products">Products</a>} tab="overview" onTab={noop}
        photos={<ImageGallery images={[video('v', 0), image('b', 1, { isPrimary: true })]} status="ready" title="Brass holder" actions={{ setPrimary: async () => {}, move: async () => {}, remove: async () => {} }} uploads={videoUploads} onRetryLoad={noop} />}
        editor={null}
        ai={null}
        history={null}
      />
    )
  },
  'Product detail (AI suggestions)': () => (
    <ProductDetailView
      product={product()} timeZone="UTC" back={<a href="/products">Products</a>} tab="ai" onTab={noop} photos={null} editor={null} history={null}
      ai={<SuggestionPanel status="ready" data={readyPanel()} sku="P-1" timeZone="UTC" onRetry={noop} onOpenOverview={noop} apply={vi.fn()} dismiss={vi.fn()} regenerate={vi.fn()} withdraw={vi.fn()} onChanged={noop} />}
    />
  ),
  'Product detail (History)': () => (
    <ProductDetailView
      product={product()} timeZone="UTC" back={<a href="/products">Products</a>} tab="history" onTab={noop} photos={null} editor={null} ai={null}
      history={<HistoryPanel status="ready" data={audit()} page={1} onPage={noop} onRetry={noop} timeZone="UTC" />}
    />
  ),
}

describe.each([false, true])('axe (dark class: %s)', (dark) => {
  for (const [name, make] of Object.entries(screens)) {
    it(`${name} has no axe violations`, async () => {
      const { container } = await renderInRouter(<main>{make()}</main>)
      await new Promise((r) => setTimeout(r, 50))
      expect(await axeViolations(container, dark)).toEqual([])
    })
  }
})
