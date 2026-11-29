// Wire shapes of the product server functions (docs/ui-data-contract.md). Pure: types and mappers only, no I/O. Money crosses the
// wire ONLY as `{ minor: "<decimal string>", currency }` (moneyToJSON), dates as ISO strings, so JSON never sees a bigint or a float.
import { money, moneyToJSON, type MoneyJson, type ProductStatus, type ReviewStatus } from '@marketplace/domain'
import type { AuditEntry, ImageVariant, ProductImageRow, ProductListItem, ProductRow } from '@marketplace/db'
import { parseImageVariants } from '@marketplace/db'

/** JSON-serialisable value (what Start's serialisation accepts for free-form data). */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

export type ProductDto = {
  id: string
  sku: string
  originalTitle: string
  /** The approved/edited title; null until set. */
  title: string | null
  description: string | null
  keywords: string[]
  category: string | null
  condition: string | null
  attributes: { [key: string]: Json }
  cost: MoneyJson | null
  defaultPrice: MoneyJson | null
  currency: string
  location: string | null
  onHand: number
  reserved: number
  /** onHand - reserved. */
  available: number
  status: ProductStatus
  reviewStatus: ReviewStatus
  archivedAt: string | null
  /** Counts CONTENT edits (incl. image add/delete/reorder/primary). Send it back as `expectedVersion`. */
  version: number
  createdAt: string
  updatedAt: string
}

/** A row of the products table: ProductDto without the long fields, plus the primary photo and the photo count. */
export type ProductListItemDto = Omit<ProductDto, 'description' | 'attributes'> & { primaryImageId: string | null; imageCount: number }

export type ImageVariantDto = Pick<ImageVariant, 'variant' | 'width' | 'height' | 'bytes' | 'mime'>

export type ProductImageDto = {
  id: string
  productId: string
  position: number
  isPrimary: boolean
  /** Task C09: `video` rows are an original only (no variants, no thumbnail); `image` rows have derivatives. */
  kind: 'image' | 'video'
  mime: string
  bytes: number
  sha256: string
  /**
   * READINESS RULE (single definition, docs/ui-data-contract.md): `ready` only when the row is `uploaded` AND has at least one valid
   * variant (a VIDEO is `ready` as soon as its original is stored: `uploaded`, no variants by design); `processing` while the original is stored and derivatives are not made yet (`pending`, or `uploaded` without variants);
   * `derivatives_failed`: the original is stored but thumbnails could not be made; show `urls.original`.
   */
  state: 'processing' | 'ready' | 'derivatives_failed'
  variants: ImageVariantDto[]
  /** Same-origin, cookie-authenticated GET urls. A missing variant (failed derivation) is not listed. */
  urls: { original: string } & Record<string, string>
  createdAt: string
}

export type ProductListDto = { items: ProductListItemDto[]; total: number; page: number; pageSize: number; pageCount: number }
export type ProductDetailDto = { product: ProductDto; images: ProductImageDto[] }
export type EditImpactDto = { kind: 'none' | 'state_only' | 'non_material' | 'material'; invalidatesApproval: boolean }
export type UpdateProductResultDto =
  | { ok: true; unchanged: boolean; product: ProductDto; changedFields: string[]; editImpact: EditImpactDto }
  | { ok: false; code: 'version_conflict'; latest: ProductDto }
export type ProductAuditEntryDto = {
  id: string
  occurredAt: string
  actor: { type: string; userId: string | null; name: string | null }
  /** For example `product.create`, `product.update`, `product.image.add`. */
  action: string
  /** Redacted JSON; for updates `{ fields: { <name>: { from, to } }, versionFrom, versionTo, editKind }`. */
  change: Json
  correlationId: string | null
}
export type ProductAuditDto = { items: ProductAuditEntryDto[]; total: number; page: number; pageSize: number; pageCount: number }

const iso = (date: Date) => date.toISOString()
const moneyDto = (minor: bigint | null, currency: string): MoneyJson | null => (minor === null ? null : moneyToJSON(money(minor, currency)))

export function toListItemDto(row: ProductListItem): ProductListItemDto {
  return {
    id: row.id, sku: row.sku, originalTitle: row.originalTitle, title: row.title, keywords: row.keywords, category: row.category,
    condition: row.condition, cost: moneyDto(row.costMinor, row.currency), defaultPrice: moneyDto(row.defaultPriceMinor, row.currency),
    currency: row.currency, location: row.location, onHand: row.onHand, reserved: row.reserved, available: row.onHand - row.reserved,
    status: row.status, reviewStatus: row.reviewStatus as ReviewStatus, archivedAt: row.archivedAt ? iso(row.archivedAt) : null,
    version: row.version, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), primaryImageId: row.primaryImageId, imageCount: row.imageCount,
  }
}

export function toProductDto(row: ProductRow): ProductDto {
  const { primaryImageId: _p, imageCount: _c, ...rest } = { ...toListItemDto({ ...row, primaryImageId: null, imageCount: 0 }) }
  return { ...rest, description: row.description, attributes: row.attributes as { [key: string]: Json } }
}

export const imageUrl = (imageId: string, variant: string) => `/api/images/${imageId}/${variant}`

export function toImageDto(row: ProductImageRow): ProductImageDto {
  const variants = parseImageVariants(row.variants)
  return {
    id: row.id, productId: row.productId, position: row.position, isPrimary: row.isPrimary, kind: row.mediaKind === 'video' ? 'video' : 'image',
    mime: row.mime, bytes: row.bytes, sha256: row.sha256,
    state: row.mediaKind === 'video'
      ? (row.uploadState === 'uploaded' ? 'ready' : 'processing')
      : row.uploadState === 'failed' ? 'derivatives_failed' : row.uploadState === 'uploaded' && variants.length > 0 ? 'ready' : 'processing',
    variants: variants.map(({ variant, width, height, bytes, mime }) => ({ variant, width, height, bytes, mime })),
    urls: { original: imageUrl(row.id, 'original'), ...Object.fromEntries(variants.map((v) => [v.variant, imageUrl(row.id, v.variant)])) },
    createdAt: iso(row.createdAt),
  }
}

export function toAuditDto(entry: AuditEntry): ProductAuditEntryDto {
  return {
    id: entry.id, occurredAt: iso(entry.occurredAt), actor: { type: entry.actorType, userId: entry.actorUserId, name: entry.actorName },
    action: entry.action, change: entry.change as Json, correlationId: entry.correlationId,
  }
}

export const pageCount = (total: number, pageSize: number) => Math.max(1, Math.ceil(total / pageSize))
