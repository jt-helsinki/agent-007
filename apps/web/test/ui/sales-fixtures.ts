// Fictional fixtures and a fake server layer for the Sales UI tests (never imported by production code).
import { vi } from 'vitest'
import type { SalesApi } from '../../src/lib/sales-api'
import type {
  AccountRefDto, ConflictDetailDto, ConflictListDto, ConflictRowDto, FigureDto, ManualSalePreviewDto, RecordManualSaleResultDto, RemovalDto, RestockPreviewDto, SaleDetailDto, SaleRowDto, SalesListDto,
} from '../../src/server/sales-dto'

export const sid = {
  acc: (n: number) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
  line: (n: number) => `40000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
  conflict: (n: number) => `50000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
  product: (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`,
}
export const eur = (minor: string) => ({ minor, currency: 'EUR' as const })
export const usd = (minor: string) => ({ minor, currency: 'USD' as const })
export const gbp = (minor: string) => ({ minor, currency: 'GBP' as const })
export const known = (amount: { minor: string; currency: 'EUR' | 'USD' | 'GBP' }): FigureDto => ({ status: 'known', amount })
export const unknownFigure: FigureDto = { status: 'unknown', amount: null }

export const harbour: AccountRefDto = { id: sid.acc(1), providerKey: 'alpha', displayName: 'Harbour Market' }
export const craft: AccountRefDto = { id: sid.acc(2), providerKey: 'beta', displayName: 'Craft Corner' }
export const manualAccount: AccountRefDto = { id: sid.acc(9), providerKey: 'manual', displayName: 'Manual sales' }

export const sale = (n: number, over: Partial<SaleRowDto> = {}): SaleRowDto => ({
  orderLineId: sid.line(n), orderId: `60000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`, orderedAt: '2026-11-20T10:30:00.000Z', account: harbour, manual: false, orderReference: `HM-100${n}`,
  sku: `P-${n}`, title: `Candle holder ${n}`, productId: sid.product(n), units: 1, unitPrice: eur('3500'), gross: eur('3500'), fees: known(eur('-250')), refunds: known(eur('0')), shipping: known(eur('400')), adjustments: known(eur('0')),
  net: known(eur('3250')), paymentState: 'paid', cancellationState: 'none', fulfilmentState: 'shipped', match: 'matched', conflict: { id: null, status: 'none' }, stock: { sold: 1, restocked: 0, restockable: 1 },
  syncState: 'none', hasOrderLevelFinance: false, actions: { canRestock: true, canAdjust: true, canResolveConflict: false }, ...over,
})

/** Several accounts, three currencies, an unknown fee (so an unknown net), an unmatched line, a manual sale and an open conflict. */
export const mixedSales = (): SaleRowDto[] => [
  sale(1),
  sale(2, { account: craft, orderReference: 'CC-2002', gross: usd('12000'), unitPrice: usd('12000'), fees: unknownFigure, net: unknownFigure, shipping: unknownFigure, refunds: known(usd('0')), adjustments: known(usd('0')), sku: 'P-2' }),
  sale(3, { orderReference: 'HM-1003', match: 'unmatched', productId: null, sku: null, title: null, stock: { sold: 0, restocked: 0, restockable: 0 }, actions: { canRestock: false, canAdjust: true, canResolveConflict: false } }),
  sale(4, { account: manualAccount, manual: true, orderReference: 'manual:3f2a9c1e-aaaa-4bbb-8ccc-123456789abc', gross: gbp('900'), unitPrice: gbp('900'), fees: unknownFigure, net: unknownFigure, shipping: unknownFigure, refunds: known(gbp('0')), adjustments: known(gbp('0')) }),
  sale(5, { orderReference: 'HM-1005', conflict: { id: sid.conflict(1), status: 'open' }, paymentState: 'partially_refunded', refunds: { status: 'incomplete', amount: eur('0') }, net: unknownFigure, syncState: 'in_progress', actions: { canRestock: true, canAdjust: true, canResolveConflict: true } }),
]

export const salesList = (items: SaleRowDto[], over: Partial<SalesListDto> = {}): SalesListDto => ({ items, total: items.length, page: 1, pageSize: 25, ...over })

export const removal = (over: Partial<RemovalDto> = {}): RemovalDto => ({
  listingId: '20000000-0000-4000-8000-000000000001', account: craft, desiredState: 'inactive', observedState: 'active', operationState: 'delisting', lastError: null, externalUrl: 'https://market.example/item/9', isSourceListing: false,
  intents: [{ intentId: 'i1', operationType: 'listing.delist', status: 'in_progress', code: null, attempts: 1, completedAt: null }], ...over,
})

export const detail = (row: SaleRowDto = sale(1), over: Partial<SaleDetailDto> = {}): SaleDetailDto => ({
  sale: row,
  order: { externalStatus: 'PAID', paidAt: '2026-11-20T10:35:00.000Z', buyerRef: 'buyer-ref-77', total: eur('3900'), externalUpdatedAt: '2026-11-20T11:00:00.000Z' },
  line: { externalLineId: 'L1', externalSku: 'MK-77', externalListingRef: 'EXT-1', category: 'Homeware', cost: eur('900') },
  product: { id: sid.product(1), sku: 'P-1', status: 'SOLD', onHand: 0, reserved: 0, archived: false },
  listing: { id: '20000000-0000-4000-8000-000000000002', externalUrl: 'https://market.example/item/1' },
  finance: [
    { id: 'f1', entryType: 'revenue', amount: eur('3500'), effectiveAt: '2026-11-20T10:30:00.000Z', source: 'orders.poll', completeness: 'complete', scope: 'line', reason: null },
    { id: 'f2', entryType: 'fee', amount: eur('-250'), effectiveAt: '2026-11-21T10:30:00.000Z', source: 'manual', completeness: 'complete', scope: 'line', reason: 'Fee from the statement' },
  ],
  movements: [{ id: 'm1', reason: 'sale', onHandDelta: -1, reservedDelta: 0, note: null, createdAt: '2026-11-20T10:30:00.000Z' }],
  removals: [removal()],
  restock: { sold: 1, restocked: 0, restockable: 1, republishRequiresApproval: true },
  conflictId: null,
  audit: [{ id: 'a1', occurredAt: '2026-11-20T10:30:01.000Z', actor: { type: 'system', name: null }, action: 'stock.sale_committed', change: { quantity: 1 } }],
  ...over,
})

export const restockPreview = (over: Partial<RestockPreviewDto> = {}): RestockPreviewDto => ({
  orderLineId: sid.line(1), sold: 1, restocked: 0, maxQuantity: 1, allowed: true, refusal: null, product: { id: sid.product(1), sku: 'P-1', status: 'SOLD', onHand: 0, reserved: 0 }, onHandAfter: 1, statusAfter: 'UNLISTED',
  statusHeldBack: null, liveListings: 0, republishRequiresApproval: true, ...over,
})

export const conflictRow = (n = 1, over: Partial<ConflictRowDto> = {}): ConflictRowDto => ({
  id: sid.conflict(n), status: 'open', version: 1, orderLineId: sid.line(5), orderId: '60000000-0000-4000-8000-000000000005', orderReference: 'HM-1005', orderedAt: '2026-11-22T09:00:00.000Z', account: harbour,
  productId: sid.product(1), sku: 'P-1', requestedQuantity: 2, allocatedQuantity: 1, unfulfilledQuantity: 1, resolutionNote: null, resolvedAt: null, createdAt: '2026-11-22T09:00:02.000Z', ...over,
})
export const conflictList = (items: ConflictRowDto[], over: Partial<ConflictListDto> = {}): ConflictListDto => ({ items, total: items.length, page: 1, pageSize: 25, ...over })
export const conflictDetail = (over: Partial<ConflictDetailDto> = {}, row: Partial<ConflictRowDto> = {}): ConflictDetailDto => ({
  conflict: conflictRow(1, row), resolutionKind: null, product: { id: sid.product(1), sku: 'P-1', status: 'SOLD', onHand: 0, reserved: 0, available: 0 },
  competingSales: [{ orderLineId: sid.line(1), orderId: 'o1', orderReference: 'CC-2001', account: craft, orderedAt: '2026-11-22T08:59:00.000Z', units: 1, committedAt: '2026-11-22T08:59:01.000Z' }],
  audit: [{ id: 'a2', occurredAt: '2026-11-22T09:00:02.000Z', actor: { type: 'system', name: null }, action: 'order.conflict_flagged', change: {} }], actions: { canResolve: true }, ...over,
})

export const previewDto = (over: Partial<ManualSalePreviewDto> = {}, stock: Partial<ManualSalePreviewDto['stock']> = {}): ManualSalePreviewDto => ({
  product: { id: sid.product(1), sku: 'P-1', title: 'Candle holder 1', status: 'LISTED', onHand: 1, reserved: 0, available: 1, currency: 'EUR' }, total: eur('3500'),
  stock: { outcome: 'committed', requested: 1, allocated: 1, unfulfilled: 0, after: { onHand: 0, reserved: 0, available: 0 }, becomesSold: true, exhausted: true, createsConflict: false, ...stock },
  delists: [{ listingId: 'l1', accountId: sid.acc(2), providerKey: 'beta', displayName: 'Craft Corner', decision: 'would_queue', blocks: [] }, { listingId: 'l2', accountId: sid.acc(1), providerKey: 'alpha', displayName: 'Harbour Market', decision: 'refused', blocks: ['remote_state_unknown'] }],
  quantityUpdates: [], currencyDiffersFromProduct: false, ...over,
})
export const recordedDto = (over: Partial<RecordManualSaleResultDto> = {}): RecordManualSaleResultDto => ({
  replayed: false, orderId: 'o9', orderLineId: sid.line(9), outcome: 'committed', allocated: 1, unfulfilled: 0, conflictId: null, becameSold: true, product: { onHand: 0, reserved: 0, available: 0, status: 'SOLD' },
  delists: [{ listingId: 'l1', accountId: sid.acc(2), decision: 'queued', blocks: [] }], quantitySynced: 0, ...over,
})

type Fake = { [K in keyof SalesApi]: ReturnType<typeof vi.fn> & SalesApi[K] }
/** A fake server layer: every call is a vi.fn with a sensible default the test overrides. */
export function fakeSalesApi(over: Partial<SalesApi> = {}): Fake {
  const api = {
    list: vi.fn(async () => salesList([])),
    detail: vi.fn(async () => detail()),
    conflicts: vi.fn(async () => conflictList([])),
    conflict: vi.fn(async () => conflictDetail()),
    accounts: vi.fn(async () => [
      { id: harbour.id, label: harbour.displayName, providerKey: 'alpha', providerName: 'Alpha Market' },
      { id: craft.id, label: craft.displayName, providerKey: 'beta', providerName: 'Beta Crafts' },
    ]),
    previewManualSale: vi.fn(async () => previewDto()),
    recordManualSale: vi.fn(async () => recordedDto()),
    recordAdjustment: vi.fn(async () => { throw new Error('internal_error') }),
    previewRestock: vi.fn(async () => restockPreview()),
    confirmRestock: vi.fn(async () => { throw new Error('internal_error') }),
    resolveConflict: vi.fn(async () => { throw new Error('internal_error') }),
    ...over,
  }
  return api as never
}
