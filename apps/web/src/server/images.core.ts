// Image upload and serving without TanStack Start (tested against real PostgreSQL and a real temp directory). See docs/storage.md.
//
// Upload order (file first, then row): inspect (type by magic bytes, size, pixels) -> put the ORIGINAL -> derive thumb-320 and
// web-1600 (mutex of 1, 12.5 MP cap) and put them with putIfAbsentVerified -> ONE transaction inserts the product_images row,
// bumps the product version and writes the audit event. If anything after the first put fails, the files THIS request created
// are deleted again, so a failed upload leaves no row and no file; a crash between put and insert leaves only an orphan file
// (never a row pointing at nothing), cleaned by the explicit age-limited orphan sweep. A derivation failure does NOT fail the
// upload: the original and the row are kept with upload_state 'failed' (the UI shows it).
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import {
  addProductImage, deleteProduct, deleteProductImage, getProduct, getProductImage, listProductImages, MAX_IMAGES_PER_PRODUCT, parseImageVariants, ProductError,
  reorderProductImages, setPrimaryImage, type Db, type ImageVariant,
} from '@marketplace/db'
import {
  imageResponseHeaders, ImageRejectedError, inspectImage, inspectVideo, mediaResponseHeaders, originalKey, parseByteRange, StorageError, VIDEO_HEAD_BYTES,
  VideoRejectedError, type ByteRange, type ImageRejection, type Storage, type VideoRejection,
} from '@marketplace/storage'
import { attachmentDisposition, downloadCollisionIndex, downloadFileName, productSlugForDownload } from '@marketplace/domain'
import type { Ctx } from './ctx'
import { storeDerivatives } from '@marketplace/storage/derive'
import { deriveForWeb, WEB_IMAGE_LIMITS, type DeriveFn } from './image-derive'
import { toImageDto, type ProductImageDto } from './product-dto'
import { PublicError, toPublicError } from './public-errors'

export type ImageDeps = { db: Db; storage: Storage; derive?: DeriveFn }

/** HTTP status of each way an upload can be refused by the image rules. */
export const IMAGE_REJECTION_STATUS: Record<ImageRejection, number> = {
  empty: 400, too_large: 413, unsupported_type: 415, truncated: 422, corrupt: 422, dimensions_too_large: 422, extension_mismatch: 415,
}

/** Task C09: the same refusals for a video (`video_<reason>`). */
export const VIDEO_REJECTION_STATUS: Record<VideoRejection, number> = { empty: 400, too_large: 413, unsupported_type: 415 }

export type UploadResult = { image: ProductImageDto; productVersion: number }

/** Best-effort removal of a file this request created. A failure is logged (class and code only, never the key) and the orphan is left for the explicit orphan report (task H04: no silent catch). */
async function dropFile(storage: Storage, key: string): Promise<void> {
  await storage.delete(key).catch((error: unknown) => void toPublicError('imageFileCleanup', error))
}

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
      for (const key of created.splice(1)) await dropFile(storage, key)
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
    // The row was (as far as can be told) not written: remove the files this request created (and only those). If the row turns out to
    // exist (a commit whose answer was lost) or cannot be checked, keep them: an orphan file is harmless, a row without its file is not.
    if (!(await rowExists(db, workspaceId, imageId))) for (const key of created) await dropFile(storage, key)
    throw error
  }
}

/**
 * Task C09 (decision #98): a VIDEO upload. The body is a STREAM that goes to storage chunk by chunk (`storage.put` writes a temp file,
 * hashes while streaming and enforces `maxBytes`); only the first `VIDEO_HEAD_BYTES` are held to check the container signature, so
 * memory does not depend on the file size. NO derivation, no poster, no parsing beyond the signature and size. Order as for images:
 * file first, then ONE transaction (row, version bump, audit); if the row fails the stored file is removed again. The row is `uploaded`
 * with no variants (`ready`). `maxBytes` is the configured web cap. The client file name and declared type are never used.
 */
export async function uploadProductVideoCore(
  deps: Omit<ImageDeps, 'derive'>, ctx: Ctx, productId: string, body: AsyncIterable<Uint8Array>, maxBytes: number, correlationId: string = randomUUID(),
): Promise<UploadResult> {
  const { db, storage } = deps
  const workspaceId = ctx.workspace.id
  const product = await getProduct(db, workspaceId, productId)
  if (!product) throw new ProductError('not_found')
  if ((await listProductImages(db, workspaceId, productId)).length >= MAX_IMAGES_PER_PRODUCT) throw new ProductError('too_many_images')

  const iterator = body[Symbol.asyncIterator]()
  // Every exit (refusal, error, success) releases the source: an early rejection must not leave the request body half read.
  const release = () => void Promise.resolve(iterator.return?.()).catch(() => undefined)
  try {
    return await storeVideo(deps, ctx, productId, iterator, maxBytes, correlationId)
  } finally {
    release()
  }
}

async function storeVideo(
  deps: Omit<ImageDeps, 'derive'>, ctx: Ctx, productId: string, iterator: AsyncIterator<Uint8Array>, maxBytes: number, correlationId: string,
): Promise<UploadResult> {
  const { db, storage } = deps
  const workspaceId = ctx.workspace.id
  const held: Uint8Array[] = []
  let headLength = 0
  let ended = false
  while (headLength < VIDEO_HEAD_BYTES) {
    const step = await iterator.next()
    if (step.done) {
      ended = true
      break
    }
    held.push(step.value)
    headLength += step.value.byteLength
  }
  const head = new Uint8Array(headLength)
  for (let at = 0, i = 0; i < held.length; at += held[i]!.byteLength, i++) head.set(held[i]!, at)
  let info
  try {
    info = inspectVideo(head, { maxBytes }, headLength)
  } catch (error) {
    if (error instanceof VideoRejectedError) throw new PublicError(`video_${error.reason}`, VIDEO_REJECTION_STATUS[error.reason])
    throw error
  }

  const imageId = randomUUID()
  const storageKey = originalKey({ workspaceId, productId, imageId, ext: info.ext })
  let stored = false
  try {
    const stream = Readable.from(
      (async function* () {
        yield* held
        while (!ended) {
          const step = await iterator.next()
          if (step.done) return
          yield step.value
        }
      })(),
      { objectMode: false },
    )
    let result
    try {
      result = await storage.put(storageKey, stream, { maxBytes })
    } catch (error) {
      if (error instanceof StorageError && error.code === 'too_large') throw new PublicError('video_too_large', 413)
      throw error
    }
    stored = true
    const { image, productVersion } = await addProductImage(db, {
      workspaceId, actorUserId: ctx.userId, correlationId, source: 'ui', productId, imageId, storageKey, sha256: result.sha256, mime: info.mime,
      bytes: result.bytes, mediaKind: 'video', uploadState: 'uploaded', variants: [],
    })
    return { image: toImageDto(image), productVersion }
  } catch (error) {
    // After a non-ProductError the transaction may have COMMITTED (a connection lost after COMMIT): never delete a file a row points at.
    if (stored && !(await rowExists(db, workspaceId, imageId))) await dropFile(storage, storageKey)
    throw error
  }
}

/** True when the row exists OR cannot be checked (then nothing may be deleted). */
async function rowExists(db: Db, workspaceId: string, imageId: string): Promise<boolean> {
  try {
    return (await getProductImage(db, workspaceId, imageId)) !== null
  } catch {
    return true
  }
}

export const IMAGE_VARIANT_PARAM = /^[a-z0-9][a-z0-9-]{0,31}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type ServeResult =
  | { status: 404 }
  | { status: 304; headers: Record<string, string> }
  | { status: 416; headers: Record<string, string> }
  | { status: 200 | 206; headers: Record<string, string>; stream: Readable }

export type ServeOptions = {
  download?: boolean
  /** The raw `Range` request header (videos only; ignored for images). */
  range?: string | null
  /** The raw `If-Range` request header: a validator that is not the current ETag makes the server ignore `Range`. */
  ifRange?: string | null
}

/**
 * Looks the image up by id AND the caller's workspace (another workspace's id is the same 404 as an unknown one), takes the
 * storage key, mime, size and hash from the ROW (never from the request), and returns the stream with the headers of
 * `imageResponseHeaders` (`mediaResponseHeaders` for a video). `variant` is `original` or a name present in the row's validated
 * `variants`; the derivative key must lie under this image's own prefix. A video has only `original`; it honours ONE `Range`
 * (206 with `Content-Range`, bounded to `MAX_RANGE_BYTES`; 416 for an unsatisfiable or multiple range). Nothing about paths or keys is
 * ever in the answer.
 */
export async function serveImageCore(deps: ImageDeps, ctx: Ctx, imageId: string, variant: string, ifNoneMatch?: string | null, options: ServeOptions = {}): Promise<ServeResult> {
  if (!UUID.test(imageId) || !(variant === 'original' || IMAGE_VARIANT_PARAM.test(variant))) return { status: 404 }
  const row = await getProductImage(deps.db, ctx.workspace.id, imageId)
  if (!row) return { status: 404 }
  const isVideo = row.mediaKind === 'video'
  if (isVideo && variant !== 'original') return { status: 404 }
  let key = row.storageKey
  let meta = { mime: row.mime, bytes: row.bytes, sha256: row.sha256 }
  if (variant !== 'original') {
    const found = parseImageVariants(row.variants).find((v) => v.variant === variant)
    if (!found || !found.key.startsWith(`derivatives/${row.workspaceId}/${row.productId}/${row.id}/`)) return { status: 404 }
    key = found.key
    meta = { mime: found.mime, bytes: found.bytes, sha256: found.sha256 }
  }
  let range: ByteRange | undefined
  if (isVideo) {
    const etag = `"${meta.sha256}"`
    const ifRange = options.ifRange?.trim()
    const parsed = ifRange && ifRange !== etag ? { kind: 'none' as const } : parseByteRange(options.range, meta.bytes)
    if (parsed.kind === 'unsatisfiable') {
      const headers = mediaResponseHeaders(meta)
      if (!headers) return { status: 404 }
      return { status: 416, headers: { 'Content-Range': `bytes */${meta.bytes}`, 'Content-Length': '0', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': headers['Cache-Control']! } }
    }
    if (parsed.kind === 'range') range = { start: parsed.start, end: parsed.end }
  }
  const headers = isVideo ? mediaResponseHeaders(meta, range) : imageResponseHeaders(meta)
  if (!headers) return { status: 404 }
  if (options.download) {
    // Task C08: only the BROWSER'S file name changes (Content-Disposition); the stored key is never renamed. Name from the row and
    // its product at request time: upload time in UTC, current title (else original title, else SKU), same-second collisions -2, -3.
    // The extension follows the stored mime (jpg, png, webp, mp4, mov, webm).
    const product = await getProduct(deps.db, ctx.workspace.id, row.productId)
    if (!product) return { status: 404 }
    const siblings = await listProductImages(deps.db, ctx.workspace.id, row.productId)
    const name = downloadFileName({
      createdAt: row.createdAt, slug: productSlugForDownload(product), mime: meta.mime, index: downloadCollisionIndex(row.id, siblings),
    })
    if (!name) return { status: 404 }
    headers['Content-Disposition'] = attachmentDisposition(name)
  }
  if (!range && ifNoneMatch && ifNoneMatch.split(',').map((t) => t.trim().replace(/^W\//, '')).includes(headers.ETag!)) {
    const { 'Content-Length': _length, ...notModified } = headers
    return { status: 304, headers: notModified }
  }
  try {
    const { stream } = await deps.storage.get(key, range ? { range } : undefined)
    return { status: range ? 206 : 200, headers, stream }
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

export type DeleteProductResult = { deleted: true; filesRemoved: number; filesFailed: number }

/**
 * Task H08 (decision #145): deletes a product (soft delete, `deleteProduct` in @marketplace/db) and THEN its files: the row change commits first, so a
 * failure here never leaves a product that points at missing files. A file that cannot be removed (or no storage at all) leaves an orphan for the
 * scheduled orphan cleanup; it is counted, never reported with a key. Archiving does not call this.
 */
export async function deleteProductCore(
  deps: { db: Db; storage: Storage | null },
  ctx: Ctx,
  input: { productId: string },
  correlationId: string = randomUUID(),
): Promise<DeleteProductResult> {
  const r = await deleteProduct(deps.db, { ...actor(ctx, correlationId), productId: input.productId })
  let filesRemoved = 0
  let filesFailed = 0
  for (const key of new Set(r.storageKeys)) {
    if (!deps.storage) { filesFailed++; continue }
    try {
      if (await deps.storage.delete(key)) filesRemoved++
    } catch (error) {
      filesFailed++
      toPublicError('productFileCleanup', error)
    }
  }
  return { deleted: true, filesRemoved, filesFailed }
}
