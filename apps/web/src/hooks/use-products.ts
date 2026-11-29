import { useLiveQuery } from '@tanstack/react-db'
import { keepPreviousData, useQuery, type QueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { productAuditKey, productDetailKey, productImagesKey, productListKey, type ProductApi, type ProductSession } from '@/collections'
import type { ProductAuditDto, ProductDto, ProductImageDto, ProductListDto, ProductListItemDto } from '@/server/product-dto'
import type { ListProductsInput } from '@/server/product-schemas'
import type { SuggestionPanelDto } from '@/server/suggestion-dto'
import { errorCode } from '@/lib/messages'
import { sortImages } from '@/lib/gallery'
import { useQueryState } from './use-query-state'

export type LoadState = 'loading' | 'error' | 'ready'

function loadState(state: { status: string } | undefined, hasData: boolean): LoadState {
  if (!state || (state.status === 'pending' && !hasData)) return 'loading'
  if (state.status === 'error' && !hasData) return 'error'
  return 'ready'
}

/**
 * One page of the Products table. The TanStack DB collection fetches and holds it; the ORDER and the totals are the server's (the cached
 * response), because sorting and paging are done in PostgreSQL over the whole workspace. `stale` means the last refresh failed and the rows are older.
 */
export function useProductList(session: ProductSession, params: ListProductsInput) {
  const key = useMemo(() => productListKey(params), [params])
  const collection = session.list(params)
  const live = useLiveQuery(collection)
  const state = useQueryState<ProductListDto>(session.queryClient, key)
  const cached = state?.data
  const rows: ProductListItemDto[] = useMemo(() => (cached ? cached.items.map((item) => live.state.get(item.id) ?? item) : []), [cached, live.state])
  return {
    status: loadState(state, Boolean(cached)),
    rows,
    total: cached?.total,
    pageCount: cached?.pageCount,
    page: cached?.page,
    stale: state?.status === 'error' && Boolean(cached),
    error: state?.error,
    isFetching: state?.fetchStatus === 'fetching',
    updatedAt: state?.dataUpdatedAt,
    refetch: () => session.queryClient.invalidateQueries({ queryKey: key }),
  }
}

/** The product of the detail editor (a TanStack DB collection of one row) and its load state. */
export function useProductDetail(session: ProductSession, id: string) {
  const collection = session.detail(id)
  const live = useLiveQuery(collection)
  const state = useQueryState<ProductDto[]>(session.queryClient, productDetailKey(id))
  const product = live.data?.[0] ?? state?.data?.[0]
  const code = state?.status === 'error' ? errorCode(state.error) : undefined
  return {
    status: loadState(state, Boolean(product)),
    product,
    notFound: code === 'not_found',
    error: state?.error,
    stale: state?.status === 'error' && Boolean(product),
    refetch: () => session.queryClient.invalidateQueries({ queryKey: productDetailKey(id) }),
    collection,
  }
}

export function useProductImages(session: ProductSession, productId: string) {
  const collection = session.images(productId)
  const live = useLiveQuery(collection)
  const state = useQueryState<ProductImageDto[]>(session.queryClient, productImagesKey(productId))
  const images = useMemo(() => sortImages(live.data ?? state?.data ?? []), [live.data, state?.data])
  return {
    status: loadState(state, Boolean(state?.data) || images.length > 0),
    images,
    error: state?.error,
    collection,
    refetch: () => collection.utils.refetch(),
  }
}

export function useProductAudit(session: ProductSession, productId: string, page: number, pageSize = 25) {
  const key = productAuditKey(productId, page, pageSize)
  const collection = session.audit(productId, page, pageSize)
  useLiveQuery(collection)
  const state = useQueryState<ProductAuditDto>(session.queryClient, key)
  return {
    status: loadState(state, Boolean(state?.data)),
    data: state?.data,
    error: state?.error,
    refetch: () => session.queryClient.invalidateQueries({ queryKey: key }),
  }
}

/**
 * ONE count from the list function (Overview's tiles): a plain TanStack Query read, not a TanStack DB collection. Overview renders several
 * of these side by side in one component; routing them through `useLiveQuery`'s collection-observer machinery (as the Products table does for
 * ONE collection) caused a render-phase update loop when five ran at once (observed as a hang: a real browser check, not a unit test, found
 * this). A plain query is enough here (no optimistic writes, no live reordering) and still shares its cache with the Products page's list
 * collection when the params match, so opening Products after Overview often needs no extra request.
 */
export function useProductCount(queryClient: QueryClient, api: ProductApi, params: ListProductsInput) {
  const key = useMemo(() => productListKey(params), [params])
  const { data, status, error, refetch } = useQuery({ queryKey: key, queryFn: () => api.list(params) }, queryClient)
  return {
    status: (status === 'pending' ? 'loading' : status === 'error' ? 'error' : 'ready') as LoadState,
    total: data?.total,
    error,
    refetch,
  }
}

export const productSuggestionKey = (productId: string, version: number) => ['products', 'suggestion', productId, version] as const

/**
 * The AI suggestion panel data (task C05): a plain query (no optimistic writes). The product version is part of the key, so the field
 * statuses are always computed for the version on screen; the previous data stays visible while the new version loads.
 */
export function useProductSuggestion(queryClient: QueryClient, productId: string, version: number | undefined, fetcher: (productId: string) => Promise<SuggestionPanelDto>) {
  const { data, status, error, refetch, isPlaceholderData } = useQuery({
    queryKey: productSuggestionKey(productId, version ?? 0), queryFn: () => fetcher(productId), enabled: version !== undefined, placeholderData: keepPreviousData,
  }, queryClient)
  return { status: (status === 'pending' ? 'loading' : status === 'error' ? 'error' : 'ready') as LoadState, data, error, refetch, /** The data is for an older product version while the new one loads. */ isPlaceholderData }
}
