// In-process fake of the five eBay APIs the adapter uses (Inventory, Account, Fulfillment, Taxonomy, Media) plus the OAuth token endpoint (task E02), exposed as a
// `FetchLike`. No socket, no timer, no randomness (injected clock, counters). Its shapes and rules follow the official OpenAPI contracts the adapter reads; every rule
// it ENFORCES is one the adapter must satisfy (required headers, SKU rule, one offer per SKU and marketplace, publish prerequisites, scopes, environment of a token).
// Rules invented for the fake are marked [fake]. It proves the adapter against its own reading of the contracts; it does NOT prove eBay behaves this way.
import { EBAY_API_HOSTS, EBAY_IDENTITY_HOSTS, EBAY_TOKEN_PATH, type EbayEnvironment, type EbayKeyset, type FetchLike } from '../http.ts'
import { EBAY_APP_SCOPE, EBAY_SCOPES } from '../manifest.ts'
import { FAKE_ASPECTS, FAKE_BUYER_DECOYS, FAKE_CATEGORIES, FAKE_FULFILLMENT_POLICIES, FAKE_LEAVES, FAKE_LOCATIONS, FAKE_PAYMENT_POLICIES, FAKE_RETURN_POLICIES } from './data.ts'

export { FAKE_ASPECTS, FAKE_BUYER_DECOYS, FAKE_CATEGORIES, FAKE_LEAVES } from './data.ts'

type Obj = Record<string, unknown>
export type Amount = { currency: string; value: string }
export type FakeItem = { sku: string; locale: string; condition?: string; conditionDescription?: string; availability: { shipToLocationAvailability: { quantity: number } }; product: { title?: string; description?: string; aspects?: Record<string, string[]>; imageUrls?: string[]; [k: string]: unknown }; [k: string]: unknown }
export type FakeOffer = {
  offerId: string; sku: string; marketplaceId: string; format: string; status: 'PUBLISHED' | 'UNPUBLISHED'
  categoryId?: string; listingDescription?: string; listingDuration?: string; availableQuantity?: number; merchantLocationKey?: string
  listingPolicies?: { paymentPolicyId?: string; fulfillmentPolicyId?: string; returnPolicyId?: string }
  pricingSummary?: { price?: Amount }
  listing?: { listingId: string; listingStatus: string; soldQuantity?: number }
  [k: string]: unknown
}
export type FakeOrderInit = {
  id?: string
  createdAt?: number | Date
  updatedAt?: number | Date
  paymentStatus?: string
  fulfilmentStatus?: string
  cancelState?: string
  username?: string
  /** Ship-to country; `null` leaves the ship-to out, so only the buyer's registration country (DE) is there. */
  country?: string | null
  currency?: string
  /** Payment dates (default: one, a second after creation). */
  paymentDates?: (number | Date)[]
  lines?: { lineItemId?: string; sku?: string | null; legacyItemId?: string; title?: string; quantity?: number; price?: string; /** The line cost as sent, whatever quantity and price say. */ cost?: string; noCost?: boolean }[]
  total?: string
}

export type FaultSpec = {
  readonly method: string
  /** Matched against the path (`/identity/v1/oauth2/token` for the token endpoint). */
  readonly path: RegExp
  /** Extra condition on the parsed JSON body. */
  readonly body?: (json: unknown) => boolean
  /** status: answered with this status, nothing applied. network: fails before it is processed. timeout_after_write: processed, then the answer is lost. */
  readonly kind: 'status' | 'network' | 'timeout_after_write'
  readonly status?: number
  readonly errorId?: number
  readonly retryAfter?: number
  readonly text?: string
  /** How many matching requests it affects (default 1). */
  readonly times?: number
}

export type FakeRequest = {
  readonly method: string
  readonly host: string
  readonly path: string
  readonly query: Readonly<Record<string, string>>
  readonly json: unknown
  readonly multipart: readonly string[]
  readonly contentLanguage: string | null
  readonly status: number
  /** The token that was sent was valid (kind and environment included). */
  readonly bearer: boolean
}

export type FakeEbayOptions = {
  keysets?: { sandbox?: EbayKeyset; production?: EbayKeyset }
  start?: Date
  accessTtlSeconds?: number
  /** The eBay user id the Identity API answers with (default `fakeuser01`). */
  userId?: string
  /** How long an uploaded Picture Services image lives while unused (default 90 days, [fake]; the real lifetime is [U]). */
  imageTtlSeconds?: number
}

export const FAKE_KEYSETS: { sandbox: EbayKeyset; production: EbayKeyset } = {
  sandbox: { clientId: 'fake-sandbox-client-id', clientSecret: 'fake-sandbox-client-secret', ruName: 'fake-sandbox-runame' },
  production: { clientId: 'fake-production-client-id', clientSecret: 'fake-production-client-secret', ruName: 'fake-production-runame' },
}

const API = '/sell/inventory/v1'
const SCOPE_INV = EBAY_SCOPES[0]
const SCOPE_ACC = EBAY_SCOPES[1]
const SCOPE_FUL = EBAY_SCOPES[2]
const SCOPE_IDENTITY = EBAY_SCOPES[3]
const ISO_MS = (n: number | Date): number => (typeof n === 'number' ? n : n.getTime())
// [fake] hyphen and underscore are accepted, mirroring the owner decision; the contract (25707) says letters and digits only, so this is the [U] assumption.
const SKU_OK = /^[A-Za-z0-9_-]{1,50}$/
const OFFER_UPDATE_KEYS = ['availableQuantity', 'categoryId', 'charity', 'extendedProducerResponsibility', 'hideBuyerDetails', 'includeCatalogProductDetails', 'listingDescription', 'listingDuration', 'listingPolicies', 'listingStartDate', 'lotSize', 'merchantLocationKey', 'pricingSummary', 'quantityLimitPerBuyer', 'regulatory', 'secondaryCategoryId', 'storeCategoryNames', 'tax']
const OFFER_READONLY = ['offerId', 'sku', 'marketplaceId', 'format', 'status', 'listing']

type Res = { status: number; body?: unknown; headers?: Record<string, string> }
type Req = { method: string; env: EbayEnvironment; host: string; identityHost: boolean; path: string; query: URLSearchParams; json: unknown; multipart: FormData | null; form: Record<string, string>; bearer: string | null; basic: string | null; contentLanguage: string | null; contentType: string }
type Token = { scopes: string[]; expiresAt: number; revoked: boolean; env: EbayEnvironment; app: boolean }

const wireError = (status: number, errorId: number, message: string): Res => ({ status, body: { errors: [{ errorId, domain: 'API_INVENTORY', category: 'REQUEST', message }] } })
const bad = (errorId: number, message: string) => wireError(400, errorId, message)
const isInt = (text: string | null): text is string => text !== null && /^-?\d{1,15}$/.test(text)

export type FakeEbay = ReturnType<typeof createFakeEbay>

export function createFakeEbay(options: FakeEbayOptions = {}) {
  const keysets = options.keysets ?? FAKE_KEYSETS
  const ttl = options.accessTtlSeconds ?? 7200
  const imageTtl = options.imageTtlSeconds ?? 90 * 24 * 3600
  let nowMs = (options.start ?? new Date(Date.UTC(2026, 0, 15, 12, 0, 0))).getTime()

  const items = new Map<string, FakeItem>()
  const offers = new Map<string, FakeOffer>()
  const orders = new Map<string, Obj & { _id: string; _updated: number; _created: number; _unreadable: boolean }>()
  const images = new Map<string, number>() // Picture Services url -> expiry (ms)
  const faults: (FaultSpec & { left: number })[] = []
  const requests: FakeRequest[] = []
  const uploads: { field: string; type: string; bytes: Uint8Array }[] = []
  const tokens = new Map<string, Token>()
  const refreshTokens = new Map<string, { scopes: string[]; env: EbayEnvironment; used: boolean }>()
  const codes = new Map<string, { scopes: string[]; env: EbayEnvironment; used: boolean }>()
  const unreadable = new Set<string>()
  let nextOffer = 5_000_000_001
  let nextListing = 3_000_000_001
  let nextImage = 1
  let nextToken = 1
  let nextOrder = 1
  let nextLine = 1
  let shortPageSize: number | null = null
  let duplicateDelivery = false
  let omitScope = false
  let userId = options.userId ?? 'fakeuser01'

  const nowSec = () => Math.floor(nowMs / 1000)
  const missingHeaderLanguage = (req: Req): Res | null => (req.contentLanguage === null ? bad(25709, 'Content-Language header is required.') : null)

  // ---- inventory -----------------------------------------------------------------------------------------------------------------------
  function putItem(sku: string, req: Req): Res {
    const missing = missingHeaderLanguage(req)
    if (missing) return missing
    if (!req.contentType.startsWith('application/json')) return wireError(415, 2004, 'Unsupported media type.')
    if (!SKU_OK.test(sku)) return bad(25707, 'Only alphanumeric characters can be used for SKUs, and their length must not exceed 50 characters.')
    const body = (req.json ?? {}) as Partial<FakeItem>
    const qty = body.availability?.shipToLocationAvailability?.quantity
    if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 0) return bad(25709, 'availability.shipToLocationAvailability.quantity is required.')
    const urls = body.product?.imageUrls
    if (urls !== undefined && (!Array.isArray(urls) || urls.length > 24)) return bad(25709, 'imageUrls: up to 24 pictures.')
    // A full replacement: nothing of the old record survives except what the body carries.
    items.set(sku, { ...(body as FakeItem), sku, locale: req.contentLanguage!.replace('-', '_'), product: { ...(body.product ?? {}) } })
    return { status: 204 }
  }

  function offerJson(o: FakeOffer): FakeOffer { return o }
  function createOffer(req: Req): Res {
    const missing = missingHeaderLanguage(req)
    if (missing) return missing
    const b = (req.json ?? {}) as Obj
    const sku = b.sku
    if (typeof sku !== 'string' || !items.has(sku)) return bad(25702, 'The SKU provided in the request is not known.')
    if (typeof b.marketplaceId !== 'string' || b.format !== 'FIXED_PRICE') return bad(25709, 'marketplaceId and format are required.')
    for (const o of offers.values()) if (o.sku === sku && o.marketplaceId === b.marketplaceId && o.format === b.format) return bad(25002, 'Offer entity already exists.')
    const refused = checkOfferFields(b, items.get(sku)!)
    if (refused) return refused
    const offer: FakeOffer = { ...(b as Obj), offerId: String(nextOffer++), sku, marketplaceId: b.marketplaceId, format: 'FIXED_PRICE', status: 'UNPUBLISHED' }
    offers.set(offer.offerId, offer)
    return { status: 201, body: { offerId: offer.offerId } }
  }
  function checkOfferFields(b: Obj, item: FakeItem): Res | null {
    if (b.listingDuration !== undefined && b.listingDuration !== 'GTC') return bad(25709, 'listingDuration must be GTC for fixed-price listings.')
    const price = (b.pricingSummary as { price?: Amount } | undefined)?.price
    if (price !== undefined && !(typeof price.value === 'string' && /^\d{1,12}(\.\d{1,2})?$/.test(price.value) && Number(price.value) > 0 && /^[A-Z]{3}$/.test(price.currency))) return bad(25709, 'pricingSummary.price is not valid.')
    if (b.availableQuantity !== undefined && (!Number.isInteger(b.availableQuantity) || (b.availableQuantity as number) < 0 || (b.availableQuantity as number) > item.availability.shipToLocationAvailability.quantity)) return bad(25709, 'availableQuantity may not exceed the inventory item quantity.')
    if (typeof b.merchantLocationKey === 'string' && b.merchantLocationKey.length > 36) return bad(25709, 'merchantLocationKey is at most 36 characters.')
    return null
  }
  function putOffer(o: FakeOffer, req: Req): Res {
    const missing = missingHeaderLanguage(req)
    if (missing) return missing
    const b = (req.json ?? {}) as Obj
    for (const k of Object.keys(b)) if (OFFER_READONLY.includes(k)) return bad(25709, `${k} cannot be changed.`)
    for (const k of Object.keys(b)) if (!OFFER_UPDATE_KEYS.includes(k)) return bad(25709, `${k} is not a known field.`)
    const refused = checkOfferFields(b, items.get(o.sku)!)
    if (refused) return refused
    // A full replacement: the read-only fields stay, everything else is what the body says.
    const next: FakeOffer = { ...(b as Obj), offerId: o.offerId, sku: o.sku, marketplaceId: o.marketplaceId, format: o.format, status: o.status, ...(o.listing ? { listing: o.listing } : {}) }
    offers.set(o.offerId, next)
    return { status: 200, body: { offerId: o.offerId } }
  }
  function publishOffer(o: FakeOffer): Res {
    if (o.status === 'PUBLISHED') return bad(25018, 'The offer is already published.')
    const item = items.get(o.sku)!
    const urls = item.product.imageUrls ?? []
    if (urls.length === 0) return bad(25015, 'At least one image is required to publish.')
    for (const u of urls) if ((images.get(u) ?? 0) <= nowMs) return bad(25014, 'An image URL is not valid or has expired.')
    if (!item.product.title || !item.product.description) return bad(25020, 'Title and description are required.')
    if (!o.categoryId || !(FAKE_LEAVES as readonly string[]).includes(o.categoryId)) return bad(25005, 'A leaf category is required.')
    if (!item.condition) return bad(25021, 'A condition is required.')
    const p = o.listingPolicies
    if (!FAKE_PAYMENT_POLICIES.some((x) => x.paymentPolicyId === p?.paymentPolicyId) || !FAKE_FULFILLMENT_POLICIES.some((x) => x.fulfillmentPolicyId === p?.fulfillmentPolicyId) || !FAKE_RETURN_POLICIES.some((x) => x.returnPolicyId === p?.returnPolicyId)) return bad(25007, 'The business policies are missing or unknown.')
    if (!FAKE_LOCATIONS.some((x) => x.merchantLocationKey === o.merchantLocationKey)) return bad(25002, 'The merchant location is unknown.')
    if (!o.pricingSummary?.price) return bad(25020, 'A price is required.')
    const listingId = String(nextListing++)
    offers.set(o.offerId, { ...o, status: 'PUBLISHED', listing: { listingId, listingStatus: 'ACTIVE', soldQuantity: 0 } })
    return { status: 200, body: { listingId } }
  }
  function withdrawOffer(o: FakeOffer): Res {
    if (o.status !== 'PUBLISHED') return bad(25019, 'The offer is not published.')
    const id = o.listing?.listingId ?? ''
    const { listing: _l, ...rest } = o
    offers.set(o.offerId, { ...rest, status: 'UNPUBLISHED' })
    return { status: 200, body: { listingId: id } }
  }
  const withOffer = (id: string | undefined, fn: (o: FakeOffer) => Res): Res => {
    const o = offers.get(id ?? '')
    if (!o) return bad(25713, 'This offer is not available.')
    if (unreadable.has(o.sku)) return { status: 500, body: { errors: [{ errorId: 2004, message: 'internal error' }] } }
    return fn(o)
  }
  function getOffers(req: Req): Res {
    const sku = req.query.get('sku')
    const marketplace = req.query.get('marketplace_id')
    const limit = req.query.has('limit') ? Number(req.query.get('limit')) : 25
    if (sku === null) return bad(25709, 'sku is required.')
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return bad(25709, 'limit is not valid.')
    const rows = [...offers.values()].filter((o) => o.sku === sku && (marketplace === null || o.marketplaceId === marketplace))
    if (rows.length === 0) return bad(25713, 'No offer found for the SKU.')
    if (unreadable.has(sku)) return { status: 500, body: { errors: [{ errorId: 2004, message: 'internal error' }] } }
    return { status: 200, body: { total: rows.length, offers: rows.slice(0, 25).map(offerJson) } }
  }
  function getItems(req: Req): Res {
    const limit = req.query.has('limit') ? Number(req.query.get('limit')) : 25
    const page = req.query.has('offset') ? Number(req.query.get('offset')) : 0 // [D] the offset is a PAGE number
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(page) || page < 0) return bad(25709, 'limit or offset is not valid.')
    const rows = [...items.values()].sort((a, b) => a.sku.localeCompare(b.sku))
    return { status: 200, body: { total: rows.length, inventoryItems: rows.slice(page * limit, page * limit + limit) } }
  }

  // ---- taxonomy --------------------------------------------------------------------------------------------------------------------------
  const nodeOf = (id: string) => FAKE_CATEGORIES.find((c) => c.id === id)
  const ref = (c: { id: string; name: string }) => ({ categoryId: c.id, categoryName: c.name })
  function suggestions(req: Req): Res {
    const q = (req.query.get('q') ?? '').toLowerCase()
    if (q === '') return bad(62000, 'q is required.')
    const rows = FAKE_CATEGORIES.filter((c) => FAKE_LEAVES.includes(c.id) && c.name.toLowerCase().includes(q))
    const ancestors = (c: { parent: string | null }) => { const out: { categoryId: string; categoryName: string }[] = []; let p = c.parent; while (p) { const n = nodeOf(p)!; out.push(ref(n)); p = n.parent } return out }
    return { status: 200, body: rows.length === 0 ? {} : { categoryTreeId: '0', categorySuggestions: rows.map((c) => ({ category: ref(c), categoryTreeNodeAncestors: ancestors(c) })) } }
  }
  function subtree(req: Req): Res {
    const n = nodeOf(req.query.get('category_id') ?? '')
    if (!n) return bad(62005, 'Invalid category id.')
    const build = (c: (typeof FAKE_CATEGORIES)[number]): Obj => {
      const kids = FAKE_CATEGORIES.filter((k) => k.parent === c.id)
      return { category: ref(c), leafCategoryTreeNode: kids.length === 0, ...(kids.length > 0 ? { childCategoryTreeNodes: kids.map(build) } : {}), ...(c.parent ? { parentCategoryTreeNodeHref: `https://api.ebay.com/commerce/taxonomy/v1/category_tree/0/get_category_subtree?category_id=${c.parent}` } : {}) }
    }
    return { status: 200, body: { categoryTreeId: '0', categorySubtreeNode: build(n) } }
  }
  function aspects(req: Req): Res {
    const id = req.query.get('category_id') ?? ''
    if (!nodeOf(id)) return bad(62005, 'Invalid category id.')
    if (!FAKE_LEAVES.includes(id)) return bad(62006, 'Aspects exist only for leaf categories.')
    return { status: 200, body: { aspects: FAKE_ASPECTS[id] ?? [] } }
  }

  // ---- media -----------------------------------------------------------------------------------------------------------------------------
  function createImage(req: Req): Res {
    const file = req.multipart?.get('image')
    if (!(file instanceof Blob)) return { status: 400, body: { errors: [{ errorId: 190201, message: 'image is required' }] } }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size < 1) return { status: 400, body: { errors: [{ errorId: 190202, message: 'unsupported image' }] } }
    const url = `https://i.ebayimg.com/images/g/fake${nextImage++}/s-l1600.jpg`
    const expiry = nowMs + imageTtl * 1000
    images.set(url, expiry)
    return { status: 201, headers: { location: url }, body: { imageUrl: url, expirationDate: new Date(expiry).toISOString() } }
  }

  // ---- orders ----------------------------------------------------------------------------------------------------------------------------
  const iso = (ms: number) => new Date(ms).toISOString()
  function seedOrder(init: FakeOrderInit = {}): string {
    const id = init.id ?? `27-${String(nextOrder++).padStart(5, '0')}-${String(10000 + nextOrder)}`
    const updated = init.updatedAt === undefined ? nowMs : ISO_MS(init.updatedAt)
    const created = init.createdAt === undefined ? updated : ISO_MS(init.createdAt)
    const currency = init.currency ?? 'EUR'
    const lines = (init.lines ?? [{}]).map((l) => {
      const quantity = l.quantity ?? 1
      const unit = l.price ?? '19.99'
      const cents = Math.round(Number(unit) * 100) * quantity
      return { lineItemId: l.lineItemId ?? String(nextLine++), legacyItemId: l.legacyItemId ?? '110000000001', ...(l.sku === null ? {} : { sku: l.sku ?? 'SKU1' }), title: l.title ?? 'Sold item', quantity, ...(l.noCost ? {} : { lineItemCost: { currency, value: l.cost ?? (cents / 100).toFixed(2) } }), cents }
    })
    const totalCents = lines.reduce((s, l) => s + l.cents, 0)
    const total = init.total ?? (totalCents / 100).toFixed(2)
    const paymentStatus = init.paymentStatus ?? 'PAID'
    orders.set(id, {
      _id: id, _updated: updated, _created: created, _unreadable: false,
      orderId: id, creationDate: iso(created), lastModifiedDate: iso(updated), orderPaymentStatus: paymentStatus, orderFulfillmentStatus: init.fulfilmentStatus ?? 'NOT_STARTED',
      cancelStatus: { cancelState: init.cancelState ?? 'NONE_REQUESTED' },
      // Personal data of a real order: present on purpose, must never reach the adapter's output.
      buyer: { username: init.username ?? 'fake_buyer_1', buyerRegistrationAddress: { fullName: FAKE_BUYER_DECOYS[0], email: FAKE_BUYER_DECOYS[1], primaryPhone: { phoneNumber: FAKE_BUYER_DECOYS[5] }, contactAddress: { addressLine1: FAKE_BUYER_DECOYS[2], city: FAKE_BUYER_DECOYS[3], postalCode: FAKE_BUYER_DECOYS[4], countryCode: 'DE' } } },
      ...(init.country === null ? {} : { fulfillmentStartInstructions: [{ shippingStep: { shipTo: { fullName: FAKE_BUYER_DECOYS[0], email: FAKE_BUYER_DECOYS[1], contactAddress: { addressLine1: FAKE_BUYER_DECOYS[2], city: FAKE_BUYER_DECOYS[3], postalCode: FAKE_BUYER_DECOYS[4], countryCode: init.country ?? 'FI' } } } }] }),
      pricingSummary: { total: { currency, value: total } },
      paymentSummary: { payments: (init.paymentDates ?? (paymentStatus === 'PAID' ? [created + 1000] : [])).map((d) => ({ paymentDate: iso(ISO_MS(d)) })) },
      lineItems: lines.map(({ cents: _c, ...l }) => l),
    })
    return id
  }
  const orderJson = (o: Obj & { _id: string }) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')))
  function listOrders(req: Req): Res {
    const limit = req.query.has('limit') ? Number(req.query.get('limit')) : 50
    const offset = req.query.has('offset') ? Number(req.query.get('offset')) : 0
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0) return wireError(400, 30800, 'limit must be 1 to 200 and offset 0 or more.')
    let from = nowMs - 90 * 24 * 3600 * 1000 // [D] no filter: the last 90 days
    let to = nowMs
    const filter = req.query.get('filter')
    if (filter !== null) {
      const m = /^lastmodifieddate:\[(.+?)\.\.(.*)\]$/.exec(filter)
      if (!m) return wireError(400, 30820, 'Start date is missing or the filter is not valid.')
      from = Date.parse(m[1]!)
      to = m[2] === '' ? nowMs : Date.parse(m[2]!)
      if (!Number.isFinite(from) || !Number.isFinite(to)) return wireError(400, 30820, 'Start date is missing or not valid.')
      if (to > nowMs + 1000) return wireError(400, 30850, 'Dates cannot be in the future.')
      if (nowMs - from > 2 * 365 * 24 * 3600 * 1000) return wireError(400, 30830, 'The range must be within two years.')
    }
    let rows = [...orders.values()].filter((o) => o._updated >= from && o._updated <= to).sort((a, b) => a._updated - b._updated || a._id.localeCompare(b._id))
    if (duplicateDelivery) rows = rows.flatMap((r, i) => (i % 2 === 1 ? [r, r] : [r]))
    const page = rows.slice(offset, offset + Math.min(limit, shortPageSize ?? limit))
    if (page.some((o) => o._unreadable)) return { status: 500, body: { errors: [{ errorId: 30000, message: 'internal error' }] } }
    return { status: 200, body: { total: rows.length, limit, offset, orders: page.map(orderJson) } }
  }

  // ---- tokens ------------------------------------------------------------------------------------------------------------------------------
  function issue(env: EbayEnvironment, scopes: string[], app = false) {
    const n = nextToken++
    const access = `v1.fakeaccess${env}${String(n).padStart(4, '0')}${'x'.repeat(24)}`
    tokens.set(access, { scopes, expiresAt: nowSec() + ttl, revoked: false, env, app })
    if (app) return { access_token: access, expires_in: ttl, token_type: 'Application Access Token' }
    const refresh = `v1.fakerefresh${env}${String(n).padStart(4, '0')}${'y'.repeat(24)}`
    refreshTokens.set(refresh, { scopes, env, used: false })
    return { access_token: access, refresh_token: refresh, expires_in: ttl, refresh_token_expires_in: 47_304_000, token_type: 'User Access Token', ...(omitScope ? {} : { scope: scopes.join(' ') }) }
  }
  function tokenEndpoint(req: Req): Res {
    const keyset = keysets[req.env]
    const expected = keyset ? `Basic ${btoa(`${keyset.clientId}:${keyset.clientSecret}`)}` : null
    if (expected === null || req.basic !== expected) return { status: 401, body: { error: 'invalid_client', error_description: 'client authentication failed' } }
    const f = req.form
    if (f.grant_type === 'authorization_code') {
      const code = codes.get(f.code ?? '')
      if (!code || code.used || code.env !== req.env) return { status: 400, body: { error: 'invalid_grant' } }
      code.used = true
      if (f.redirect_uri !== keyset!.ruName) return { status: 400, body: { error: 'invalid_grant' } }
      return { status: 200, body: issue(req.env, code.scopes) }
    }
    if (f.grant_type === 'refresh_token') {
      const refresh = refreshTokens.get(f.refresh_token ?? '')
      if (!refresh || refresh.used || refresh.env !== req.env) return { status: 400, body: { error: 'invalid_grant' } }
      refresh.used = true
      const asked = (f.scope ?? '').split(' ').filter(Boolean)
      if (asked.some((s) => !refresh.scopes.includes(s))) return { status: 400, body: { error: 'invalid_scope' } }
      return { status: 200, body: issue(req.env, refresh.scopes) }
    }
    if (f.grant_type === 'client_credentials') {
      if ((f.scope ?? '') !== EBAY_APP_SCOPE) return { status: 400, body: { error: 'invalid_scope' } }
      return { status: 200, body: issue(req.env, [EBAY_APP_SCOPE], true) }
    }
    return { status: 400, body: { error: 'unsupported_grant_type' } }
  }

  // ---- routing -----------------------------------------------------------------------------------------------------------------------------
  type Handler = (m: RegExpExecArray, req: Req) => Res
  const NOT_FOUND = wireError(404, 25702, 'not found')
  const withItem = (sku: string | undefined, fn: (i: FakeItem) => Res): Res => {
    const i = items.get(sku ?? '')
    return i ? fn(i) : { status: 404, body: { errors: [{ errorId: 25702, message: 'Could not find the inventory item.' }] } }
  }
  const page = (rows: unknown[], key: string) => ({ status: 200, body: { total: rows.length, [key]: rows } })
  /** [method, path, scope ('app' = application token, otherwise the user scope), handler] */
  const routes: [string, RegExp, string, Handler][] = [
    ['PUT', new RegExp(`^${API}/inventory_item/([^/]+)$`), SCOPE_INV, (m, req) => putItem(decodeURIComponent(m[1]!), req)],
    ['GET', new RegExp(`^${API}/inventory_item/([^/]+)$`), SCOPE_INV, (m) => withItem(decodeURIComponent(m[1]!), (i) => (unreadable.has(i.sku) ? { status: 500, body: { errors: [{ errorId: 2004, message: 'internal error' }] } } : { status: 200, body: i }))],
    ['GET', new RegExp(`^${API}/inventory_item$`), SCOPE_INV, (_m, req) => getItems(req)],
    // Both deletes exist on eBay and need the same scope the adapter holds: the adapter must NEVER call them (decision 2 on #49); the tests assert none was logged.
    ['DELETE', new RegExp(`^${API}/inventory_item/([^/]+)$`), SCOPE_INV, (m) => (items.delete(decodeURIComponent(m[1]!)) ? { status: 204 } : NOT_FOUND)],
    ['DELETE', new RegExp(`^${API}/offer/([^/]+)$`), SCOPE_INV, (m) => (offers.delete(m[1]!) ? { status: 204 } : NOT_FOUND)],
    ['POST', new RegExp(`^${API}/offer$`), SCOPE_INV, (_m, req) => createOffer(req)],
    ['GET', new RegExp(`^${API}/offer$`), SCOPE_INV, (_m, req) => getOffers(req)],
    ['GET', new RegExp(`^${API}/offer/([^/]+)$`), SCOPE_INV, (m) => withOffer(m[1], (o) => ({ status: 200, body: offerJson(o) }))],
    ['PUT', new RegExp(`^${API}/offer/([^/]+)$`), SCOPE_INV, (m, req) => withOffer(m[1], (o) => putOffer(o, req))],
    ['POST', new RegExp(`^${API}/offer/([^/]+)/publish$`), SCOPE_INV, (m) => withOffer(m[1], publishOffer)],
    ['POST', new RegExp(`^${API}/offer/([^/]+)/withdraw$`), SCOPE_INV, (m) => withOffer(m[1], withdrawOffer)],
    ['GET', new RegExp(`^${API}/location$`), SCOPE_INV, () => page(FAKE_LOCATIONS.map((l) => ({ ...l, merchantLocationStatus: 'ENABLED', location: { address: { addressLine1: FAKE_BUYER_DECOYS[2], country: 'FI' } } })), 'locations')],
    ['POST', /^\/commerce\/media\/v1_beta\/image\/create_image_from_file$/, SCOPE_INV, (_m, req) => createImage(req)],
    ['GET', /^\/sell\/account\/v1\/payment_policy$/, SCOPE_ACC, (_m, req) => (req.query.get('marketplace_id') ? page(FAKE_PAYMENT_POLICIES.map((p) => ({ ...p, marketplaceId: req.query.get('marketplace_id') })), 'paymentPolicies') : bad(20401, 'marketplace_id is required.'))],
    ['GET', /^\/sell\/account\/v1\/fulfillment_policy$/, SCOPE_ACC, (_m, req) => (req.query.get('marketplace_id') ? page(FAKE_FULFILLMENT_POLICIES.map((p) => ({ ...p, marketplaceId: req.query.get('marketplace_id') })), 'fulfillmentPolicies') : bad(20401, 'marketplace_id is required.'))],
    ['GET', /^\/sell\/account\/v1\/return_policy$/, SCOPE_ACC, (_m, req) => (req.query.get('marketplace_id') ? page(FAKE_RETURN_POLICIES.map((p) => ({ ...p, marketplaceId: req.query.get('marketplace_id') })), 'returnPolicies') : bad(20401, 'marketplace_id is required.'))],
    ['GET', /^\/sell\/account\/v1\/program\/get_opted_in_programs$/, SCOPE_ACC, () => ({ status: 200, body: { programs: optedIn.map((programType) => ({ programType })) } })],
    ['GET', /^\/commerce\/taxonomy\/v1\/get_default_category_tree_id$/, 'app', (_m, req) => (/^EBAY_[A-Z_]+$/.test(req.query.get('marketplace_id') ?? '') ? { status: 200, body: { categoryTreeId: '0', categoryTreeVersion: '1' } } : bad(62000, 'marketplace_id is required.'))],
    ['GET', /^\/commerce\/taxonomy\/v1\/category_tree\/([^/]+)\/get_category_suggestions$/, 'app', (_m, req) => suggestions(req)],
    ['GET', /^\/commerce\/taxonomy\/v1\/category_tree\/([^/]+)\/get_category_subtree$/, 'app', (_m, req) => subtree(req)],
    ['GET', /^\/commerce\/taxonomy\/v1\/category_tree\/([^/]+)\/get_item_aspects_for_category$/, 'app', (_m, req) => aspects(req)],
    // Personal data of a real answer: present on purpose, only `userId` may be read.
    ['GET', /^\/commerce\/identity\/v1\/user\/$/, SCOPE_IDENTITY, () => ({ status: 200, body: { userId, username: 'decoy_username', accountType: 'INDIVIDUAL', registrationMarketplaceId: 'EBAY_DE', individualAccount: { firstName: 'Decoy', lastName: 'Buyer', email: FAKE_BUYER_DECOYS[1] } } })],
    ['GET', /^\/sell\/fulfillment\/v1\/order$/, SCOPE_FUL, (_m, req) => listOrders(req)],
    ['GET', /^\/sell\/fulfillment\/v1\/order\/([^/]+)$/, SCOPE_FUL, (m) => {
      const o = orders.get(m[1]!)
      if (!o) return wireError(404, 32100, 'The order is not available.')
      return o._unreadable ? { status: 500, body: { errors: [{ errorId: 30000, message: 'internal error' }] } } : { status: 200, body: orderJson(o) }
    }],
  ]
  let optedIn: string[] = ['SELLING_POLICY_MANAGEMENT']

  function authorise(req: Req, scope: string): Res | null {
    const token = req.bearer === null ? undefined : tokens.get(req.bearer)
    if (!token || token.revoked || token.expiresAt <= nowSec() || token.env !== req.env) return wireError(401, 1001, 'Invalid access token.')
    if (scope === 'app') return token.app ? null : wireError(403, 1100, 'An application access token is required.')
    if (token.app || !token.scopes.includes(scope)) return wireError(403, 1100, 'Insufficient permissions to fulfill the request.')
    return null
  }
  function route(req: Req): Res {
    if (req.path === EBAY_TOKEN_PATH) return req.identityHost ? { status: 404, body: {} } :  req.method === 'POST' ? tokenEndpoint(req) : { status: 405, body: {} }
    for (const [method, pattern, scope, handler] of routes) {
      if (method !== req.method) continue
      const m = pattern.exec(req.path)
      if (!m) continue
      // [fake] each API answers only on its own host family: identity on apiz.*, everything else on api.*.
      if (req.identityHost !== req.path.startsWith('/commerce/identity/')) return { status: 404, body: { errors: [{ errorId: 2002, message: 'wrong host for this API' }] } }
      return authorise(req, scope) ?? handler(m, req)
    }
    return { status: 404, body: { errors: [{ errorId: 2002, message: 'no such route' }] } }
  }

  // ---- the fetch ---------------------------------------------------------------------------------------------------------------------------
  function parse(url: string, init: RequestInit): Req {
    const u = new URL(url)
    const env = (Object.keys(EBAY_API_HOSTS) as EbayEnvironment[]).find((e) => EBAY_API_HOSTS[e] === u.origin || EBAY_IDENTITY_HOSTS[e] === u.origin)
    if (env === undefined) throw new TypeError('unexpected host')
    const headers = new Headers(init.headers as Record<string, string> | undefined)
    let json: unknown = null
    let multipart: FormData | null = null
    const form: Record<string, string> = {}
    const body = init.body
    if (typeof body === 'string') {
      if ((headers.get('content-type') ?? '').startsWith('application/json')) json = JSON.parse(body)
      else for (const [k, v] of new URLSearchParams(body)) form[k] = v
    } else if (body instanceof FormData) multipart = body
    const auth = headers.get('authorization')
    return {
      method: (init.method ?? 'GET').toUpperCase(), env, host: u.host, identityHost: EBAY_IDENTITY_HOSTS[env] === u.origin, path: u.pathname, query: u.searchParams, json, multipart, form,
      bearer: auth?.startsWith('Bearer ') ? auth.slice(7) : null, basic: auth?.startsWith('Basic ') ? auth : null, contentLanguage: headers.get('content-language'), contentType: headers.get('content-type') ?? '',
    }
  }

  const fetchImpl: FetchLike = async (url, init) => {
    const req = parse(url, init)
    if (req.multipart) for (const [field, v] of req.multipart.entries()) if (v instanceof Blob) uploads.push({ field, type: v.type, bytes: new Uint8Array(await v.arrayBuffer()) })
    const fault = faults.find((f) => f.left > 0 && f.method === req.method && f.path.test(req.path) && (f.body?.(req.json) ?? true))
    if (fault) fault.left -= 1
    const log = (status: number) => requests.push({
      method: req.method, host: req.host, path: req.path, query: Object.fromEntries(req.query), json: req.json, multipart: req.multipart === null ? [] : [...req.multipart.keys()],
      contentLanguage: req.contentLanguage, status, bearer: req.bearer !== null && (tokens.get(req.bearer)?.env ?? null) === req.env,
    })
    if (fault?.kind === 'network') { log(0); throw new TypeError('fetch failed') }
    if (fault?.kind === 'status') {
      log(fault.status ?? 500)
      return new Response(JSON.stringify({ errors: [{ errorId: fault.errorId ?? 2004, message: fault.text ?? 'fault' }] }), { status: fault.status ?? 500, headers: { 'content-type': 'application/json', ...(fault.retryAfter === undefined ? {} : { 'retry-after': String(fault.retryAfter) }) } })
    }
    const res = route(req)
    log(res.status)
    if (fault?.kind === 'timeout_after_write') throw new TypeError('fetch failed') // applied above; the answer never arrives
    return res.status === 204 || res.body === undefined ? new Response(null, { status: res.status, ...(res.headers ? { headers: res.headers } : {}) }) : new Response(JSON.stringify(res.body), { status: res.status, headers: { 'content-type': 'application/json', ...res.headers } })
  }

  // ---- seeding and inspection ------------------------------------------------------------------------------------------------------------
  const DEFAULT_POLICIES = { paymentPolicyId: '6001', fulfillmentPolicyId: '6002', returnPolicyId: '6003' }
  /** A listing made on eBay itself (a "foreign" one): item and offer, never created through the adapter, and with content the adapter did not write. */
  function seedOffer(init: { sku: string; marketplaceId?: string; status?: 'PUBLISHED' | 'UNPUBLISHED'; title?: string; price?: string; quantity?: number; categoryId?: string; withItem?: boolean }): string {
    const status = init.status ?? 'PUBLISHED'
    const quantity = init.quantity ?? 3
    const url = `https://i.ebayimg.com/images/g/seed${nextImage++}/s-l1600.jpg`
    images.set(url, nowMs + imageTtl * 1000)
    if (init.withItem !== false) items.set(init.sku, { sku: init.sku, locale: 'en_US', condition: 'NEW', availability: { shipToLocationAvailability: { quantity } }, product: { title: init.title ?? `Seeded ${init.sku}`, description: 'Seeded on eBay.', aspects: { Brand: ['Seed'] }, imageUrls: [url] } })
    const offerId = String(nextOffer++)
    offers.set(offerId, {
      offerId, sku: init.sku, marketplaceId: init.marketplaceId ?? 'EBAY_DE', format: 'FIXED_PRICE', status, categoryId: init.categoryId ?? '11', listingDescription: 'Seeded on eBay.', listingDuration: 'GTC',
      availableQuantity: quantity, merchantLocationKey: 'warehouse1', listingPolicies: DEFAULT_POLICIES, pricingSummary: { price: { currency: 'EUR', value: init.price ?? '9.50' } },
      ...(status === 'PUBLISHED' ? { listing: { listingId: String(nextListing++), listingStatus: 'ACTIVE', soldQuantity: 0 } } : {}),
    })
    return offerId
  }
  const keysetOf = (e: EbayEnvironment): EbayKeyset => keysets[e] ?? (() => { throw new Error(`no keyset for ${e}`) })()

  return {
    fetch: fetchImpl,
    keysets,
    requests,
    /** The multipart parts received, with their bytes. */
    uploads,
    clock: { now: () => new Date(nowMs), advance: (s: number) => { nowMs += s * 1000 } },
    /** Arms a one-shot (or `times`) fault. */
    fault: (spec: FaultSpec) => { faults.push({ ...spec, left: spec.times ?? 1 }) },
    clearFaults: () => { faults.length = 0 },
    /** Tokens as if the owner had completed the flow with these scopes (the token endpoint is exercised separately). */
    grant: (scopes: readonly string[] = EBAY_SCOPES, env: EbayEnvironment = 'production') => {
      const t = issue(env, [...scopes]) as { access_token: string; refresh_token: string }
      return { accessToken: t.access_token, refreshToken: t.refresh_token, accessExpiresAt: new Date((nowSec() + ttl) * 1000).toISOString(), scopes: [...scopes] }
    },
    /** What the owner's browser does at the consent URL: checks it and returns the authorisation code. */
    authorize: (consentUrl: string): string => {
      const u = new URL(consentUrl)
      const env = (Object.keys(keysets) as EbayEnvironment[]).find((e) => keysetOf(e).clientId === u.searchParams.get('client_id'))
      if (env === undefined) throw new Error('unknown client')
      const p = u.searchParams
      if (u.origin + u.pathname !== (env === 'production' ? 'https://auth.ebay.com/oauth2/authorize' : 'https://auth.sandbox.ebay.com/oauth2/authorize')) throw new Error('not the eBay consent URL')
      if (p.get('response_type') !== 'code' || p.get('redirect_uri') !== keysetOf(env).ruName || !p.get('state')) throw new Error('bad response type, redirect or state')
      const code = `fakecode${codes.size + 1}`
      codes.set(code, { scopes: (p.get('scope') ?? '').split(' ').filter(Boolean), env, used: false })
      return code
    },
    /** Every current access token stops working (401); refresh tokens stay valid. */
    revokeTokens: () => { for (const t of tokens.values()) t.revoked = true },
    omitScopeInTokenAnswer: (on: boolean) => { omitScope = on },
    /** The seller behind every token from now on (another eBay user). */
    setUser: (id: string) => { userId = id },
    userId: () => userId,
    optedInPrograms: (programs: string[]) => { optedIn = programs },
    /** Every Picture Services image is past its expiry from now on. */
    expireImages: () => { for (const k of images.keys()) images.set(k, nowMs - 1) },
    imageUrls: (): string[] => [...images.keys()],
    // ---- remote state ------------------------------------------------------------------------------------------------------------------
    seedOffer,
    item: (sku: string): FakeItem | undefined => items.get(sku),
    items: (): FakeItem[] => [...items.values()],
    offers: (): FakeOffer[] => [...offers.values()],
    offer: (sku: string, marketplaceId?: string): FakeOffer | undefined => [...offers.values()].find((o) => o.sku === sku && (marketplaceId === undefined || o.marketplaceId === marketplaceId)),
    /** The owner edits the listing on ebay.com: fields change. */
    drift: (sku: string, change: { title?: string; quantity?: number; price?: string; status?: 'PUBLISHED' | 'UNPUBLISHED'; listingStatus?: string }) => {
      const o = [...offers.values()].find((x) => x.sku === sku)
      const i = items.get(sku)
      if (!o || !i) return
      if (change.title !== undefined) i.product.title = change.title
      if (change.quantity !== undefined) { i.availability.shipToLocationAvailability.quantity = change.quantity; o.availableQuantity = change.quantity }
      if (change.price !== undefined) o.pricingSummary = { price: { currency: o.pricingSummary?.price?.currency ?? 'EUR', value: change.price } }
      if (change.status !== undefined) o.status = change.status
      if (change.listingStatus !== undefined && o.listing) o.listing.listingStatus = change.listingStatus
    },
    deleteOffer: (sku: string) => { for (const [id, o] of offers) if (o.sku === sku) offers.delete(id) },
    failListing: (sku: string, on = true) => { if (on) unreadable.add(sku); else unreadable.delete(sku) },
    seedOrder,
    order: (id: string) => orders.get(id),
    failOrder: (id: string, on = true) => { const o = orders.get(id); if (o) o._unreadable = on },
    shortPages: (size: number | null) => { shortPageSize = size },
    duplicateOrders: (on: boolean) => { duplicateDelivery = on },
    /** The calls the adapter must never make. */
    deleteCalls: () => requests.filter((r) => r.method === 'DELETE'),
  }
}
