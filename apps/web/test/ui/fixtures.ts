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
  id, productId: 'p', position, isPrimary: position === 0, kind: 'image', mime: 'image/png', bytes: 2048, sha256: id, state: 'ready',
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

// ---- AI suggestion panel (task C05) ----
import type { SuggestionFieldDto, SuggestionPanelDto } from '../../src/server/suggestion-dto'

export const suggestionField = (field: SuggestionFieldDto['field'], over: Partial<SuggestionFieldDto> = {}): SuggestionFieldDto => ({
  field, status: 'same', current: null, suggested: null, after: null, added: [], changed: [], unknown: [], changedSince: false, note: null, ...over,
})

/** A ready suggestion: title adds, description stale, category replaces, condition unknown, keywords adds, attributes adds (one unknown). */
export const readyPanel = (over: Partial<SuggestionPanelDto> = {}): SuggestionPanelDto => ({
  ai: { enabled: true, reason: 'enabled' },
  productVersion: 3,
  suggestion: {
    generationId: '00000000-0000-4000-8000-0000000000aa', provider: 'fixture-provider', model: 'fixture-model', promptVersion: 'p1', createdAt: '2026-11-28T09:00:00.000Z',
    usage: { inputTokens: 1800, outputTokens: 420 }, cost: { micros: '12300', currency: 'EUR' },
    fields: [
      suggestionField('title', { status: 'adds', current: null, suggested: 'Brass candle holder, two arm', after: 'Brass candle holder, two arm' }),
      suggestionField('description', { status: 'stale', current: 'My own description', suggested: 'Two-arm brass candle holder with a round base.', after: 'Two-arm brass candle holder with a round base.', changedSince: true }),
      suggestionField('category', { status: 'replaces', current: 'Homeware', suggested: 'Candle holders', after: 'Candle holders' }),
      suggestionField('condition', { status: 'unavailable', current: 'Used', suggested: null, after: 'Used', note: 'The back of the base is not visible in the photos.' }),
      suggestionField('keywords', { status: 'adds', current: ['brass'], suggested: ['brass', 'candle', 'holder'], after: ['brass', 'candle', 'holder'], added: ['candle', 'holder'] }),
      suggestionField('attributes', { status: 'adds', current: {}, suggested: { Material: 'Brass' }, after: { Material: 'Brass' }, added: ['Material'], unknown: ['Year made'] }),
    ],
    defects: ['Light tarnish on the base'],
    verificationItems: ['Age', 'Whether it is solid brass'],
    appliedFields: [],
  },
  attempt: null, dismissedAt: null, requestedAt: null,
  regenerate: { allowed: false, reason: 'unchanged_input', lastCost: { micros: '12300', currency: 'EUR' } },
  ...over,
})

export const emptyPanel = (over: Partial<SuggestionPanelDto> = {}): SuggestionPanelDto => ({
  ai: { enabled: true, reason: 'enabled' }, productVersion: 3, suggestion: null, attempt: null, dismissedAt: null, requestedAt: null,
  regenerate: { allowed: true, reason: 'no_suggestion', lastCost: null }, ...over,
})

/** A stored video (task C09): ready as soon as the original is stored, no variants and no thumbnail. */
export const video = (id: string, position: number, over: Partial<ProductImageDto> = {}): ProductImageDto =>
  image(id, position, { kind: 'video', mime: 'video/mp4', isPrimary: false, variants: [], urls: { original: `/api/images/${id}/original` }, ...over })
