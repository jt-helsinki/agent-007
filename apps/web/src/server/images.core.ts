// Image upload and serving without TanStack Start (tested against real PostgreSQL and a real temp directory). See docs/storage.md.
//
// Upload order (file first, then row): inspect (type by magic bytes, size, pixels) -> put the ORIGINAL -> derive thumb-320 and
// web-1600 (mutex of 1, 12.5 MP cap) and put them with putIfAbsentVerified -> ONE transaction inserts the product_images row,
// bumps the product version and writes the audit event. If anything after the first put fails, the files THIS request created
// are deleted again, so a failed upload leaves no row and no file; a crash between put and insert leaves only an orphan file
// (never a row pointing at nothing), cleaned by the explicit age-limited orphan sweep. A derivation failure does NOT fail the
// upload: the original and the row are kept with upload_state 'failed' (the UI shows it).
import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import {
  addProductImage, deleteProductImage, getProduct, getProductImage, listProductImages, MAX_IMAGES_PER_PRODUCT, parseImageVariants, ProductError,
  reorderProductImages, setPrimaryImage, type Db, type ImageVariant,
} from '@marketplace/db'
import {
  imageResponseHeaders, ImageRejectedError, inspectImage, originalKey, StorageError, type ImageRejection, type Storage,
} from '@marketplace/storage'
import { attachmentDisposition, downloadCollisionIndex, downloadFileName, productSlugForDownload } from '@marketplace/domain'
import type { Ctx } from './ctx'
import { storeDerivatives } from '@marketplace/storage/derive'
import { deriveForWeb, WEB_IMAGE_LIMITS, type DeriveFn } from './image-derive'
import { toImageDto, type ProductImageDto } from './product-dto'
import { PublicError } from './public-errors'

export type ImageDeps = { db: Db; storage: Storage; derive?: DeriveFn }

/** HTTP status of each way an upload can be refused by the image rules. */
export const IMAGE_REJECTION_STATUS: Record<ImageRejection, number> = {
  empty: 400, too_large: 413, unsupported_type: 415, truncated: 422, corrupt: 422, dimensions_too_large: 422, extension_mismatch: 415,
}

export type UploadResult = { image: ProductImageDto; productVersion: number }

/** `bytes` is the whole file (the route has already enforced the size cap while reading). The client file name is never used or stored. */
export async function uploadProductImageCore(deps: ImageDeps, ctx: Ctx, productId: string, bytes: Uint8Array, correlationId: string = randomUUID()): Promise<UploadResult> {
  const { db, storage } = deps
  const workspaceId = ctx.workspace.id
  const product = await getProduct(db, workspaceId, productId)
  if (!product) throw new ProductError('not_found')
  if ((await listProductImages(db, workspaceId, productId)).length >= MAX_IMAGES_PER_PRODUCT) throw new ProductError('too_many_images')

  let info
  try {
    info = inspectImage(bytes, WEB_IMAGE_LIMITS)
  } catch (error) {
    if (error instanceof ImageRejectedError) throw new PublicError(`image_${error.reason}`, IMAGE_REJECTION_STATUS[error.reason])
    throw error
  }

  const imageId = randomUUID()
  const storageKey = originalKey({ workspaceId, productId, imageId, ext: info.ext })
  const created: string[] = []
  try {
    const stored = await storage.put(storageKey, bytes, { maxBytes: WEB_IMAGE_LIMITS.maxBytes })
    created.push(storageKey)

    let variants: ImageVariant[] = []
    let uploadState: 'uploaded' | 'failed' = 'uploaded'
    try {
      const derived = await (deps.derive ?? deriveForWeb)(bytes)
      try {
        const stored = await storeDerivatives(storage, { workspaceId, productId, imageId, derived })
        created.push(...stored.created)
        variants = stored.variants
      } catch (error) {
        created.push(...((error as { created?: string[] }).created ?? []))
        throw error
      }
    } catch (error) {
      if (error instanceof PublicError) throw error // for example `busy`: refuse the upload instead of storing a half-processed image
      // Derivation failed (codec error, memory, unreadable file): keep the original, drop partial derivatives, mark the image.
      for (const key of created.splice(1)) await storage.delete(key).catch(() => false)
      variants = []
      uploadState = 'failed'
      console.error(`[server] image derivation failed: name=${error instanceof Error && /^\w{1,60}$/.test(error.name) ? error.name : 'Error'}`)
    }

    const { image, productVersion } = await addProductImage(db, {
      workspaceId, actorUserId: ctx.userId, correlationId, source: 'ui', productId, imageId, storageKey, sha256: stored.sha256, mime: info.mime,
      bytes: stored.bytes, uploadState, variants,
    })
    return { image: toImageDto(image), productVersion }
  } catch (error) {
    // The row was not written: remove the files this request created (and only those).
    for (const key of created) await storage.delete(key).catch(() => false)
    throw error
  }
}

export const IMAGE_VARIANT_PARAM = /^[a-z0-9][a-z0-9-]{0,31}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type ServeResult =
  | { status: 404 }
  | { status: 304; headers: Record<string, string> }
  | { status: 200; headers: Record<string, string>; stream: Readable }

/**
 * Looks the image up by id AND the caller's workspace (another workspace's id is the same 404 as an unknown one), takes the
 * storage key, mime, size and hash from the ROW (never from the request), and returns the stream with the headers of
 * `imageResponseHeaders`. `variant` is `original` or a name present in the row's validated `variants`; the derivative key must lie
 * under this image's own prefix. Nothing about paths or keys is ever in the answer.
 */
export async function serveImageCore(deps: ImageDeps, ctx: Ctx, imageId: string, variant: string, ifNoneMatch?: string | null, options: { download?: boolean } = {}): Promise<ServeResult> {
  if (!UUID.test(imageId) || !(variant === 'original' || IMAGE_VARIANT_PARAM.test(variant))) return { status: 404 }
  const row = await getProductImage(deps.db, ctx.workspace.id, imageId)
  if (!row) return { status: 404 }
  let key = row.storageKey
  let meta = { mime: row.mime, bytes: row.bytes, sha256: row.sha256 }
  if (variant !== 'original') {
    const found = parseImageVariants(row.variants).find((v) => v.variant === variant)
    if (!found || !found.key.startsWith(`derivatives/${row.workspaceId}/${row.productId}/${row.id}/`)) return { status: 404 }
    key = found.key
    meta = { mime: found.mime, bytes: found.bytes, sha256: found.sha256 }
  }
  const headers = imageResponseHeaders(meta)
  if (!headers) return { status: 404 }
  if (options.download) {
    // Task C08: only the BROWSER'S file name changes (Content-Disposition); the stored key is never renamed. Name from the row and
    // its product at request time: upload time in UTC, current title (else original title, else SKU), same-second collisions -2, -3.
    const product = await getProduct(deps.db, ctx.workspace.id, row.productId)
    if (!product) return { status: 404 }
    const siblings = await listProductImages(deps.db, ctx.workspace.id, row.productId)
    const name = downloadFileName({
      createdAt: row.createdAt, slug: productSlugForDownload(product), mime: meta.mime, index: downloadCollisionIndex(row.id, siblings),
    })
    if (!name) return { status: 404 }
    headers['Content-Disposition'] = attachmentDisposition(name)
  }
  if (ifNoneMatch && ifNoneMatch.split(',').map((t) => t.trim().replace(/^W\//, '')).includes(headers.ETag!)) {
    const { 'Content-Length': _length, ...notModified } = headers
    return { status: 304, headers: notModified }
  }
  try {
    const { stream } = await deps.storage.get(key)
    return { status: 200, headers, stream }
  } catch (error) {
    if (error instanceof StorageError && (error.code === 'not_found' || error.code === 'invalid_key' || error.code === 'escape_attempt')) return { status: 404 }
    throw error
  }
}


export type ImageListDto = { images: ProductImageDto[]; productVersion: number }

export async function listImagesCore(db: Db, ctx: Ctx, productId: string): Promise<ImageListDto> {
  const product = await getProduct(db, ctx.workspace.id, productId)
  if (!product) throw new ProductError('not_found')
  return { images: (await listProductImages(db, ctx.workspace.id, productId)).map(toImageDto), productVersion: product.version }
}

const actor = (ctx: Ctx, correlationId: string) => ({ workspaceId: ctx.workspace.id, actorUserId: ctx.userId, correlationId, source: 'ui' as const })

export async function reorderImagesCore(db: Db, ctx: Ctx, input: { productId: string; orderedImageIds: string[] }, correlationId: string = randomUUID()): Promise<ImageListDto> {
  const r = await reorderProductImages(db, { ...actor(ctx, correlationId), productId: input.productId, orderedImageIds: input.orderedImageIds })
  return { images: r.images.map(toImageDto), productVersion: r.productVersion }
}

export async function setPrimaryImageCore(db: Db, ctx: Ctx, input: { productId: string; imageId: string }, correlationId: string = randomUUID()): Promise<ImageListDto> {
  const r = await setPrimaryImage(db, { ...actor(ctx, correlationId), productId: input.productId, imageId: input.imageId })
  return { images: r.images.map(toImageDto), productVersion: r.productVersion }
}

/** Removes the image ROW; the files stay on disk (originals are never deleted automatically, docs/storage.md). */
export async function deleteImageCore(db: Db, ctx: Ctx, input: { productId: string; imageId: string }, correlationId: string = randomUUID()): Promise<ImageListDto> {
  const r = await deleteProductImage(db, { ...actor(ctx, correlationId), productId: input.productId, imageId: input.imageId })
  return { images: r.images.map(toImageDto), productVersion: r.productVersion }
}
