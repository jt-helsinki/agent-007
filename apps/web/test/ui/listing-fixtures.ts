// Fictional fixtures and a fake server layer for the Listings UI tests (never imported by production code).
import { vi } from 'vitest'
import type { CellActionDto, CellDto, AccountColumnDto, ChannelDto, ChannelFieldDto, CommandTargetResultDto, BatchResultsDto, FlatListingsDto, ListingMatrixDto, MatrixRowDto } from '../../src/server/listing-dto'
import type { ListingsApi } from '../../src/lib/listings-api'
import { listItem, product } from './fixtures'
import { CHANNEL_FIELDS, type CellState } from '@marketplace/domain'

export const ids = {
  acc: (n: number) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
  listing: (p: number, a: number) => `20000000-0000-4000-8000-00000000${String(p).padStart(2, '0')}${String(a).padStart(2, '0')}`,
  batch: '30000000-0000-4000-8000-000000000001',
}

export const column = (n: number, over: Partial<AccountColumnDto> = {}): AccountColumnDto => ({
  id: ids.acc(n), providerKey: `provider_${n}`, displayName: `Account ${n}`, region: null, environment: 'production', health: 'healthy', enabled: true, lastSyncAt: null,
  provider: { known: true, name: `Provider ${n}`, version: '1.0.0', operations: ['listing.create', 'listing.update', 'listing.end'], modes: ['fixed_price'], requiresCategory: false, requiresCondition: false, policyKinds: [], nativeIdempotency: true, inventoryUpdate: true, limits: { titleMaxLength: 80, descriptionMaxLength: 4000, quantityMin: 1, quantityMax: 100, currencies: ['EUR'], imagesMax: 12 } },
  requiredFields: [], supports: { publish: true, update: true, delist: true }, ...over,
})

const act = (action: CellActionDto['action'], allowed: boolean, reasons: string[] = [], extra: Partial<CellActionDto> = {}): CellActionDto => ({ action, allowed, reasons, ...extra })

/** A prepared listing with the given state; actions follow a typical server answer for it. */
export const cell = (p: number, a: number, state: CellState, over: Partial<CellDto> = {}): CellDto => {
  const base: CellDto = {
    productId: `00000000-0000-4000-8000-0000000000${String(p).padStart(2, '0')}`, accountId: ids.acc(a), listingId: ids.listing(p, a), listingVersion: 3, state,
    desiredState: 'active', desiredDiffers: false, observedState: 'active', operationState: 'idle', drift: false, driftDifferenceId: null, lastError: null, lastObservedAt: '2026-11-30T09:00:00.000Z',
    price: { minor: '3500', currency: 'EUR' }, priceOverridden: false, quantity: { offered: 1, observed: 1 }, externalListingId: null, externalUrl: null, publishedAt: null, overriddenFields: [],
    approval: { status: 'valid', revisionId: 'r1', revisionNumber: 2, approvedAt: '2026-11-29T09:00:00.000Z', productVersion: 1, currentPayloadHash: 'a'.repeat(64), isPublished: false },
    validation: { ok: true, approvable: true, errorCount: 0, warningCount: 0, requiredFields: [], issues: [] }, lastIntent: null,
    actions: [act('prepare', false, ['already_prepared']), act('validate', true), act('approve', false, ['approval_current']), act('publish', true), act('update', false, ['not_active']), act('delist', false, ['not_active']), act('retry', false, ['nothing_failed']), act('open', false, ['no_external_url'])],
  }
  return { ...base, ...over }
}
/** Never prepared: the server sends only `prepare`. */
export const unpreparedCell = (p: number, a: number): CellDto => cell(p, a, 'not_listed', {
  listingId: null, listingVersion: null, desiredState: null, observedState: null, operationState: null, lastObservedAt: null, price: null, quantity: { offered: 1, observed: null },
  approval: { status: 'none', revisionId: null, revisionNumber: null, approvedAt: null, productVersion: null, currentPayloadHash: 'b'.repeat(64), isPublished: false },
  actions: [act('prepare', true), act('validate', false, ['not_prepared']), act('approve', false, ['not_prepared']), act('publish', false, ['not_prepared']), act('update', false, ['not_prepared']), act('delist', false, ['not_prepared']), act('retry', false, ['not_prepared']), act('open', false, ['not_prepared'])],
})
export const activeCell = (p: number, a: number, over: Partial<CellDto> = {}) => cell(p, a, 'active', {
  externalListingId: 'EXT-1', externalUrl: 'https://market.example/item/1', observedState: 'active',
  actions: [act('prepare', false, ['already_prepared']), act('validate', true), act('approve', false, ['approval_current']), act('publish', false, ['already_active']), act('update', false, ['revision_already_published']), act('delist', true), act('retry', false, ['nothing_failed']), act('open', true)], ...over,
})

export const row = (p: number, cells: CellDto[]): MatrixRowDto => ({ product: listItem(p, { title: `Candle holder ${p}` }), cells })

export const matrix = (columns: AccountColumnDto[], rows: MatrixRowDto[], over: Partial<ListingMatrixDto> = {}): ListingMatrixDto => ({
  columns, rows, total: rows.length, page: 1, pageSize: 25, pageCount: 1, flatSuggested: false, hiddenLiveListings: 0, ...over,
})
export const flatOf = (items: FlatListingsDto['items'], over: Partial<FlatListingsDto> = {}): FlatListingsDto => ({ items, total: items.length, page: 1, pageSize: 25, pageCount: 1, ...over })

const field = (name: ChannelFieldDto['field'], over: Partial<ChannelFieldDto> = {}): ChannelFieldDto => ({ field: name, inherited: null, override: null, effective: null, overridden: false, ...over })
export const channelDto = (c: CellDto, over: Partial<ChannelDto> = {}): ChannelDto => ({
  listing: { id: c.listingId ?? ids.listing(1, 1), version: c.listingVersion ?? 3, productId: c.productId, accountId: c.accountId },
  product: product(), account: column(1), cell: c,
  fields: CHANNEL_FIELDS.map((f) => {
    if (f === 'title') return field(f, { inherited: 'Brass holder', effective: 'Brass holder' })
    if (f === 'description') return field(f, { inherited: 'Plain description', effective: 'Plain description' })
    if (f === 'price') return field(f, { inherited: { minor: '3500', currency: 'EUR' }, effective: { minor: '3500', currency: 'EUR' } })
    if (f === 'category') return field(f, { inherited: 'Homeware', effective: 'Homeware' })
    if (f === 'keywords') return field(f, { inherited: ['brass'], effective: ['brass'] })
    if (f === 'attributes') return field(f, { inherited: {}, effective: {} })
    return field(f)
  }),
  otherOverrideKeys: [], shippingProfiles: [], revisions: [], ...over,
})

export const result = (c: CellDto, decision: CommandTargetResultDto['decision'], blocks: CommandTargetResultDto['blocks'] = [], action: CommandTargetResultDto['action'] = 'create'): CommandTargetResultDto => ({
  listingId: c.listingId ?? '', productId: c.productId, accountId: c.accountId, decision, action: decision === 'refused' ? null : action, blocks, revisionId: null, intentId: decision === 'refused' ? null : `i-${c.listingId}`,
})

export const batch = (items: BatchResultsDto['items'], done: boolean): BatchResultsDto => {
  const counts: Record<string, number> = {}
  for (const i of items) counts[i.status] = (counts[i.status] ?? 0) + 1
  return { batchId: ids.batch, items, counts, done }
}

/** A fake server layer: every call is a vi.fn with a sensible default the test overrides. */
export function fakeApi(over: Partial<ListingsApi> = {}): { [K in keyof ListingsApi]: ReturnType<typeof vi.fn> & ListingsApi[K] } {
  const api = {
    matrix: vi.fn(async () => matrix([], [])),
    flat: vi.fn(async () => flatOf([])),
    channel: vi.fn(async () => { throw new Error('not_found') }),
    revision: vi.fn(async () => { throw new Error('not_found') }),
    prepare: vi.fn(async () => ({ results: [] })),
    updateOverrides: vi.fn(async () => { throw new Error('internal_error') }),
    validate: vi.fn(async () => ({ items: [] })),
    approve: vi.fn(async () => ({ results: [] })),
    preview: vi.fn(async () => ({ results: [] })),
    request: vi.fn(async () => ({ batchId: ids.batch, results: [] })),
    batch: vi.fn(async () => batch([], true)),
    ...over,
  }
  return api as never
}
