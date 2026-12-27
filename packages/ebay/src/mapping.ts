// Pure mapping between eBay's shapes and the contract's (task E02): money, listing state, revision, orders to the normalised order. Money is exact:
// eBay answers `{ currency, value: "19.99" }` and takes the same; everything here goes through bigint and strings, never a float. An amount that does not fit the
// currency's minor unit is refused, never rounded.
import { createHash } from 'node:crypto'
import { canonicalJson, currencyExponent, isCurrency, type Currency } from '@marketplace/domain'
import type { MoneyWire, NormalizedOrder, RemoteListing } from '@marketplace/integrations'
import type { EbayAmount, EbayItem, EbayOffer, EbayOrder } from './wire.ts'

const CODES = ['money_precision', 'currency_unsupported', 'order_unmappable', 'order_unmappable_payment', 'order_unmappable_cancel', 'order_unmappable_fulfilment', 'listing_unmappable'] as const
export class MappingError extends Error {
  // A plain field, not a constructor parameter property: the worker compiles this package with `erasableSyntaxOnly`.
  readonly code: (typeof CODES)[number]
  constructor(code: (typeof CODES)[number]) {
    super(code)
    this.code = code
    this.name = 'MappingError'
  }
}

/** eBay amount to the contract's wire money. */
export function moneyFromAmount(value: EbayAmount): MoneyWire {
  const currency = value.currency.toUpperCase()
  if (!isCurrency(currency)) throw new MappingError('currency_unsupported')
  const exponent = currencyExponent(currency)
  const negative = value.value.startsWith('-')
  const [whole = '0', fraction = ''] = (negative ? value.value.slice(1) : value.value).split('.')
  const extra = fraction.slice(exponent)
  if (/[^0]/.test(extra)) throw new MappingError('money_precision')
  const minor = BigInt(whole) * 10n ** BigInt(exponent) + BigInt(fraction.slice(0, exponent).padEnd(exponent, '0') || '0')
  return { minor: (negative ? -minor : minor).toString(), currency: currency as Currency }
}

/** Contract money to the decimal string eBay's bodies take ("19.99"; JPY "500"). Formatted, not computed. */
export function decimalOf(value: MoneyWire): string {
  const exponent = currencyExponent(value.currency)
  const negative = value.minor.startsWith('-')
  const digits = (negative ? value.minor.slice(1) : value.minor).padStart(exponent + 1, '0')
  const whole = digits.slice(0, digits.length - exponent)
  const fraction = digits.slice(digits.length - exponent)
  return `${negative ? '-' : ''}${whole}${exponent === 0 ? '' : `.${fraction}`}`
}
export const amountOf = (value: MoneyWire): EbayAmount => ({ currency: value.currency, value: decimalOf(value) })

const sha = (text: string, length: number): string => createHash('sha256').update(text).digest('hex').slice(0, length)

/**
 * Decision (docs/ebay-adapter.md): an UNPUBLISHED offer is `inactive` (never `draft`: the core reads `draft` with a remote id as possibly live), a PUBLISHED offer
 * is `active` when its listing says ACTIVE, `sold` when out of stock, and `unknown` for any other listing status. All status words are [U] (not in the contracts' text).
 */
export function observedState(offer: EbayOffer): RemoteListing['state'] {
  if (offer.status === 'UNPUBLISHED') return 'inactive'
  if (offer.status !== 'PUBLISHED') return 'unknown'
  const status = offer.listing?.listingStatus
  if (status === 'ACTIVE') return 'active'
  if (status === 'OUT_OF_STOCK') return 'sold'
  return 'unknown'
}

/**
 * The opaque revision of a listing: a hash of everything a write or the owner on eBay can change that the adapter reads. eBay gives no ETag and no modified
 * time on an offer or an inventory item ([D] schemas), so the content itself is the revision.
 */
export function revisionOf(item: EbayItem | null, offer: EbayOffer): string {
  const p = item?.product
  return `eb1-${sha(canonicalJson([
    offer.status ?? null, offer.listing?.listingStatus ?? null, offer.listing?.listingId ?? null, offer.categoryId ?? null, offer.listingDescription ?? null,
    offer.availableQuantity ?? null, offer.pricingSummary?.price ? [offer.pricingSummary.price.value, offer.pricingSummary.price.currency] : null,
    offer.listingPolicies?.paymentPolicyId ?? null, offer.listingPolicies?.fulfillmentPolicyId ?? null, offer.listingPolicies?.returnPolicyId ?? null, offer.merchantLocationKey ?? null,
    p?.title ?? null, p?.description ?? null, item?.condition ?? null, item?.availability?.shipToLocationAvailability?.quantity ?? null,
    p?.aspects ? Object.entries(p.aspects).map(([k, v]) => [k, [...v].sort()]).sort() : null, (p?.imageUrls ?? []).length, p?.imageUrls ?? null,
  ] as never), 24)}`
}

/**
 * The remote ref of a listing is the SKU (decision: our SKU is eBay's inventory SKU and the natural key; it exists before an offer is published and
 * survives withdraw and relist, while eBay's own listing id does not exist for an unpublished offer) plus the offer id.
 */
export function listingFromEbay(item: EbayItem | null, offer: EbayOffer, observedAt: Date): RemoteListing {
  const sku = offer.sku ?? item?.sku
  if (!sku) throw new MappingError('listing_unmappable')
  const quantity = offer.availableQuantity ?? item?.availability?.shipToLocationAvailability?.quantity
  return {
    ref: { listingId: sku, offerId: offer.offerId },
    state: observedState(offer),
    remoteRevision: revisionOf(item, offer),
    // The listing URL depends on the site and is not in the contracts: none is claimed.
    url: null,
    title: item?.product?.title ? item.product.title.slice(0, 500) : null,
    price: offer.pricingSummary?.price ? moneyFromAmount(offer.pricingSummary.price) : null,
    quantity: quantity === null || quantity === undefined ? null : Math.max(0, quantity),
    categoryId: offer.categoryId ?? null,
    // eBay gives neither a publication nor an end time on the offer.
    publishedAt: null,
    endedAt: null,
    observedAt: observedAt.toISOString(),
  }
}

// ---- orders ------------------------------------------------------------------------------------------------------------------------

const iso = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** Opaque, stable buyer reference: a hash of the public eBay user id (never the user id itself, never a name, address, e-mail or phone). A pseudonym, not anonymous: keep it out of anything shown outside the app. */
export const buyerRef = (username: string | null | undefined): string | null => (username ? `b${sha(`ebay-buyer:${username}`, 16)}` : null)

/**
 * The status words. The fulfillment contract NAMES only NOT_STARTED, IN_PROGRESS, FULFILLED and NONE_REQUESTED [D]; the enumerations live on eBay's type pages, which are
 * not among the contracts, so every other word here is [U]. An undocumented word is refused (fail closed), never guessed.
 */
export const ORDER_PAYMENT: Readonly<Record<string, NormalizedOrder['payment']>> = { PAID: 'paid', PENDING: 'pending', FAILED: 'failed', FULLY_REFUNDED: 'refunded', PARTIALLY_REFUNDED: 'partially_refunded' }
export const ORDER_CANCEL: Readonly<Record<string, NormalizedOrder['cancellation']>> = { NONE_REQUESTED: 'none', CANCEL_REQUESTED: 'requested', CANCEL_PENDING: 'requested', IN_PROGRESS: 'requested', CANCEL_REJECTED: 'none', CANCELED: 'cancelled' }
export const ORDER_FULFILMENT: Readonly<Record<string, NormalizedOrder['fulfilment']>> = { FULFILLED: 'shipped', NOT_STARTED: 'unfulfilled', IN_PROGRESS: 'unfulfilled' }

/**
 * Order to the normalised order. An UNKNOWN status word is refused (the page fails loudly, naming the field), never guessed; see the tables above.
 * `paidAt` is the latest payment date; a paid order without one falls back to its creation time (a sale must never be dropped for want of a timestamp).
 */
export function orderFromEbay(order: EbayOrder): NormalizedOrder {
  const created = iso(order.creationDate)
  const updated = iso(order.lastModifiedDate) ?? created
  const lines = order.lineItems ?? []
  if (created === null || updated === null || lines.length === 0 || !order.pricingSummary?.total) throw new MappingError('order_unmappable')
  const payment = ORDER_PAYMENT[order.orderPaymentStatus ?? '']
  const cancellation = ORDER_CANCEL[order.cancelStatus?.cancelState ?? 'NONE_REQUESTED']
  const fulfilment = ORDER_FULFILMENT[order.orderFulfillmentStatus ?? '']
  // Fail closed and say which field: the error never carries the word itself.
  if (payment === undefined) throw new MappingError('order_unmappable_payment')
  if (cancellation === undefined) throw new MappingError('order_unmappable_cancel')
  if (fulfilment === undefined) throw new MappingError('order_unmappable_fulfilment')
  // A line without a positive quantity cannot move stock: refused rather than read as one unit.
  if (lines.some((l) => l.quantity < 1 || !l.lineItemCost)) throw new MappingError('order_unmappable')
  const paidDates = (order.paymentSummary?.payments ?? []).map((p) => iso(p.paymentDate)).filter((d): d is string => d !== null).sort()
  const paidAt = payment === 'pending' || payment === 'failed' ? null : (paidDates.at(-1) ?? created)
  const country = (order.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo?.contactAddress?.countryCode ?? order.buyer?.buyerRegistrationAddress?.contactAddress?.countryCode ?? '').toUpperCase()
  return {
    externalOrderId: order.orderId,
    payment,
    cancellation,
    fulfilment,
    placedAt: created,
    paidAt,
    updatedAt: updated,
    total: moneyFromAmount(order.pricingSummary.total),
    lines: lines.map((l) => {
      const cost = moneyFromAmount(l.lineItemCost as EbayAmount)
      const minor = BigInt(cost.minor)
      if (minor % BigInt(l.quantity) !== 0n) throw new MappingError('money_precision')
      return {
        externalLineId: l.lineItemId,
        // Our listing id is the SKU (see `listingFromEbay`); the numeric item id is the fallback for a listing made elsewhere (it will not match one of ours).
        externalListingId: l.sku && /^[\x21-\x7e]{1,100}$/.test(l.sku) ? l.sku : l.legacyItemId ?? null,
        sku: l.sku && /^[\x21-\x7e]{1,100}$/.test(l.sku) ? l.sku : null,
        title: (l.title ?? '').slice(0, 500),
        quantity: l.quantity,
        unitPrice: { minor: (minor / BigInt(l.quantity)).toString(), currency: cost.currency },
      }
    }),
    buyer: { ref: buyerRef(order.buyer?.username), countryCode: /^[A-Z]{2}$/.test(country) ? country : null },
  }
}
