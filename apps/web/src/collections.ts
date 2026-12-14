import { MutationCache, QueryCache, QueryClient } from '@tanstack/query-core'
import { queryCollectionOptions } from '@tanstack/query-db-collection'
import { createCollection } from '@tanstack/react-db'
import type {
  ProductAuditDto, ProductAuditEntryDto, ProductDetailDto, ProductDto, ProductImageDto, ProductListDto, ProductListItemDto, UpdateProductResultDto,
} from './server/product-dto'
import type { ListProductsInput, UpdateProductInput } from './server/product-schemas'

// TanStack DB collections of the product data layer (task I05, decision #71: TanStack DB 1.0.0-rc.1.6 with Query collections).
// Server state stays the source of truth: every collection is a Query collection whose queryFn calls a server function, so
// search, filters, sorting and pagination happen on the SERVER (`listProducts` takes the page and returns the total) and the
// collection holds just the page the view asks for. Writes are optimistic: `collection.update(...)` shows the change at once;
// the collection's onUpdate calls the server function and, when the server refuses (version conflict, validation, network),
// THROWS, which makes TanStack DB roll the optimistic state back to the server values. After a successful write onUpdate
// refetches (otherwise the optimistic value would revert anyway) and invalidates the product queries (the version moved).
//
// LIFETIME (F04 follow-up): collections are NOT module-level singletons. `createProductSession` builds a QueryClient and every
// collection for ONE signed-in session; the router context owns it and calls `dispose()` on sign-out (and on the global 401
// handler `onUnauthenticated`, because another tab can end the session). Nothing here is created at import time.

/** The server functions the collections call (injected, so tests run the SAME wiring against the real cores). */
export type ProductApi = {
  list: (input: ListProductsInput) => Promise<ProductListDto>
  get: (id: string) => Promise<ProductDetailDto>
  update: (input: UpdateProductInput) => Promise<UpdateProductResultDto>
  listImages: (productId: string) => Promise<{ images: ProductImageDto[]; productVersion: number }>
  reorderImages: (input: { productId: string; orderedImageIds: string[] }) => Promise<{ images: ProductImageDto[]; productVersion: number }>
  setPrimaryImage: (input: { productId: string; imageId: string }) => Promise<{ images: ProductImageDto[]; productVersion: number }>
  deleteImage: (input: { productId: string; imageId: string }) => Promise<{ images: ProductImageDto[]; productVersion: number }>
  listAudit: (input: { productId: string; page?: number; pageSize?: number }) => Promise<ProductAuditDto>
}

/** Thrown by onUpdate when the server answered `version_conflict`: carries the latest product so the editor can offer a merge. */
export class ProductConflictError extends Error {
  readonly latest: ProductDto
  constructor(latest: ProductDto) {
    super('version_conflict')
    this.name = 'ProductConflictError'
    this.latest = latest
  }
}

export const UNAUTHENTICATED_MESSAGE = 'unauthenticated'
const isUnauthenticated = (error: unknown) => error instanceof Error && error.message === UNAUTHENTICATED_MESSAGE

/** A QueryClient whose queries AND mutations report a 401 to `onUnauthenticated` (once), so a 7-day session that expired under an open tab sends the user to /sign-in. */
export function createAppQueryClient(onUnauthenticated: () => void): QueryClient {
  let fired = false
  const report = (error: unknown) => {
    if (isUnauthenticated(error) && !fired) {
      fired = true
      onUnauthenticated()
    }
  }
  return new QueryClient({ queryCache: new QueryCache({ onError: report }), mutationCache: new MutationCache({ onError: report }) })
}

/** The fields of a product the editors may change (the server's patch fields). */
export const EDITABLE_FIELDS = ['originalTitle', 'title', 'description', 'keywords', 'category', 'condition', 'attributes', 'cost', 'defaultPrice', 'currency', 'location'] as const

/** Turns the fields TanStack DB reports as changed into the server patch (only editable fields; others are ignored). */
export function patchFromChanges(changes: Record<string, unknown>): UpdateProductInput['patch'] {
  const patch: Record<string, unknown> = {}
  for (const field of EDITABLE_FIELDS) if (field in changes) patch[field] = changes[field]
  return patch as UpdateProductInput['patch']
}

type UpdateCtx = { transaction: { mutations: ReadonlyArray<{ key: string | number; changes: Record<string, unknown>; original: { version: number } }> }; collection: { utils: { refetch: () => Promise<unknown> } } }

/** Shared onUpdate of the list and detail collections: version-checked write, conflict => throw (rollback), success => refetch. */
function productOnUpdate(api: ProductApi, queryClient: QueryClient) {
  return async ({ transaction, collection }: UpdateCtx) => {
    for (const mutation of transaction.mutations) {
      const patch = patchFromChanges(mutation.changes)
      if (Object.keys(patch).length === 0) continue
      const result = await api.update({ id: String(mutation.key), expectedVersion: mutation.original.version, patch })
      if (!result.ok) throw new ProductConflictError(result.latest)
    }
    await collection.utils.refetch()
    await queryClient.invalidateQueries({ queryKey: ['products'] })
  }
}

export const productListKey = (params: ListProductsInput) => ['products', 'list', params] as const
export const productDetailKey = (id: string) => ['products', 'detail', id] as const
export const productImagesKey = (productId: string) => ['products', 'images', productId] as const
export const productAuditKey = (productId: string, page: number, pageSize: number) => ['products', 'audit', productId, page, pageSize] as const

/** One page of the Products table, as the server returned it for these params (search, filters, sort, page). The total is `listTotals`. */
export function createProductListCollection({ queryClient, api, params }: { queryClient: QueryClient; api: ProductApi; params: ListProductsInput }) {
  return createCollection(
    queryCollectionOptions({
      queryKey: productListKey(params),
      queryFn: () => api.list(params),
      select: (response: ProductListDto): ProductListItemDto[] => response.items,
      queryClient,
      getKey: (item: ProductListItemDto) => item.id,
      onUpdate: productOnUpdate(api, queryClient),
    }),
  )
}

/** Total, page count and page size of the list the collection holds (from the same cached server response). */
export function listTotals(queryClient: QueryClient, params: ListProductsInput): Pick<ProductListDto, 'total' | 'pageCount' | 'page' | 'pageSize'> | undefined {
  const data = queryClient.getQueryData<ProductListDto>(productListKey(params))
  return data ? { total: data.total, pageCount: data.pageCount, page: data.page, pageSize: data.pageSize } : undefined
}

/** The one product of the detail editor. Edits are optimistic and version-checked like the list. */
export function createProductDetailCollection({ queryClient, api, productId }: { queryClient: QueryClient; api: ProductApi; productId: string }) {
  return createCollection(
    queryCollectionOptions({
      queryKey: productDetailKey(productId),
      queryFn: async (): Promise<ProductDto[]> => [(await api.get(productId)).product],
      queryClient,
      getKey: (item: ProductDto) => item.id,
      onUpdate: productOnUpdate(api, queryClient),
    }),
  )
}

type ImageUpdateCtx = {
  transaction: { mutations: ReadonlyArray<{ key: string | number; changes: Record<string, unknown> }> }
  collection: { utils: { refetch: () => Promise<unknown> }; toArray: ProductImageDto[] }
}

/**
 * The images of one product. `update` with `isPrimary: true` calls setPrimaryImage; a batch update that changes `position`
 * calls reorderImages with the whole order (positions sorted, ties by id); `delete` calls deleteImage. Upload is not a collection
 * write: it is the multipart route (POST /api/products/<id>/images); call `collection.utils.refetch()` after it.
 */
export function createProductImagesCollection({ queryClient, api, productId }: { queryClient: QueryClient; api: ProductApi; productId: string }) {
  return createCollection(
    queryCollectionOptions({
      queryKey: productImagesKey(productId),
      queryFn: async () => (await api.listImages(productId)).images,
      queryClient,
      getKey: (item: ProductImageDto) => item.id,
      onUpdate: async ({ transaction, collection }: ImageUpdateCtx) => {
        const mutations = transaction.mutations
        if (mutations.some((m) => 'position' in m.changes)) {
          const ordered = [...collection.toArray].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1)).map((i) => i.id)
          await api.reorderImages({ productId, orderedImageIds: ordered })
        }
        for (const m of mutations) if (m.changes.isPrimary === true) await api.setPrimaryImage({ productId, imageId: String(m.key) })
        await collection.utils.refetch()
        await queryClient.invalidateQueries({ queryKey: productDetailKey(productId) })
      },
      onDelete: async ({ transaction, collection }) => {
        for (const m of transaction.mutations) await api.deleteImage({ productId, imageId: String(m.key) })
        await collection.utils.refetch()
        await queryClient.invalidateQueries({ queryKey: productDetailKey(productId) })
      },
    }),
  )
}

/** One page of a product's change history (read-only). */
export function createProductAuditCollection({ queryClient, api, productId, page = 1, pageSize = 25 }: { queryClient: QueryClient; api: ProductApi; productId: string; page?: number; pageSize?: number }) {
  return createCollection(
    queryCollectionOptions({
      queryKey: productAuditKey(productId, page, pageSize),
      queryFn: () => api.listAudit({ productId, page, pageSize }),
      select: (response: ProductAuditDto): ProductAuditEntryDto[] => response.items,
      queryClient,
      getKey: (item: ProductAuditEntryDto) => item.id,
    }),
  )
}

/**
 * Everything the product screens need for ONE signed-in session. Collections are created on first request and reused by key; `dispose`
 * stops them all and clears the query cache (call it on sign-out and from `onUnauthenticated`, so the next session never sees the previous data).
 */
export function createProductSession({ api, onUnauthenticated }: { api: ProductApi; onUnauthenticated: () => void }) {
  const queryClient = createAppQueryClient(onUnauthenticated)
  const made = new Map<string, { cleanup: () => Promise<void> }>()
  const order: Record<string, string[]> = {}
  /**
   * Memoised per kind and key. Each kind keeps at most `keep` collections: creating a newer one cleans up the oldest, so a user who
   * pages and filters for hours does not accumulate collections (and their cached pages). The Products list keeps ONE: a new
   * params object replaces the previous list collection (the frontend must not hold on to the old one).
   */
  const memo = <C extends { cleanup: () => Promise<void> }>(kind: string, id: string, keep: number, make: () => C): C => {
    const key = `${kind}:${id}`
    let existing = made.get(key) as C | undefined
    if (!existing) {
      existing = make()
      made.set(key, existing)
      const list = (order[kind] ??= [])
      list.push(key)
      while (list.length > keep) {
        const old = list.shift()!
        const evicted = made.get(old)
        made.delete(old)
        void evicted?.cleanup().catch(() => undefined)
      }
    }
    return existing
  }
  return {
    queryClient,
    list: (params: ListProductsInput) => memo('list', JSON.stringify(params), 1, () => createProductListCollection({ queryClient, api, params })),
    detail: (productId: string) => memo('detail', productId, 5, () => createProductDetailCollection({ queryClient, api, productId })),
    images: (productId: string) => memo('images', productId, 5, () => createProductImagesCollection({ queryClient, api, productId })),
    audit: (productId: string, page = 1, pageSize = 25) => memo('audit', `${productId}:${page}:${pageSize}`, 3, () => createProductAuditCollection({ queryClient, api, productId, page, pageSize })),
    /** Number of live collections (for tests and diagnostics). */
    size: () => made.size,
    async dispose() {
      await Promise.allSettled([...made.values()].map((c) => c.cleanup()))
      made.clear()
      for (const k of Object.keys(order)) delete order[k]
      queryClient.clear()
    },
  }
}

export type ProductSession = ReturnType<typeof createProductSession>
