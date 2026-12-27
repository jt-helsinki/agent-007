// Product image rows (task I05). The FILES are written by the caller (apps/web) BEFORE `addProductImage`, per docs/storage.md: a
// crash between the two leaves an orphan file, never a row pointing at nothing. Order and primary image are material content
// (`classifyEdit(['images'])`), so every function here bumps `products.version` once and records one audit event, all in the
// caller-visible transaction. Removing an image deletes the ROW only; originals and derivatives stay on disk (never deleted
// automatically; the explicit orphan cleanup of docs/storage.md handles them later). Locks: the product row first, always.
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { classifyEdit, type MediaKind } from '@marketplace/domain'
import type { DbOrTx } from './client.ts'
import { inTransaction } from './tx.ts'
import { recordAudit, type AuditSource } from './audit.ts'
import { imageVariantsSchema, type ImageVariant } from './image-variants.ts'
import { isRestrictViolation, ProductError } from './products.ts'
import { listings, marketplaceAccounts, productImages, products, telegramFiles } from './schema/index.ts'
import { FILE_ERROR_IMAGE_DELETED } from './telegram-file-errors.ts'

export type ProductImageRow = typeof productImages.$inferSelect
export const MAX_IMAGES_PER_PRODUCT = 24 // the largest channel limit (eBay); Etsy takes 20 (its API spec; the adapter manifest says so)

type Actor = { workspaceId: string; actorUserId: string; correlationId?: string; source?: AuditSource }

export async function listProductImages(db: DbOrTx, workspaceId: string, productId: string): Promise<ProductImageRow[]> {
  return db
    .select()
    .from(productImages)
    .where(and(eq(productImages.workspaceId, workspaceId), eq(productImages.productId, productId)))
    .orderBy(asc(productImages.position), asc(productImages.createdAt), asc(productImages.id))
}

/** One image by id AND workspace: the lookup of the serve route. Null for another workspace's row (same answer as unknown). */
export async function getProductImage(db: DbOrTx, workspaceId: string, imageId: string): Promise<ProductImageRow | null> {
  const [row] = await db.select().from(productImages).where(and(eq(productImages.id, imageId), eq(productImages.workspaceId, workspaceId)))
  return row ?? null
}

/**
 * The image row, only if it lies in the workspace of this marketplace account (task E04a: a provider adapter reads photos on behalf of an account, and an id
 * from another workspace must look like an unknown one). One query, so the check and the read cannot disagree.
 */
export async function getProductImageForAccount(db: DbOrTx, accountId: string, imageId: string): Promise<ProductImageRow | null> {
  const [row] = await db
    .select({ image: productImages })
    .from(productImages)
    .innerJoin(marketplaceAccounts, and(eq(marketplaceAccounts.workspaceId, productImages.workspaceId), eq(marketplaceAccounts.id, accountId)))
    .where(eq(productImages.id, imageId))
  return row?.image ?? null
}

async function lockProduct(tx: DbOrTx, workspaceId: string, productId: string) {
  const [row] = await tx
    .select({ id: products.id, version: products.version })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
    .for('update')
  if (!row) throw new ProductError('not_found')
  return row
}

/** Material edit: bumps the version once (image order and the primary image are part of the listing payload). */
async function bumpVersion(tx: DbOrTx, workspaceId: string, productId: string): Promise<number> {
  // Stryker disable next-line ConditionalExpression,StringLiteral,CallExpression: a self-check of the domain classification (images are a version-bumping field): it cannot fire while that constant holds
  if (!classifyEdit(['images']).bumpsVersion) throw new Error('images must be a version-bumping field')
  const [row] = await tx
    .update(products)
    .set({ version: sql`${products.version} + 1` })
    .where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
    .returning({ version: products.version })
  return row!.version
}

export type AddImageInput = Actor & {
  productId: string
  /** The id chosen before the file was written: it is part of the storage keys. */
  imageId: string
  storageKey: string
  sha256: string
  mime: string
  bytes: number
  /** Task C09: `video` is an original only (`uploadState` must be `uploaded`, `variants` empty; the database enforces it). Default `image`. */
  mediaKind?: MediaKind
  /**
   * `pending` = original stored, derivatives not made yet (finish with `setImageDerivatives`); `uploaded` = derivatives made;
   * `failed` = original stored, derivatives failed (the UI shows it).
   */
  uploadState: 'pending' | 'uploaded' | 'failed'
  variants: readonly ImageVariant[]
  maxImages?: number
}

/** Appends an image or video (last position; a PHOTO is primary when the product has no primary, a video never is), bumps the version, audits. */
export async function addProductImage(db: DbOrTx, input: AddImageInput): Promise<{ image: ProductImageRow; productVersion: number }> {
  return inTransaction(db, async (tx) => {
    await lockProduct(tx, input.workspaceId, input.productId)
    const existing = await tx
      .select({ position: productImages.position, isPrimary: productImages.isPrimary })
      .from(productImages)
      .where(eq(productImages.productId, input.productId))
    if (existing.length >= (input.maxImages ?? MAX_IMAGES_PER_PRODUCT)) throw new ProductError('too_many_images')
    const position = existing.reduce((max, r) => Math.max(max, r.position + 1), 0)
    const [image] = await tx
      .insert(productImages)
      .values({
        id: input.imageId, workspaceId: input.workspaceId, productId: input.productId, storageKey: input.storageKey, sha256: input.sha256,
        mime: input.mime, bytes: input.bytes, mediaKind: input.mediaKind ?? 'image', position, isPrimary: input.mediaKind !== 'video' && !existing.some((r) => r.isPrimary), uploadState: input.uploadState,
        variants: [...input.variants],
      })
      .returning()
    const productVersion = await bumpVersion(tx, input.workspaceId, input.productId)
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: input.source, correlationId: input.correlationId, action: 'product.image.add',
      targetType: 'product', targetId: input.productId,
      change: { imageId: input.imageId, kind: input.mediaKind ?? 'image', mime: input.mime, bytes: input.bytes, sha256: input.sha256, position, primary: image!.isPrimary, derivatives: input.mediaKind === 'video' ? 'none' : input.uploadState === 'uploaded' ? 'ok' : input.uploadState === 'pending' ? 'pending' : 'failed', productVersion },
    })
    return { image: image!, productVersion }
  })
}

/** Makes one image the primary one (two statements: the partial unique index allows only one primary at any moment). */
export async function setPrimaryImage(db: DbOrTx, input: Actor & { productId: string; imageId: string }): Promise<{ images: ProductImageRow[]; productVersion: number }> {
  return inTransaction(db, async (tx) => {
    await lockProduct(tx, input.workspaceId, input.productId)
    const images = await listProductImages(tx, input.workspaceId, input.productId)
    const target = images.find((i) => i.id === input.imageId)
    if (!target) throw new ProductError('not_found')
    // The primary image is the cover of lists and listings: a video has no picture to show (decision #98: no poster frame).
    if (target.mediaKind === 'video') throw new ProductError('video_not_primary')
    if (!target.isPrimary) {
      const previous = images.find((i) => i.isPrimary)
      await tx.update(productImages).set({ isPrimary: false }).where(and(eq(productImages.productId, input.productId), eq(productImages.isPrimary, true)))
      await tx.update(productImages).set({ isPrimary: true }).where(and(eq(productImages.id, input.imageId), eq(productImages.workspaceId, input.workspaceId)))
      const productVersion = await bumpVersion(tx, input.workspaceId, input.productId)
      await recordAudit(tx, {
        workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: input.source, correlationId: input.correlationId, action: 'product.image.set_primary',
        targetType: 'product', targetId: input.productId, change: { imageId: input.imageId, previousPrimaryImageId: previous?.id ?? null, productVersion },
      })
    }
    return { images: await listProductImages(tx, input.workspaceId, input.productId), productVersion: (await lockProduct(tx, input.workspaceId, input.productId)).version }
  })
}

/**
 * Sets the display order. `orderedImageIds` must be EXACTLY the product's current image ids (a stale view that would drop or
 * invent an image is refused with `image_set_mismatch`). The primary image is unchanged.
 */
export async function reorderProductImages(db: DbOrTx, input: Actor & { productId: string; orderedImageIds: readonly string[] }): Promise<{ images: ProductImageRow[]; productVersion: number }> {
  return inTransaction(db, async (tx) => {
    await lockProduct(tx, input.workspaceId, input.productId)
    const images = await listProductImages(tx, input.workspaceId, input.productId)
    const wanted = input.orderedImageIds
    const same = wanted.length === images.length && new Set(wanted).size === wanted.length && images.every((i) => wanted.includes(i.id))
    if (!same) throw new ProductError('image_set_mismatch')
    const unchanged = images.every((image, index) => image.id === wanted[index])
    let productVersion = (await lockProduct(tx, input.workspaceId, input.productId)).version
    if (!unchanged) {
      for (const [position, id] of wanted.entries()) {
        await tx.update(productImages).set({ position }).where(and(eq(productImages.id, id), eq(productImages.workspaceId, input.workspaceId)))
      }
      productVersion = await bumpVersion(tx, input.workspaceId, input.productId)
      await recordAudit(tx, {
        workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: input.source, correlationId: input.correlationId, action: 'product.image.reorder',
        targetType: 'product', targetId: input.productId, change: { before: images.map((i) => i.id), after: [...wanted], productVersion },
      })
    }
    return { images: await listProductImages(tx, input.workspaceId, input.productId), productVersion }
  })
}

/**
 * Deletes the image ROW (never the files). When it was the primary image the first remaining PHOTO becomes primary (a video never does); positions are
 * renumbered 0..n-1. A Telegram file row that points at the image is detached and marked failed (`image_deleted`) so it is not downloaded again; any other reference still refuses with `image_in_use`.
 */
export async function deleteProductImage(db: DbOrTx, input: Actor & { productId: string; imageId: string }): Promise<{ removed: ProductImageRow; images: ProductImageRow[]; productVersion: number }> {
  return inTransaction(db, async (tx) => {
    await lockProduct(tx, input.workspaceId, input.productId)
    const images = await listProductImages(tx, input.workspaceId, input.productId)
    const removed = images.find((i) => i.id === input.imageId)
    if (!removed) throw new ProductError('not_found')
    // A Telegram file row points at its image (RESTRICT). Removing the image is the seller's decision: detach the file row and mark it
    // `failed` / `image_deleted` so a duplicate or late download job cannot bring the photo back (docs/storage.md, Media pipeline).
    await tx
      .update(telegramFiles)
      .set({ productImageId: null, downloadState: 'failed', lastError: FILE_ERROR_IMAGE_DELETED, version: sql`${telegramFiles.version} + 1` })
      .where(and(eq(telegramFiles.productImageId, removed.id), eq(telegramFiles.workspaceId, input.workspaceId)))
    // Stryker disable BlockStatement,ConditionalExpression,EqualityOperator,StringLiteral: the only foreign key to an image row that can still exist here is the Telegram file row detached just above, so the 23503 branch has no reachable cause today; it is a guard for a future reference
    try {
      await tx.transaction((sp) => sp.delete(productImages).where(and(eq(productImages.id, removed.id), eq(productImages.workspaceId, input.workspaceId))))
    } catch (error) {
      if (isRestrictViolation(error)) throw new ProductError('image_in_use')
      throw error
    }
    // Stryker restore BlockStatement,ConditionalExpression,EqualityOperator,StringLiteral
    const rest = images.filter((i) => i.id !== removed.id)
    const nextPrimary = rest.find((i) => i.mediaKind === 'image') // never a video; none when only videos remain
    for (const [position, image] of rest.entries()) {
      const primary = removed.isPrimary ? image.id === nextPrimary?.id : image.isPrimary
      if (image.position !== position || image.isPrimary !== primary) {
        await tx.update(productImages).set({ position, isPrimary: primary }).where(eq(productImages.id, image.id))
      }
    }
    const productVersion = await bumpVersion(tx, input.workspaceId, input.productId)
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: input.source, correlationId: input.correlationId, action: 'product.image.delete',
      targetType: 'product', targetId: input.productId,
      change: { imageId: removed.id, kind: removed.mediaKind, mime: removed.mime, bytes: removed.bytes, sha256: removed.sha256, wasPrimary: removed.isPrimary, filesKept: true, productVersion },
    })
    return { removed, images: await listProductImages(tx, input.workspaceId, input.productId), productVersion }
  })
}


/**
 * Records the outcome of derivation for an image (the web upload path when it derives after the insert, and the C03 worker): sets
 * `variants` and `upload_state` (`uploaded` or `failed`). Derivatives are NOT content: no version bump and no audit event. Scoped by
 * workspace (another workspace's id changes nothing and returns null). The immutable columns (storage key, hash, mime, size) stay
 * protected by the `product_images_guard` trigger. `variants` is validated against the schema before it is written.
 */
export async function setImageDerivatives(
  db: DbOrTx,
  input: { workspaceId: string; imageId: string; variants: readonly ImageVariant[]; uploadState: 'uploaded' | 'failed'; /** Never touch an image that is already `uploaded` (the worker's failure path; a null return then means missing OR already uploaded). */ onlyIfNotUploaded?: boolean },
): Promise<ProductImageRow | null> {
  const variants = imageVariantsSchema.parse(input.variants)
  const [row] = await db
    .update(productImages)
    .set({ variants, uploadState: input.uploadState })
    // A video never has derivatives: it is not touched here.
    .where(and(eq(productImages.id, input.imageId), eq(productImages.workspaceId, input.workspaceId), eq(productImages.mediaKind, 'image'), input.onlyIfNotUploaded ? sql`${productImages.uploadState} <> 'uploaded'` : undefined))
    .returning()
  return row ?? null
}

/**
 * Task H08 (decision #145): DELETES a product. The row stays as a hidden record (`deleted_at`; the stock ledger is immutable and sales history points
 * at it) and its media is purged: every image and video ROW goes, and the storage keys of the originals and derivatives are RETURNED so the caller
 * deletes the files after the commit (a failed file delete leaves an orphan the orphan cleanup removes). Deleting also sets `archived_at`, so every
 * rule that refuses closed products (late Telegram photos, listing commands, lists) applies without further changes. Refused with `product_listed`
 * while any listing is live, wanted live or mid-operation (end the listing first); an already deleted product is `not_found`. An ARCHIVED product is not
 * touched by anything here: archiving never deletes media. One audit event; no title or key in it.
 */
export async function deleteProduct(db: DbOrTx, input: Actor & { productId: string }): Promise<{ storageKeys: string[]; imageCount: number; bytes: number }> {
  return inTransaction(db, async (tx) => {
    const [product] = await tx
      .select({ id: products.id, archivedAt: products.archivedAt, deletedAt: products.deletedAt })
      .from(products)
      .where(and(eq(products.id, input.productId), eq(products.workspaceId, input.workspaceId)))
      .for('update')
    if (!product || product.deletedAt !== null) throw new ProductError('not_found')
    const live = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from ${listings} where ${listings.productId} = ${input.productId} and ${listings.workspaceId} = ${input.workspaceId}
          and (${listings.desiredState} = 'active' or ${listings.observedState} = 'active' or ${listings.operationState} <> 'idle')`,
    )
    if ((live.rows[0]?.n ?? 0) > 0) throw new ProductError('product_listed')
    const images = await listProductImages(tx, input.workspaceId, input.productId)
    const storageKeys: string[] = []
    let bytes = 0
    for (const image of images) {
      storageKeys.push(image.storageKey)
      bytes += image.bytes
      // Stryker disable next-line ConditionalExpression: the column is a validated array; for any other value the loop would find no keys anyway
      if (Array.isArray(image.variants)) for (const v of image.variants as Array<{ key?: unknown }>) if (typeof v.key === 'string') storageKeys.push(v.key)
    }
    if (images.length > 0) {
      // A Telegram file row points at its image (RESTRICT): detach it and mark it failed so a duplicate or late download job cannot bring the photo back.
      await tx
        .update(telegramFiles)
        .set({ productImageId: null, downloadState: 'failed', lastError: FILE_ERROR_IMAGE_DELETED, version: sql`${telegramFiles.version} + 1` })
        .where(and(eq(telegramFiles.workspaceId, input.workspaceId), sql`${telegramFiles.productImageId} in (select ${productImages.id} from ${productImages} where ${productImages.productId} = ${input.productId})`))
      try {
        await tx.transaction((sp) => sp.delete(productImages).where(and(eq(productImages.productId, input.productId), eq(productImages.workspaceId, input.workspaceId))))
      } catch (error) {
        if (isRestrictViolation(error)) throw new ProductError('image_in_use')
        throw error
      }
    }
    await tx
      .update(products)
      .set({ deletedAt: sql`now()` as never, archivedAt: product.archivedAt ?? (sql`now()` as never), version: sql`${products.version} + 1`, updatedAt: sql`now()` as never })
      .where(and(eq(products.id, input.productId), eq(products.workspaceId, input.workspaceId)))
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'user', userId: input.actorUserId }, source: input.source, correlationId: input.correlationId, action: 'product.delete',
      targetType: 'product', targetId: input.productId,
      change: { imageCount: images.length, videoCount: images.filter((i) => i.mediaKind === 'video').length, bytes, wasArchived: product.archivedAt !== null },
    })
    return { storageKeys, imageCount: images.length, bytes }
  })
}
