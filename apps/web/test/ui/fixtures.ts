// Fictional fixtures for the UI tests only (never imported by production code).
import type { ProductAuditDto, ProductDto, ProductImageDto, ProductListItemDto } from '../../src/server/product-dto'

export const product = (over: Partial<ProductDto> = {}): ProductDto => ({
  id: '00000000-0000-4000-8000-000000000001', sku: 'P-1', originalTitle: 'Brass holder', title: null, description: null, keywords: ['brass'],
  category: 'Homeware', condition: 'Used', attributes: {}, cost: null, defaultPrice: { minor: '3500', currency: 'EUR' }, currency: 'EUR',
  location: null, onHand: 1, reserved: 0, available: 1, status: 'UNLISTED', reviewStatus: 'draft', archivedAt: null, version: 1,
  createdAt: '2026-11-28T10:00:00.000Z', updatedAt: '2026-11-28T10:00:00.000Z', ...over,
})

export const listItem = (n: number, over: Partial<ProductListItemDto> = {}): ProductListItemDto => {
  const { description: _d, attributes: _a, ...rest } = { ...product({ id: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`, sku: `P-${n}`, originalTitle: `Item ${n}` }), description: null, attributes: {} }
  return { ...rest, primaryImageId: null, imageCount: 0, ...over }
}

export const image = (id: string, position: number, over: Partial<ProductImageDto> = {}): ProductImageDto => ({
  id, productId: 'p', position, isPrimary: position === 0, mime: 'image/png', bytes: 2048, sha256: id, state: 'ready',
  variants: [], urls: { original: `/api/images/${id}/original`, 'thumb-320': `/api/images/${id}/thumb-320`, 'web-1600': `/api/images/${id}/web-1600` },
  createdAt: '2026-11-28T10:00:00.000Z', ...over,
})

export const audit = (): ProductAuditDto => ({
  items: [
    { id: 'a2', occurredAt: '2026-11-28T11:00:00.000Z', actor: { type: 'user', userId: 'u', name: 'Shop Owner' }, action: 'product.update', correlationId: null,
      change: { fields: { title: { from: null, to: 'Brass candle holder' } }, versionFrom: 1, versionTo: 2 } as never },
    { id: 'a1', occurredAt: '2026-11-28T10:00:00.000Z', actor: { type: 'user', userId: 'u', name: 'Shop Owner' }, action: 'product.create', correlationId: null,
      change: { sku: 'P-1', originalTitle: 'Brass holder', currency: 'EUR', initialStock: 1 } as never },
  ],
  total: 2, page: 1, pageSize: 25, pageCount: 1,
})
