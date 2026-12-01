import { createFileRoute, getRouteApi } from '@tanstack/react-router'
import { ChevronLeft } from '@untitledui/icons'
import { useCallback, useEffect, useMemo } from 'react'
import { z } from 'zod'
import { HistoryPanel } from '@/components/app/history-panel'
import { ImageGallery, type GalleryActions } from '@/components/app/image-gallery'
import { ProductEditor } from '@/components/app/product-editor'
import { ProductListingsPanel } from '@/components/app/product-listings-panel'
import { SuggestionPanel } from '@/components/app/suggestion-panel'
import { EmptyState, ErrorState, Skeleton } from '@/components/app/states'
import { Button } from '@/components/base/buttons/button'
import { ProductDetailView } from '@/components/screens/product-detail-view'
import { ListingsProvider } from '@/hooks/use-listings'
import { browserListingsApi } from '@/lib/listings-api.browser'
import { useProductAudit, useProductDetail, useProductImages, useProductSuggestion } from '@/hooks/use-products'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { useUploadQueue } from '@/hooks/use-upload-queue'
import { movedOrder, positionsFor, type Direction } from '@/lib/gallery'
import { recallProductsSearch } from '@/lib/list-memory'
import { publicMessage } from '@/lib/messages'
import { productDetailKey } from '@/collections'
import { isSelectable } from '@/lib/suggestions'
import { updateProduct } from '../../../server/products'
import { applySuggestionFields, dismissSuggestion, getProductSuggestion, requestSuggestionRegeneration, withdrawSuggestionRegeneration } from '../../../server/suggestions'

const tabSchema = z.object({
  tab: z.enum(['overview', 'ai', 'listings', 'history']).optional().catch(undefined),
  hpage: z.coerce.number().int().min(1).max(100_000).optional().catch(undefined),
})

export const Route = createFileRoute('/_authed/products/$id')({
  validateSearch: (raw: Record<string, unknown>) => tabSchema.parse(raw),
  component: ProductPage,
})

const authed = getRouteApi('/_authed')

function ProductPage() {
  const { id } = Route.useParams()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { session } = authed.useRouteContext()
  const { workspace } = authed.useLoaderData()
  const detail = useProductDetail(session, id)
  const gallery = useProductImages(session, id)
  const tab = search.tab ?? 'overview'
  const listingsContext = useMemo(() => ({ api: browserListingsApi, queryClient: session.queryClient, timeZone: workspace.timezone }), [session.queryClient, workspace.timezone])
  const suggestion = useProductSuggestion(session.queryClient, id, detail.product?.version, (productId) => getProductSuggestion({ data: { productId } }))

  // Photo uploads live HERE, above the tab panels: switching to History must not drop a running upload.
  const refreshProduct = useCallback(() => session.queryClient.invalidateQueries({ queryKey: productDetailKey(id) }), [session, id])
  const afterUpload = useCallback(async () => {
    await gallery.collection.utils.refetch()
    await refreshProduct()
  }, [gallery.collection, refreshProduct])
  const uploads = useUploadQueue({ productId: id, currentCount: gallery.images.length, onStored: afterUpload })
  const { dialog: uploadGuard } = useUnsavedGuard(uploads.busy, {
    title: 'A photo or video is still uploading',
    body: <p>Leaving this page now stops the upload in progress. Photos and videos already added are kept.</p>,
    confirmLabel: 'Leave and stop uploading',
  })

  const pageTitle = detail.product ? `${detail.product.title ?? detail.product.originalTitle} (${detail.product.sku}) · Marketplace Manager` : 'Product · Marketplace Manager'
  useEffect(() => {
    document.title = pageTitle
  }, [pageTitle])

  const backSearch = recallProductsSearch()
  const back = (
    <nav aria-label="Breadcrumb">
      <Button href={`/products${new URLSearchParams(Object.entries(backSearch).map(([k, v]) => [k, String(v)])).toString().replace(/^(?=.)/, '?')}`} size="sm" color="link-gray" iconLeading={ChevronLeft}>
        Products
      </Button>
    </nav>
  )

  if (detail.status === 'loading') {
    return (
      <div className="space-y-6" role="status" aria-label="Loading product">
        <Skeleton className="h-6 w-24" />
        <Skeleton className="h-8 w-2/3" />
        <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"><Skeleton className="aspect-square w-full" /><Skeleton className="h-96 w-full" /></div>
      </div>
    )
  }
  if (detail.notFound) {
    return (
      <div className="space-y-6">
        {back}
        <EmptyState title="Product not found" actions={<Button href="/products" size="md">Back to products</Button>}>It may have been removed, or the link is wrong.</EmptyState>
      </div>
    )
  }
  if (detail.status === 'error' || !detail.product) {
    return (
      <div className="space-y-6">
        {back}
        <ErrorState title="Could not load this product" message={publicMessage(detail.error)} actions={<Button size="sm" color="secondary" onPress={() => void detail.refetch()}>Try again</Button>} />
      </div>
    )
  }

  const product = detail.product
  const displayTitle = product.title ?? product.originalTitle
  return (
    <ProductDetailView
      product={product}
      timeZone={workspace.timezone}
      back={back}
      tab={tab}
      onTab={(next) => void navigate({ search: { tab: next === 'overview' ? undefined : next } })}
      banner={detail.stale ? <ErrorState title="Showing older values" message={`The latest refresh failed. ${publicMessage(detail.error)}`} actions={<Button size="sm" color="secondary" onPress={() => void detail.refetch()}>Retry</Button>} /> : null}
      guard={uploadGuard}
      photos={<Photos productId={id} title={displayTitle} gallery={gallery} uploads={uploads} />}
      editor={
        <ProductEditor
          product={product}
          save={async (input) => {
            const result = await updateProduct({ data: input })
            // Seed the cache with the saved product BEFORE the editor leaves its busy state, so no render shows the old values.
            if (result.ok) session.queryClient.setQueryData(productDetailKey(id), [result.product])
            return result
          }}
          onSaved={() => void session.queryClient.invalidateQueries({ queryKey: ['products'] })}
        />
      }
      aiBadge={suggestion.data?.suggestion?.fields.filter(isSelectable).length ?? 0}
      ai={
        <SuggestionPanel
          status={suggestion.status}
          data={suggestion.data}
          error={suggestion.error ? publicMessage(suggestion.error) : undefined}
          updating={suggestion.isPlaceholderData}
          sku={product.sku}
          timeZone={workspace.timezone}
          onRetry={() => void suggestion.refetch()}
          onOpenOverview={() => void navigate({ search: {} })}
          apply={async (request) => {
            const result = await applySuggestionFields({ data: { productId: id, ...request } })
            // Same as the editor's save: seed the cache with the product the server returned so no render shows the old values.
            session.queryClient.setQueryData(productDetailKey(id), [result.ok ? result.product : result.latest])
            void session.queryClient.invalidateQueries({ queryKey: ['products'] })
            return result
          }}
          dismiss={async (generationId) => { await dismissSuggestion({ data: { productId: id, generationId } }) }}
          regenerate={() => requestSuggestionRegeneration({ data: { productId: id } })}
          withdraw={async () => { await withdrawSuggestionRegeneration({ data: { productId: id } }) }}
          onChanged={() => void session.queryClient.invalidateQueries({ queryKey: ['products', 'suggestion', id] })}
        />
      }
      listings={tab === 'listings' ? <ListingsProvider value={listingsContext}><ProductListingsPanel product={product} /></ListingsProvider> : null}
      history={<History productId={id} page={search.hpage ?? 1} onPage={(p) => void navigate({ search: { tab: 'history', hpage: p > 1 ? p : undefined } })} timeZone={workspace.timezone} />}
    />
  )
}

function History({ productId, page, onPage, timeZone }: { productId: string; page: number; onPage: (page: number) => void; timeZone: string | null }) {
  const { session } = authed.useRouteContext()
  const audit = useProductAudit(session, productId, page)
  return <HistoryPanel status={audit.status} data={audit.data} error={audit.error ? publicMessage(audit.error) : undefined} page={page} onPage={onPage} onRetry={() => void audit.refetch()} timeZone={timeZone} />
}

function Photos({ productId, title, gallery, uploads }: { productId: string; title: string; gallery: ReturnType<typeof useProductImages>; uploads: ReturnType<typeof useUploadQueue> }) {
  void productId
  // Each action goes through the images collection: the change shows at once, the server function confirms, a refusal rolls it back and throws.
  const actions: GalleryActions = {
    setPrimary: async (imageId) => {
      const tx = gallery.collection.update(imageId, (draft) => { draft.isPrimary = true })
      await persisted(tx)
    },
    move: async (imageId: string, direction: Direction) => {
      const order = movedOrder(gallery.images, imageId, direction)
      if (!order) return
      const positions = positionsFor(order)
      const tx = gallery.collection.update(order, (drafts) => { drafts.forEach((draft) => { draft.position = positions.get(draft.id) ?? draft.position }) })
      await persisted(tx)
    },
    remove: async (imageId) => {
      await persisted(gallery.collection.delete(imageId))
    },
  }

  return (
    <ImageGallery
      images={gallery.images}
      status={gallery.status}
      error={gallery.error ? publicMessage(gallery.error) : undefined}
      title={title}
      actions={actions}
      uploads={uploads}
      onRetryLoad={() => void gallery.refetch()}
    />
  )
}

/** Waits for the server to confirm a collection write; a refusal has already rolled the optimistic change back and surfaces as a public message. */
async function persisted(tx: { when: (state: 'settled') => Promise<unknown> }): Promise<void> {
  try {
    await tx.when('settled')
  } catch (error) {
    throw new Error(`${publicMessage(error)} The change was undone.`)
  }
}
