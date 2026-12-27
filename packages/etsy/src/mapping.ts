// Pure mapping between Etsy's shapes and the contract's (task E04): money, listing state, revision, receipts to orders, the create marker.
// Money is exact: Etsy answers `{ amount, divisor, currency_code }` and takes a decimal number in major units; everything here goes through
// bigint, never a float multiplication. An amount that does not fit the currency's minor unit is refused, never rounded.
import { createHash } from 'node:crypto'
import { currencyExponent, isCurrency, type Currency } from '@marketplace/domain'
import { canonicalJson } from '@marketplace/domain'
import type { MoneyWire, NormalizedOrder, RemoteListing } from '@marketplace/integrations'
import type { EtsyListing, EtsyMoney, EtsyReceipt } from './wire.ts'

export class MappingError extends Error {
  // A plain field, not a constructor parameter property: the worker compiles this package with `erasableSyntaxOnly` (Node strips the types itself).
  readonly code: 'money_precision' | 'currency_unsupported' | 'order_unmappable' | 'listing_unmappable'
  constructor(code: 'money_precision' | 'currency_unsupported' | 'order_unmappable' | 'listing_unmappable') {
    super(code)
    this.code = code
    this.name = 'MappingError'
  }
}

/** Etsy money to the contract's wire money. */
export function moneyFromEtsy(value: EtsyMoney): MoneyWire {
  const currency = value.currency_code.toUpperCase()
  if (!isCurrency(currency)) throw new MappingError('currency_unsupported')
  const exponent = currencyExponent(currency)
  const scaled = BigInt(value.amount) * 10n ** BigInt(exponent)
  const divisor = BigInt(value.divisor)
  if (scaled % divisor !== 0n) throw new MappingError('money_precision')
  return { minor: (scaled / divisor).toString(), currency: currency as Currency }
}

/** Contract money to the decimal number Etsy's create and inventory bodies take ("19.99"; JPY "500"). A string: it is formatted, not computed. */
export function decimalOf(value: MoneyWire): string {
  const exponent = currencyExponent(value.currency)
  const negative = value.minor.startsWith('-')
  const digits = (negative ? value.minor.slice(1) : value.minor).padStart(exponent + 1, '0')
  const whole = digits.slice(0, digits.length - exponent)
  const fraction = digits.slice(digits.length - exponent)
  return `${negative ? '-' : ''}${whole}${exponent === 0 ? '' : `.${fraction}`}`
}

/** The inventory PUT takes `price` as a JSON number; the shortest round trip of a currency decimal is exact for every realistic price. */
export const priceNumber = (value: MoneyWire): number => Number(decimalOf(value))

const iso = (epochSeconds: number | null | undefined): string | null => (epochSeconds === null || epochSeconds === undefined ? null : new Date(epochSeconds * 1000).toISOString())

/** Decision #134: `expired` reads as ended (inactive), `removed` as unknown (never relistable), anything unlisted as unknown. */
export function observedState(state: string): RemoteListing['state'] {
  switch (state) {
    case 'active': return 'active'
    case 'draft': return 'draft'
    case 'inactive': return 'inactive'
    case 'expired': return 'inactive'
    case 'sold_out': return 'sold'
    default: return 'unknown'
  }
}

const sha = (text: string, length: number): string => createHash('sha256').update(text).digest('hex').slice(0, length)

/**
 * The opaque revision of a listing: a hash of everything a write or the owner on etsy.com can change and that the listing answer shows.
 * Etsy has no ETag and no documented rule that an inventory write moves `updated_timestamp`, so price and quantity are part of it.
 */
export function revisionOf(listing: EtsyListing): string {
  return `e1-${sha(canonicalJson([
    listing.state, listing.title ?? null, listing.description ?? null, listing.quantity ?? null,
    listing.price ? [listing.price.amount, listing.price.divisor, listing.price.currency_code] : null,
    listing.taxonomy_id ?? null, listing.shipping_profile_id ?? null, listing.return_policy_id ?? null, listing.readiness_state_id ?? null,
    listing.who_made ?? null, listing.when_made ?? null, listing.is_supply ?? null, [...(listing.tags ?? [])].sort(), [...(listing.materials ?? [])].sort(),
    listing.updated_timestamp ?? listing.last_modified_timestamp ?? null,
  ] as never), 24)}`
}

export function listingFromEtsy(listing: EtsyListing, observedAt: Date): RemoteListing {
  const state = observedState(listing.state)
  const url = listing.url && /^https:\/\/([a-z0-9-]+\.)*etsy\.com\//i.test(listing.url) ? listing.url.slice(0, 2000) : null
  return {
    ref: { listingId: String(listing.listing_id), offerId: null },
    state,
    remoteRevision: revisionOf(listing),
    url,
    title: listing.title ? listing.title.slice(0, 500) : null,
    price: listing.price ? moneyFromEtsy(listing.price) : null,
    quantity: listing.quantity === null || listing.quantity === undefined ? null : Math.max(0, listing.quantity),
    categoryId: listing.taxonomy_id === null || listing.taxonomy_id === undefined ? null : String(listing.taxonomy_id),
    // Etsy documents no publication time; `state_timestamp` is the time of the last state change, so it dates an end, never a publication.
    publishedAt: null,
    endedAt: state === 'inactive' || state === 'sold' ? iso(listing.state_timestamp) : null,
    observedAt: observedAt.toISOString(),
  }
}

/** The marker that makes an interrupted create findable (decision #135): letters and digits only (Etsy's `materials` rule), derived from the idempotency key. */
export const markerOf = (idempotencyKey: string): string => `mm${sha(`marketplace-manager:create:${idempotencyKey}`, 20)}`

/** SKU of the single product of a listing's inventory, when the listing answer carries `skus`. */
export const hasSku = (listing: EtsyListing, sku: string): boolean => (listing.skus ?? []).includes(sku)

// ---- receipts ----------------------------------------------------------------------------------------------------------------------

const money = (value: EtsyMoney): MoneyWire => moneyFromEtsy(value)

/** Opaque, stable buyer reference: a hash of the numeric buyer id (no name, address or email ever enters the contract). It is a pseudonym, not anonymous: Etsy ids are guessable integers, so the id can be recovered by enumeration; keep it out of anything shown outside the app. */
export const buyerRef = (buyerUserId: number | null | undefined): string | null => (buyerUserId === null || buyerUserId === undefined ? null : `b${sha(`etsy-buyer:${buyerUserId}`, 16)}`)

/**
 * Receipt to order. Status mapping (documented values of `ShopReceipt.status`; E05 pins each with a sanitised fixture):
 *  - payment: `fully refunded` refunded, `partially refunded` partially_refunded, otherwise paid when `is_paid` else pending;
 *  - cancellation: `canceled` cancelled, otherwise none; a cancelled order is NOT assumed refunded (no refund record, no claim);
 *  - fulfilment: shipped when `is_shipped` or status `completed`, otherwise unfulfilled (the receipt has no delivered flag).
 * `paidAt` is the latest transaction `paid_timestamp`; the receipt itself has none, so a paid receipt without one falls back to its creation
 * time (a sale must never be dropped for want of a timestamp). A receipt with no transaction, or a line without a positive quantity, cannot be
 * an order: refused (the page fails), never skipped.
 */
export function orderFromReceipt(receipt: EtsyReceipt): NormalizedOrder {
  const created = receipt.created_timestamp ?? receipt.create_timestamp
  const updated = receipt.updated_timestamp ?? receipt.update_timestamp ?? created
  if (created === null || created === undefined || updated === null || updated === undefined || receipt.transactions.length === 0) throw new MappingError('order_unmappable')
  // A line without a positive quantity cannot move stock: refused rather than read as one unit.
  if (receipt.transactions.some((t) => t.quantity < 1)) throw new MappingError('order_unmappable')
  const payment: NormalizedOrder['payment'] =
    receipt.status === 'fully refunded' ? 'refunded' : receipt.status === 'partially refunded' ? 'partially_refunded' : receipt.is_paid ? 'paid' : 'pending'
  const cancellation: NormalizedOrder['cancellation'] = receipt.status === 'canceled' ? 'cancelled' : 'none'
  const fulfilment: NormalizedOrder['fulfilment'] = receipt.is_shipped === true || receipt.status === 'completed' ? 'shipped' : 'unfulfilled'
  const paidStamps = receipt.transactions.map((t) => t.paid_timestamp).filter((t): t is number => typeof t === 'number')
  const paid = payment === 'pending' ? null : (paidStamps.length > 0 ? Math.max(...paidStamps) : created)
  const country = receipt.country_iso?.toUpperCase() ?? null
  return {
    externalOrderId: String(receipt.receipt_id),
    payment,
    cancellation,
    fulfilment,
    placedAt: iso(created) as string,
    paidAt: iso(paid),
    updatedAt: iso(updated) as string,
    total: money(receipt.grandtotal),
    lines: receipt.transactions.map((t) => ({
      externalLineId: String(t.transaction_id),
      externalListingId: t.listing_id ? String(t.listing_id) : null,
      sku: t.sku && /^[\x21-\x7e]{1,100}$/.test(t.sku) ? t.sku : null,
      title: (t.title ?? '').slice(0, 500),
      quantity: t.quantity,
      unitPrice: money(t.price),
    })),
    buyer: { ref: buyerRef(receipt.buyer_user_id), countryCode: country !== null && /^[A-Z]{2}$/.test(country) ? country : null },
  }
}
