// Order ingestion rules (task S01, docs/architecture.md section 6 and 7, requirements R17 to R20, R24, N12). Pure and deterministic: no I/O, no clock,
// no randomness. The database layer (`packages/db/src/order-ingestion.ts`, `order-sync.ts`) and the worker poller only APPLY these decisions.
//
// What lives here: (1) the ORDERING of the three status dimensions, so events that arrive out of order cannot corrupt a stored order; (2) the sale
// gate (which stored orders may take stock); (3) the finance entries an order implies; (4) the shape and arithmetic of the durable poll cursor.
import { eventDedupKey } from './idempotency.ts'
import { saleEligibility } from './sales.ts'
import type { CANCELLATION_STATES, FULFILMENT_STATES, PAYMENT_STATES } from './values.ts'

type PaymentState = (typeof PAYMENT_STATES)[number]
type CancellationState = (typeof CANCELLATION_STATES)[number]
type FulfilmentState = (typeof FULFILMENT_STATES)[number]

/** The provider-neutral order as ingestion takes it. The marketplace contract's `NormalizedOrder` (packages/integrations) is assignable to this. */
export type IngestOrder = {
  readonly externalOrderId: string
  readonly payment: PaymentState
  readonly cancellation: CancellationState
  readonly fulfilment: FulfilmentState
  readonly placedAt: string
  readonly paidAt: string | null
  readonly updatedAt: string
  readonly total: { readonly minor: string; readonly currency: string }
  readonly lines: readonly {
    readonly externalLineId: string
    readonly externalListingId: string | null
    readonly sku: string | null
    readonly title: string
    readonly quantity: number
    readonly unitPrice: { readonly minor: string; readonly currency: string }
  }[]
  readonly buyer: { readonly ref: string | null }
}

// ---------------------------------------------------------------------------------------------------------------------------------- status ordering

/**
 * Forward-only ranks. A dimension only ever moves to a HIGHER rank, so a late or repeated event cannot undo a later fact:
 *  - payment: pending < failed < paid < partially_refunded < refunded (a failure that arrives after a payment is ignored; a payment after a failure wins);
 *  - cancellation: none < requested < cancelled (cancelled is terminal);
 *  - fulfilment: unfulfilled < shipped < delivered < returned.
 */
export const PAYMENT_RANK: Readonly<Record<PaymentState, number>> = { pending: 0, failed: 1, paid: 2, partially_refunded: 3, refunded: 4 }
export const CANCELLATION_RANK: Readonly<Record<CancellationState, number>> = { none: 0, requested: 1, cancelled: 2 }
export const FULFILMENT_RANK: Readonly<Record<FulfilmentState, number>> = { unfulfilled: 0, shipped: 1, delivered: 2, returned: 3 }

export type OrderFacts = {
  readonly payment: PaymentState
  readonly cancellation: CancellationState
  readonly fulfilment: FulfilmentState
  /** The provider's last-modified instant, ms since the epoch; null when nothing is stored yet. */
  readonly updatedAtMs: number | null
  /** Set once: the first paid instant seen. */
  readonly paidAtMs: number | null
}

export type MergedOrder = {
  readonly next: OrderFacts
  /** The incoming version is OLDER than what is stored: nothing at all was applied. */
  readonly stale: boolean
  /** Something in `next` differs from `stored`. */
  readonly changed: boolean
}

const higher = <T extends string>(rank: Readonly<Record<T, number>>, a: T, b: T): T => (rank[b] > rank[a] ? b : a)

/**
 * Merges an incoming order version into the stored facts (`stored` null: first sight). An incoming version older than the stored one is ignored
 * as a whole (`stale`); otherwise every dimension moves forward only (see the ranks), `paidAt` is kept once set, and the modification instant
 * only grows. Equal timestamps are merged, never ignored (providers stamp several changes with one second).
 */
export function mergeOrderFacts(stored: OrderFacts | null, incoming: OrderFacts): MergedOrder {
  if (stored === null) return { next: incoming, stale: false, changed: true }
  if (stored.updatedAtMs !== null && incoming.updatedAtMs !== null && incoming.updatedAtMs < stored.updatedAtMs) return { next: stored, stale: true, changed: false }
  const next: OrderFacts = {
    payment: higher(PAYMENT_RANK, stored.payment, incoming.payment),
    cancellation: higher(CANCELLATION_RANK, stored.cancellation, incoming.cancellation),
    fulfilment: higher(FULFILMENT_RANK, stored.fulfilment, incoming.fulfilment),
    updatedAtMs: stored.updatedAtMs === null ? incoming.updatedAtMs : incoming.updatedAtMs === null ? stored.updatedAtMs : Math.max(stored.updatedAtMs, incoming.updatedAtMs),
    paidAtMs: stored.paidAtMs ?? incoming.paidAtMs,
  }
  const changed = next.payment !== stored.payment || next.cancellation !== stored.cancellation || next.fulfilment !== stored.fulfilment || next.updatedAtMs !== stored.updatedAtMs || next.paidAtMs !== stored.paidAtMs
  return { next, stale: false, changed }
}

// -------------------------------------------------------------------------------------------------------------------------------------- sale gate

/**
 * May this STORED order's matched lines take stock? S02's `saleEligibility` is the floor (cancelled, failed and fully refunded orders never do); on
 * top of it ingestion requires a verified payment: `paid`, or `partially_refunded` (money was taken, part went back). A `pending` order does not
 * commit: nothing in the contract says a marketplace commits before payment, and a pending order that never pays must not hold a unit. A cancellation
 * only REQUESTED is not a cancellation. Cancelling or refunding AFTER the sale committed changes status and finance only and restocks nothing
 * (restock is the explicit `restockSale`, R20).
 */
export function ordersCommitStock(order: { readonly payment: PaymentState | string; readonly cancellation: CancellationState | string }): boolean {
  return (order.payment === 'paid' || order.payment === 'partially_refunded') && saleEligibility({ paymentState: order.payment, cancellationState: order.cancellation }).ok
}

// -------------------------------------------------------------------------------------------------------------------------------- events and finance

export const ORDER_EVENT_SOURCE = 'orders.poll'
export const FINANCE_SOURCE = 'orders.poll'

/** `incoming_events.event_key` of one VERSION of an order: the same version delivered twice (a poll overlap, a duplicate delivery) is one event. */
export const orderEventKey = (order: Pick<IngestOrder, 'externalOrderId' | 'updatedAt'>): string =>
  eventDedupKey({ kind: 'order', externalId: order.externalOrderId, externalVersion: order.updatedAt })

/**
 * The payload kept in `incoming_events`: ids, statuses, instants and amounts only. No title, no buyer reference, no country (R24, N12). The shape is
 * fixed so a later webhook can store the same thing.
 */
export function orderEventPayload(order: IngestOrder): Record<string, unknown> {
  return {
    v: 1,
    externalOrderId: order.externalOrderId,
    payment: order.payment,
    cancellation: order.cancellation,
    fulfilment: order.fulfilment,
    placedAt: order.placedAt,
    paidAt: order.paidAt,
    updatedAt: order.updatedAt,
    total: { minor: order.total.minor, currency: order.total.currency },
    lines: order.lines.map((l) => ({ externalLineId: l.externalLineId, externalListingId: l.externalListingId, sku: l.sku, quantity: l.quantity, unitPrice: { minor: l.unitPrice.minor, currency: l.unitPrice.currency } })),
  }
}

export type FinanceEntrySpec = {
  readonly entryType: 'revenue' | 'refund'
  /** Signed exact amount in minor units (revenue positive, refund negative). */
  readonly amountMinor: bigint
  readonly currency: string
  readonly effectiveAtMs: number
  /** Dedup reference (unique with workspace, account and source): a repeat inserts nothing. */
  readonly sourceRef: string
  readonly completeness: 'complete' | 'incomplete'
  /** The external line the entry belongs to; null: the whole order. */
  readonly externalLineId: string | null
}

/**
 * The finance entries a MERGED order implies. The marketplace contract (M01) carries order total and line prices only: no fee, tax or shipping
 * amounts, so none is invented here (they arrive with a provider's financial feed, E02/E04).
 *  - revenue: one entry per line (unit price times quantity) once the order is paid (paid, partially or fully refunded), at the paid instant;
 *  - refund: a FULL refund is one entry of minus the order total; a PARTIAL refund has no amount in the contract, so one entry of 0 marked
 *    `incomplete` records that it happened (N14: missing figures are marked, never guessed).
 * Entries are append-only; the stable `sourceRef` makes every call after the first a no-op.
 */
export function financeEntriesFor(order: IngestOrder, merged: Pick<OrderFacts, 'payment' | 'paidAtMs' | 'updatedAtMs'>): FinanceEntrySpec[] {
  const out: FinanceEntrySpec[] = []
  const paid = merged.payment === 'paid' || merged.payment === 'partially_refunded' || merged.payment === 'refunded'
  if (paid && merged.paidAtMs !== null) {
    for (const l of order.lines) {
      out.push({
        entryType: 'revenue', amountMinor: BigInt(l.unitPrice.minor) * BigInt(l.quantity), currency: l.unitPrice.currency, effectiveAtMs: merged.paidAtMs,
        sourceRef: `rev:${order.externalOrderId}:${l.externalLineId}`, completeness: 'complete', externalLineId: l.externalLineId,
      })
    }
  }
  const at = merged.updatedAtMs ?? merged.paidAtMs
  if (at !== null) {
    if (merged.payment === 'refunded') {
      out.push({ entryType: 'refund', amountMinor: -BigInt(order.total.minor), currency: order.total.currency, effectiveAtMs: at, sourceRef: `refund:${order.externalOrderId}:full`, completeness: 'complete', externalLineId: null })
    } else if (merged.payment === 'partially_refunded') {
      out.push({ entryType: 'refund', amountMinor: 0n, currency: order.total.currency, effectiveAtMs: at, sourceRef: `refund:${order.externalOrderId}:partial`, completeness: 'incomplete', externalLineId: null })
    }
  }
  return out
}

// ----------------------------------------------------------------------------------------------------------------------------------- poll cursor

export const ORDERS_CURSOR_TYPE = 'orders.poll'
export const DEFAULT_OVERLAP_SECONDS = 600
export const DEFAULT_POLL_INTERVAL_SECONDS = 120
export const MIN_POLL_INTERVAL_SECONDS = 30
export const MAX_POLL_INTERVAL_SECONDS = 3600
export const DEFAULT_PAGES_PER_RUN = 10
export const POLL_LEASE_MS = 5 * 60_000

/**
 * The durable state in `sync_cursors.cursor_value` (JSON text, `v: 1`):
 *  - `watermark`: the newest provider modification instant of a COMPLETE scan; the next scan starts `overlap_seconds` before it;
 *  - `scan`: a scan in progress (`since` it started from, the provider's page `cursor` to continue with, the newest `max` instant persisted so far);
 *  - `claim`: the poller that holds the account (lease), so two pollers never run one account at once.
 * Every write of this state happens AFTER the page it describes is stored.
 */
export type OrdersCursorState = {
  readonly watermark: string | null
  readonly scan: { readonly since: string | null; readonly cursor: string | null; readonly max: string | null } | null
  readonly claim: { readonly token: string; readonly at: string } | null
}
export const EMPTY_CURSOR_STATE: OrdersCursorState = { watermark: null, scan: null, claim: null }

const isIso = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v))
const isNullOr = <T>(v: unknown, test: (x: unknown) => x is T): v is T | null => v === null || test(v)
const isShortText = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 1024

/** Parses stored cursor text; anything malformed is an EMPTY state (a full re-scan from the connection time: never a skip). */
export function parseCursorState(text: string | null | undefined): OrdersCursorState {
  if (!text) return EMPTY_CURSOR_STATE
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return EMPTY_CURSOR_STATE
  }
  if (typeof raw !== 'object' || raw === null || (raw as { v?: unknown }).v !== 1) return EMPTY_CURSOR_STATE
  const o = raw as Record<string, unknown>
  const watermark = isNullOr(o.watermark ?? null, isIso) ? ((o.watermark as string | null | undefined) ?? null) : null
  let scan: OrdersCursorState['scan'] = null
  if (typeof o.scan === 'object' && o.scan !== null) {
    const s = o.scan as Record<string, unknown>
    if (isNullOr(s.since ?? null, isIso) && isNullOr(s.cursor ?? null, isShortText) && isNullOr(s.max ?? null, isIso)) {
      scan = { since: (s.since as string | null | undefined) ?? null, cursor: (s.cursor as string | null | undefined) ?? null, max: (s.max as string | null | undefined) ?? null }
    }
  }
  let claim: OrdersCursorState['claim'] = null
  if (typeof o.claim === 'object' && o.claim !== null) {
    const c = o.claim as Record<string, unknown>
    if (typeof c.token === 'string' && c.token.length > 0 && c.token.length <= 64 && isIso(c.at)) claim = { token: c.token, at: c.at }
  }
  return { watermark, scan, claim }
}

export const serializeCursorState = (state: OrdersCursorState): string => JSON.stringify({ v: 1, watermark: state.watermark, scan: state.scan, claim: state.claim })

/**
 * Where a NEW scan starts: `overlapSeconds` before the watermark (re-reading the last N minutes is what makes a late-appearing order visible), or,
 * before any scan completed, `overlapSeconds` before the connection time (older orders were never ours to count), or null (everything the provider
 * has) when neither is known. Returns an ISO instant or null.
 */
export function scanStart(input: { readonly watermark: string | null; readonly connectedAt: Date | null; readonly overlapSeconds: number }): string | null {
  const base = input.watermark !== null ? Date.parse(input.watermark) : input.connectedAt !== null ? input.connectedAt.getTime() : null
  if (base === null) return null
  return new Date(base - Math.max(0, input.overlapSeconds) * 1000).toISOString()
}

/** The later of two ISO instants (either may be null). */
export const laterInstant = (a: string | null, b: string | null): string | null => (a === null ? b : b === null ? a : Date.parse(b) > Date.parse(a) ? b : a)

/** Is a poll claim still held at `nowMs`? */
export const claimHeld = (claim: OrdersCursorState['claim'], nowMs: number, leaseMs: number = POLL_LEASE_MS): boolean => claim !== null && nowMs - Date.parse(claim.at) < leaseMs

/** The poll interval from a stored setting value: an integer within bounds, else the default. */
export function pollIntervalSeconds(value: unknown): number {
  const n = typeof value === 'object' && value !== null ? (value as { intervalSeconds?: unknown }).intervalSeconds : undefined
  return typeof n === 'number' && Number.isInteger(n) && n >= MIN_POLL_INTERVAL_SECONDS && n <= MAX_POLL_INTERVAL_SECONDS ? n : DEFAULT_POLL_INTERVAL_SECONDS
}
