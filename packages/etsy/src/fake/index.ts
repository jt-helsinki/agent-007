// In-process fake of the Etsy Open API v3 (task E04), exposed as a `FetchLike`. It is the adapter's only test double: no socket, no timer, no
// randomness (injected clock, counters for ids), no dependency. Its shapes and rules follow the OpenAPI schemas the adapter reads; every rule it
// ENFORCES is one the adapter must satisfy (scopes, form versus JSON bodies, the draft-to-active transition, SKU in the inventory). Rules that
// are invented for the fake (limits Etsy does not publish) are marked [fake] and documented in docs/etsy-adapter.md. It proves the adapter's
// logic against its own reading of the spec; it does NOT prove Etsy behaves this way.
import { createHash } from 'node:crypto'
import { ETSY_API_BASE, ETSY_TOKEN_URL, type EtsyAppKey, type FetchLike } from '../http.ts'
import {
  FAKE_LEAVES, FAKE_PROCESSING_PROFILES, FAKE_PROPERTIES, FAKE_RETURN_POLICIES, FAKE_SHIPPING_PROFILES, FAKE_TAXONOMY, WHEN_MADE, WHO_MADE,
} from './data.ts'

export { FAKE_LEAVES, FAKE_PROCESSING_PROFILES, FAKE_PROPERTIES, FAKE_RETURN_POLICIES, FAKE_SHIPPING_PROFILES, FAKE_TAXONOMY } from './data.ts'

/** Personal data a real receipt carries and the adapter must never pass on. Tests assert none of it reaches an order, error or log. */
export const FAKE_BUYER_DECOYS = ['Decoy Buyer', 'decoy.buyer@example.com', '1 Decoy Street', 'Decoyville', '99999-DECOY'] as const

export type Money = { amount: number; divisor: number; currency_code: string }
type Img = { id: number; rank: number; bytes: number; type: string }
type Offering = { offering_id: number; quantity: number; is_enabled: boolean; is_deleted: boolean; price: Money; readiness_state_id: number | null }
type PropertyValue = { property_id: number; property_name: string | null; scale_id: number | null; scale_name: string | null; value_ids: number[]; values: string[] }
type Product = { product_id: number; sku: string | null; is_deleted: boolean; offerings: Offering[]; property_values: PropertyValue[] }

export type ListingState = 'draft' | 'active' | 'inactive' | 'sold_out' | 'expired' | 'removed'
export type FakeListing = {
  id: number
  state: ListingState
  title: string
  description: string
  price: Money | null
  quantity: number | null
  taxonomyId: number | null
  shippingProfileId: number | null
  returnPolicyId: number | null
  readinessStateId: number | null
  whoMade: string | null
  whenMade: string | null
  isSupply: boolean | null
  tags: string[]
  materials: string[]
  inventory: { products: Product[] } | null
  images: Img[]
  properties: Map<number, { valueIds: number[]; values: string[] }>
  createdAt: number
  updatedAt: number
  stateAt: number
  /** The listing read answers 500 (fault of the read path only). */
  unreadable: boolean
}

export type FakeReceiptInit = {
  id?: number
  updatedAt?: number | Date
  createdAt?: number | Date
  status?: string
  isPaid?: boolean
  isShipped?: boolean
  buyerUserId?: number
  country?: string
  lines?: { listingId?: number; sku?: string | null; title?: string; quantity?: number; price?: Money; transactionId?: number }[]
  total?: Money
}
type Receipt = {
  id: number; updatedAt: number; createdAt: number; status: string; isPaid: boolean; isShipped: boolean; buyerUserId: number; country: string
  lines: { transactionId: number; listingId: number | null; sku: string | null; title: string; quantity: number; price: Money }[]
  total: Money; unreadable: boolean
}

export type FaultSpec = {
  readonly method: string
  /** Matched against the path under `/v3/application` (or `/token` for the token endpoint). */
  readonly path: RegExp
  /** Extra condition on the parsed form or JSON body. */
  readonly body?: (form: Readonly<Record<string, string>>, json: unknown) => boolean
  /** status: answered with this status, nothing applied. network: the call fails before it is processed. timeout_after_write: processed, then the answer is lost. */
  readonly kind: 'status' | 'network' | 'timeout_after_write'
  readonly status?: number
  readonly retryAfter?: number
  /** Provider text of the `error` field. */
  readonly text?: string
  /** How many matching requests it affects (default 1). */
  readonly times?: number
}

export type FakeRequest = {
  readonly method: string
  readonly path: string
  readonly query: Readonly<Record<string, string>>
  readonly form: Readonly<Record<string, string>>
  readonly json: unknown
  readonly multipart: readonly string[]
  readonly status: number
  readonly keyOk: boolean
  readonly bearer: boolean
}

export type FakeEtsyOptions = {
  keystring?: string
  sharedSecret?: string
  shopId?: number
  userId?: number
  currency?: string
  /** Start of the fake clock (default 2026-01-15T12:00:00Z). */
  start?: Date
  accessTtlSeconds?: number
}

export type SeedListing = {
  state?: ListingState
  title?: string
  sku?: string | null
  price?: Money
  quantity?: number
  taxonomyId?: number
  materials?: string[]
  images?: number
  /** Two products (a variation): the adapter must refuse to write its inventory. */
  variations?: boolean
}

export const FAKE_SCOPES = ['shops_r', 'listings_r', 'listings_w', 'transactions_r'] as const
const LISTING_STATE_SET: readonly string[] = ['draft', 'active', 'inactive', 'sold_out', 'expired', 'removed']
const IMAGE_MAX = 20 // spec
const IMAGE_BYTES_MAX = 10 * 1024 * 1024 // [fake] spec states none; mirrors the adapter bound
const TITLE_MAX = 140 // [fake] spec states none; mirrors the adapter bound
const TAGS_MAX = 13 // [fake]

type Res = { status: number; body?: unknown; headers?: Record<string, string> }
type Req = { method: string; path: string; query: URLSearchParams; form: Record<string, string>; json: unknown; multipart: FormData | null; apiKey: string | null; bearer: string | null }
type Token = { scopes: string[]; expiresAt: number; revoked: boolean }

const bad = (message: string): Res => ({ status: 400, body: { error: message } })
const csv = (text: string | undefined): string[] => (text === undefined || text.trim() === '' ? [] : text.split(',').map((s) => s.trim()))
const isInt = (text: string | undefined): text is string => text !== undefined && /^-?\d{1,15}$/.test(text)
const seconds = (value: number | Date): number => (typeof value === 'number' ? value : Math.floor(value.getTime() / 1000))

export type FakeEtsy = ReturnType<typeof createFakeEtsy>

export function createFakeEtsy(options: FakeEtsyOptions = {}) {
  const key: EtsyAppKey = { keystring: options.keystring ?? 'fakekeystring0123456789', sharedSecret: options.sharedSecret ?? 'fakesharedsecret9876543210' }
  const shopId = options.shopId ?? 55_000_001
  const userId = options.userId ?? 77_000_001
  const currency = options.currency ?? 'EUR'
  const divisor = currency === 'JPY' ? 1 : 100
  const ttl = options.accessTtlSeconds ?? 3600
  let nowMs = (options.start ?? new Date(Date.UTC(2026, 0, 15, 12, 0, 0))).getTime()
  const nowSec = () => Math.floor(nowMs / 1000)

  const listings = new Map<number, FakeListing>()
  const receipts = new Map<number, Receipt>()
  const faults: (FaultSpec & { left: number })[] = []
  const requests: FakeRequest[] = []
  const tokens = new Map<string, Token>()
  const refreshTokens = new Map<string, { scopes: string[]; used: boolean }>()
  const codes = new Map<string, { scopes: string[]; challenge: string; redirect: string; used: boolean }>()
  let nextListing = 1_000_000_001
  let nextReceipt = 2_000_000_001
  let nextTransaction = 3_000_000_001
  let nextImage = 4_000_000_001
  let nextProduct = 5_000_000_001
  let nextToken = 1
  let shortPageSize: number | null = null
  let duplicateDelivery = false
  let omitScope = false

  // ---- money ------------------------------------------------------------------------------------------------------------------------
  const exponent = divisor === 1 ? 0 : 2
  function parseDecimal(text: string | undefined): Money | null {
    const m = text === undefined ? null : /^(\d{1,12})(?:\.(\d{1,12}))?$/.exec(text)
    if (!m) return null
    const fraction = m[2] ?? ''
    if (fraction.length > exponent) return null
    return { amount: Number(m[1]) * divisor + Number(fraction.padEnd(exponent, '0') || '0'), divisor, currency_code: currency }
  }
  function fromNumber(n: unknown): Money | null {
    if (typeof n !== 'number' || !Number.isFinite(n)) return null
    const amount = Math.round(n * divisor)
    return Math.abs(amount / divisor - n) < 1e-9 ? { amount, divisor, currency_code: currency } : null
  }

  // ---- listings -----------------------------------------------------------------------------------------------------------------------
  const live = (l: FakeListing): Product[] => (l.inventory?.products ?? []).filter((p) => !p.is_deleted)
  const listingJson = (l: FakeListing) => ({
    listing_id: l.id, user_id: userId, shop_id: shopId, state: l.state, title: l.title, description: l.description, quantity: l.quantity, price: l.price,
    url: `https://www.etsy.com/listing/${l.id}/fake`, taxonomy_id: l.taxonomyId, shipping_profile_id: l.shippingProfileId, return_policy_id: l.returnPolicyId,
    readiness_state_id: l.readinessStateId, who_made: l.whoMade, when_made: l.whenMade, is_supply: l.isSupply, tags: l.tags, materials: l.materials,
    skus: live(l).map((p) => p.sku).filter((s): s is string => s !== null && s !== ''), created_timestamp: l.createdAt, updated_timestamp: l.updatedAt, state_timestamp: l.stateAt,
  })
  const touch = (l: FakeListing) => { l.updatedAt = nowSec() }
  const setState = (l: FakeListing, state: ListingState) => { l.state = state; l.stateAt = nowSec(); touch(l) }

  function product(sku: string | null, price: Money, quantity: number, readiness: number | null, values: PropertyValue[] = []): Product {
    return {
      product_id: nextProduct++, sku, is_deleted: false, property_values: values,
      offerings: [{ offering_id: nextProduct++, quantity, is_enabled: true, is_deleted: false, price, readiness_state_id: readiness }],
    }
  }

  function seedListing(init: SeedListing = {}): number {
    const id = nextListing++
    const price = init.price ?? { amount: 1999, divisor: 100, currency_code: currency }
    const quantity = init.quantity ?? 5
    const products: Product[] = []
    if (init.sku !== undefined && init.sku !== null) products.push(product(init.sku, price, quantity, null))
    if (init.variations) {
      products.length = 0
      products.push(
        product('VAR-S', price, quantity, null, [{ property_id: 300, property_name: 'Size', scale_id: null, scale_name: null, value_ids: [21], values: ['Small'] }]),
        product('VAR-M', price, quantity, null, [{ property_id: 300, property_name: 'Size', scale_id: null, scale_name: null, value_ids: [22], values: ['Medium'] }]),
      )
    }
    const l: FakeListing = {
      id, state: init.state ?? 'active', title: init.title ?? `Seeded listing ${id}`, description: 'Seeded by the fake.', price, quantity,
      taxonomyId: init.taxonomyId ?? 3, shippingProfileId: 5001, returnPolicyId: 9001, readinessStateId: 7001, whoMade: 'i_did', whenMade: 'made_to_order', isSupply: false,
      tags: [], materials: init.materials ?? [], inventory: products.length > 0 ? { products } : null,
      images: Array.from({ length: init.images ?? 1 }, (_, i) => ({ id: nextImage++, rank: i + 1, bytes: 10, type: 'image/jpeg' })),
      properties: new Map(), createdAt: nowSec(), updatedAt: nowSec(), stateAt: nowSec(), unreadable: false,
    }
    listings.set(id, l)
    return id
  }

  const TITLE_OK = /^[\p{L}\p{Nd}\p{P}\p{Sm}\p{Zs}™©®]*$/u
  const checkTitle = (title: string): string | null => {
    if (title.trim() === '') return 'title is required'
    if (title.length > TITLE_MAX) return 'title is too long'
    if (!TITLE_OK.test(title)) return 'title has a character that is not allowed'
    for (const mark of ['%', ':', '&', '+']) if (title.split(mark).length > 2) return `title may use ${mark} only once`
    return null
  }
  const leaf = (id: number) => (FAKE_LEAVES as readonly number[]).includes(id)
  const known = (id: number, list: readonly number[]) => list.includes(id)

  /** Shared field validation for create and PATCH; `f` holds only the fields present. Returns an error text or applies the fields to `l`. */
  function applyFields(l: FakeListing, f: Record<string, string>): Res | null {
    if (f.title !== undefined) { const e = checkTitle(f.title); if (e) return bad(e) }
    if (f.taxonomy_id !== undefined && !(isInt(f.taxonomy_id) && leaf(Number(f.taxonomy_id)))) return bad('taxonomy_id must be a leaf of the seller taxonomy')
    if (f.shipping_profile_id !== undefined && !(isInt(f.shipping_profile_id) && known(Number(f.shipping_profile_id), FAKE_SHIPPING_PROFILES.map((p) => p.shipping_profile_id)))) return bad('unknown shipping_profile_id')
    if (f.return_policy_id !== undefined && !(isInt(f.return_policy_id) && known(Number(f.return_policy_id), FAKE_RETURN_POLICIES.map((p) => p.return_policy_id)))) return bad('unknown return_policy_id')
    if (f.readiness_state_id !== undefined && !(isInt(f.readiness_state_id) && known(Number(f.readiness_state_id), FAKE_PROCESSING_PROFILES.map((p) => p.readiness_state_id)))) return bad('unknown readiness_state_id')
    if (f.who_made !== undefined && !WHO_MADE.includes(f.who_made)) return bad('invalid who_made')
    if (f.when_made !== undefined && !WHEN_MADE.includes(f.when_made)) return bad('invalid when_made')
    if (f.is_supply !== undefined && f.is_supply !== 'true' && f.is_supply !== 'false') return bad('is_supply must be a boolean')
    if (f.tags !== undefined && csv(f.tags).length > TAGS_MAX) return bad('too many tags')
    if (f.materials !== undefined && csv(f.materials).some((m) => !/^[\p{L}\p{N}\s]+$/u.test(m))) return bad('invalid materials')
    if (f.title !== undefined) l.title = f.title
    if (f.description !== undefined) l.description = f.description
    if (f.taxonomy_id !== undefined) l.taxonomyId = Number(f.taxonomy_id)
    if (f.shipping_profile_id !== undefined) l.shippingProfileId = Number(f.shipping_profile_id)
    if (f.return_policy_id !== undefined) l.returnPolicyId = Number(f.return_policy_id)
    if (f.readiness_state_id !== undefined) l.readinessStateId = Number(f.readiness_state_id)
    if (f.who_made !== undefined) l.whoMade = f.who_made
    if (f.when_made !== undefined) l.whenMade = f.when_made
    if (f.is_supply !== undefined) l.isSupply = f.is_supply === 'true'
    if (f.tags !== undefined) l.tags = csv(f.tags)
    if (f.materials !== undefined) l.materials = csv(f.materials)
    return null
  }

  function createDraft(req: Req): Res {
    const f = req.form
    for (const required of ['quantity', 'title', 'description', 'price', 'who_made', 'when_made', 'taxonomy_id', 'is_supply', 'shipping_profile_id']) {
      if (f[required] === undefined || f[required] === '') return bad(`${required} is required`)
    }
    if (!isInt(f.quantity) || Number(f.quantity) < 1 || Number(f.quantity) > 999) return bad('quantity must be 1 to 999')
    const price = parseDecimal(f.price)
    if (price === null || price.amount <= 0) return bad('price must be a positive decimal in the shop currency')
    const l: FakeListing = {
      id: nextListing, state: 'draft', title: '', description: '', price, quantity: Number(f.quantity), taxonomyId: null, shippingProfileId: null, returnPolicyId: null,
      readinessStateId: null, whoMade: null, whenMade: null, isSupply: null, tags: [], materials: [], inventory: null, images: [], properties: new Map(),
      createdAt: nowSec(), updatedAt: nowSec(), stateAt: nowSec(), unreadable: false,
    }
    const refused = applyFields(l, f)
    if (refused) return refused
    listings.set(nextListing++, l)
    return { status: 201, body: listingJson(l) }
  }

  function patchListing(l: FakeListing, req: Req): Res {
    const f = req.form
    if (l.state === 'removed' || l.state === 'sold_out' || l.state === 'expired') return bad('this listing cannot be edited')
    const target = f.state
    if (target !== undefined) {
      if (target !== 'active' && target !== 'inactive') return bad('state must be active or inactive')
      if (target === 'active' && l.state === 'draft') {
        if (l.images.length === 0) return bad('an image is required to activate a draft')
        if (l.inventory === null) return bad('the inventory must be set before activation')
      } else if (target === 'inactive' && l.state === 'draft') return bad('a draft cannot be deactivated')
    }
    const { state: _s, ...fields } = f
    const refused = applyFields(l, fields)
    if (refused) return refused
    if (target !== undefined && target !== l.state) setState(l, target)
    else if (Object.keys(fields).length > 0) touch(l)
    return { status: 200, body: listingJson(l) }
  }

  function putInventory(l: FakeListing, req: Req): Res {
    const json = req.json as { products?: { sku?: string | null; property_values?: PropertyValue[]; offerings?: { price?: unknown; quantity?: unknown; is_enabled?: unknown; readiness_state_id?: number | null }[] }[] } | null
    if (json === null || typeof json !== 'object' || !Array.isArray(json.products) || json.products.length === 0) return bad('products are required')
    const products: Product[] = []
    for (const p of json.products) {
      if (!Array.isArray(p.offerings) || p.offerings.length === 0) return bad('every product needs an offering')
      const offerings: Offering[] = []
      for (const o of p.offerings) {
        const price = fromNumber(o.price)
        if (price === null || price.amount <= 0) return bad('offering price must be a positive number')
        if (typeof o.quantity !== 'number' || !Number.isInteger(o.quantity) || o.quantity < 0 || o.quantity > 999) return bad('offering quantity must be 0 to 999')
        if (typeof o.is_enabled !== 'boolean') return bad('is_enabled is required')
        offerings.push({ offering_id: nextProduct++, quantity: o.quantity, is_enabled: o.is_enabled, is_deleted: false, price, readiness_state_id: o.readiness_state_id ?? null })
      }
      products.push({ product_id: nextProduct++, sku: p.sku ?? null, is_deleted: false, offerings, property_values: p.property_values ?? [] })
    }
    l.inventory = { products }
    const first = products[0]?.offerings[0]
    // The listing's price and quantity follow the inventory. `updated_timestamp` is NOT touched: nothing documents that an inventory write moves it.
    if (first) { l.price = first.price; l.quantity = first.quantity }
    return { status: 200, body: inventoryJson(l) }
  }
  const inventoryJson = (l: FakeListing) => ({ products: l.inventory?.products ?? [], price_on_property: [], quantity_on_property: [], sku_on_property: [], readiness_state_on_property: [] })

  // ---- receipts -----------------------------------------------------------------------------------------------------------------------
  function seedReceipt(init: FakeReceiptInit = {}): string {
    const id = init.id ?? nextReceipt++
    const updatedAt = seconds(init.updatedAt ?? nowSec())
    const lines = (init.lines ?? [{}]).map((line) => ({
      transactionId: line.transactionId ?? nextTransaction++, listingId: line.listingId ?? null, sku: line.sku === undefined ? null : line.sku,
      title: line.title ?? 'Sold item', quantity: line.quantity ?? 1, price: line.price ?? { amount: 1999, divisor: 100, currency_code: currency },
    }))
    const total = init.total ?? { amount: lines.reduce((sum, l) => sum + l.price.amount * l.quantity, 0), divisor, currency_code: currency }
    receipts.set(id, {
      id, updatedAt, createdAt: seconds(init.createdAt ?? updatedAt), status: init.status ?? 'paid', isPaid: init.isPaid ?? true, isShipped: init.isShipped ?? false,
      buyerUserId: init.buyerUserId ?? 88_000_001, country: init.country ?? 'FI', lines, total, unreadable: false,
    })
    return String(id)
  }
  const receiptJson = (r: Receipt) => ({
    receipt_id: r.id, receipt_type: 0, seller_user_id: userId, buyer_user_id: r.buyerUserId,
    // Personal data of a real receipt: present on purpose, must never reach the adapter's output.
    name: FAKE_BUYER_DECOYS[0], buyer_email: FAKE_BUYER_DECOYS[1], first_line: FAKE_BUYER_DECOYS[2], city: FAKE_BUYER_DECOYS[3], zip: FAKE_BUYER_DECOYS[4], message_from_buyer: 'private note',
    country_iso: r.country, status: r.status, is_paid: r.isPaid, is_shipped: r.isShipped,
    create_timestamp: r.createdAt, created_timestamp: r.createdAt, update_timestamp: r.updatedAt, updated_timestamp: r.updatedAt,
    grandtotal: r.total, subtotal: r.total, shipments: [], refunds: [],
    transactions: r.lines.map((t) => ({
      transaction_id: t.transactionId, title: t.title, quantity: t.quantity, listing_id: t.listingId, sku: t.sku, price: t.price, paid_timestamp: r.isPaid ? r.createdAt : null, buyer_user_id: r.buyerUserId,
    })),
  })

  function listReceipts(req: Req): Res {
    const q = req.query
    const limit = q.has('limit') ? Number(q.get('limit')) : 25
    const offset = q.has('offset') ? Number(q.get('offset')) : 0
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) return bad('limit must be 1 to 100 and offset 0 or more')
    const min = q.has('min_last_modified') ? Number(q.get('min_last_modified')) : null
    const max = q.has('max_last_modified') ? Number(q.get('max_last_modified')) : null
    if ((min !== null && (!Number.isInteger(min) || min < 946_684_800)) || (max !== null && !Number.isInteger(max))) return bad('invalid min_last_modified or max_last_modified')
    let rows = [...receipts.values()].filter((r) => (min === null || r.updatedAt >= min) && (max === null || r.updatedAt <= max))
    const order = q.get('sort_order') === 'desc' ? -1 : 1
    rows.sort((a, b) => order * (a.updatedAt - b.updatedAt || a.id - b.id))
    if (duplicateDelivery) rows = rows.flatMap((r, i) => (i % 2 === 1 ? [r, r] : [r]))
    const page = rows.slice(offset, offset + Math.min(limit, shortPageSize ?? limit))
    if (page.some((r) => r.unreadable)) return { status: 500, body: { error: 'internal error' } }
    return { status: 200, body: { count: rows.length, results: page.map(receiptJson) } }
  }

  // ---- tokens ---------------------------------------------------------------------------------------------------------------------------
  function issue(scopes: string[]): { access_token: string; refresh_token: string; expires_in: number; token_type: string; scope?: string } {
    const n = nextToken++
    const access = `${userId}.fakeaccess${String(n).padStart(4, '0')}${'x'.repeat(24)}`
    const refresh = `${userId}.fakerefresh${String(n).padStart(4, '0')}${'y'.repeat(24)}`
    tokens.set(access, { scopes, expiresAt: nowSec() + ttl, revoked: false })
    refreshTokens.set(refresh, { scopes, used: false })
    return { access_token: access, refresh_token: refresh, expires_in: ttl, token_type: 'Bearer', ...(omitScope ? {} : { scope: scopes.join(' ') }) }
  }
  const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')

  function tokenEndpoint(req: Req): Res {
    const f = req.form
    if (f.client_id !== key.keystring) return { status: 401, body: { error: 'invalid_client' } }
    if (f.grant_type === 'authorization_code') {
      const code = codes.get(f.code ?? '')
      if (!code || code.used) return { status: 400, body: { error: 'invalid_grant' } }
      code.used = true // single use, even on a failed verifier
      if (f.redirect_uri !== code.redirect) return { status: 400, body: { error: 'invalid_grant' } }
      if (f.code_verifier === undefined || challengeOf(f.code_verifier) !== code.challenge) return { status: 400, body: { error: 'invalid_grant' } }
      return { status: 200, body: issue(code.scopes) }
    }
    if (f.grant_type === 'refresh_token') {
      const refresh = refreshTokens.get(f.refresh_token ?? '')
      if (!refresh || refresh.used) return { status: 400, body: { error: 'invalid_grant' } }
      refresh.used = true // rotation: the old refresh token is dead from now on
      return { status: 200, body: issue(refresh.scopes) }
    }
    return { status: 400, body: { error: 'unsupported_grant_type' } }
  }

  // ---- routing ------------------------------------------------------------------------------------------------------------------------
  type Handler = (m: RegExpExecArray, req: Req) => Res
  const own = (shop: string | undefined): boolean => Number(shop) === shopId
  const withListing = (id: string | undefined, fn: (l: FakeListing) => Res): Res => {
    const l = listings.get(Number(id))
    if (!l) return { status: 404, body: { error: 'listing not found' } }
    if (l.unreadable) return { status: 500, body: { error: 'internal error' } }
    return fn(l)
  }
  const page = (req: Req, total: number): { limit: number; offset: number } | Res => {
    const limit = req.query.has('limit') ? Number(req.query.get('limit')) : 25
    const offset = req.query.has('offset') ? Number(req.query.get('offset')) : 0
    return Number.isInteger(limit) && limit >= 1 && limit <= 100 && Number.isInteger(offset) && offset >= 0 && total >= 0 ? { limit, offset } : bad('limit must be 1 to 100 and offset 0 or more')
  }

  // [method, path, scope ('public' = API key only), handler]
  const routes: [string, RegExp, string, Handler][] = [
    ['GET', /^\/users\/me$/, 'shops_r', () => ({ status: 200, body: { user_id: userId, shop_id: shopId } })],
    ['GET', /^\/shops\/(\d+)$/, 'shops_r', (m) => (own(m[1]) ? { status: 200, body: { shop_id: shopId, shop_name: 'FakeShop', currency_code: currency, user_id: userId } } : { status: 404, body: { error: 'shop not found' } })],
    ['GET', /^\/seller-taxonomy\/nodes$/, 'public', () => ({ status: 200, body: { count: FAKE_TAXONOMY.length, results: FAKE_TAXONOMY } })],
    ['GET', /^\/seller-taxonomy\/nodes\/(\d+)\/properties$/, 'public', (m) => (Number(m[1]) >= 1 && Number(m[1]) <= 7 ? { status: 200, body: { count: FAKE_PROPERTIES.length, results: FAKE_PROPERTIES } } : { status: 404, body: { error: 'taxonomy node not found' } })],
    ['GET', /^\/shops\/(\d+)\/shipping-profiles$/, 'shops_r', (m) => (own(m[1]) ? { status: 200, body: { count: FAKE_SHIPPING_PROFILES.length, results: FAKE_SHIPPING_PROFILES } } : { status: 404, body: { error: 'shop not found' } })],
    ['GET', /^\/shops\/(\d+)\/readiness-state-definitions$/, 'shops_r', (m, req) => {
      if (!own(m[1])) return { status: 404, body: { error: 'shop not found' } }
      const p = page(req, FAKE_PROCESSING_PROFILES.length)
      if ('status' in p) return p
      return { status: 200, body: { count: FAKE_PROCESSING_PROFILES.length, results: FAKE_PROCESSING_PROFILES.slice(p.offset, p.offset + p.limit) } }
    }],
    ['GET', /^\/shops\/(\d+)\/policies\/return$/, 'shops_r', (m) => (own(m[1]) ? { status: 200, body: { count: FAKE_RETURN_POLICIES.length, results: FAKE_RETURN_POLICIES } } : { status: 404, body: { error: 'shop not found' } })],
    ['GET', /^\/shops\/(\d+)\/listings$/, 'listings_r', (m, req) => {
      if (!own(m[1])) return { status: 404, body: { error: 'shop not found' } }
      const state = req.query.get('state') ?? 'active'
      if (!LISTING_STATE_SET.includes(state)) return bad('invalid state')
      const rows = [...listings.values()].filter((l) => l.state === state).sort((a, b) => a.id - b.id)
      const p = page(req, rows.length)
      if ('status' in p) return p
      return { status: 200, body: { count: rows.length, results: rows.slice(p.offset, p.offset + p.limit).map(listingJson) } }
    }],
    ['POST', /^\/shops\/(\d+)\/listings$/, 'listings_w', (m, req) => (own(m[1]) ? createDraft(req) : { status: 404, body: { error: 'shop not found' } })],
    ['GET', /^\/listings\/batch$/, 'listings_r', (_m, req) => {
      // Only ACTIVE listings are public (spec): the adapter must read the others one by one.
      const ids = csv(req.query.get('listing_ids') ?? '')
      if (ids.length === 0 || ids.length > 100 || !ids.every((i) => isInt(i))) return bad('listing_ids must hold 1 to 100 ids')
      const rows = ids.map((i) => listings.get(Number(i))).filter((l): l is FakeListing => l !== undefined && l.state === 'active' && !l.unreadable)
      return { status: 200, body: { count: rows.length, results: rows.map(listingJson) } }
    }],
    ['GET', /^\/listings\/(\d+)$/, 'listings_r', (m) => withListing(m[1], (l) => ({ status: 200, body: listingJson(l) }))],
    // A listing delete exists on Etsy and needs `listings_d`, which the adapter never asks for (decision #132): it must never be called.
    ['DELETE', /^\/listings\/(\d+)$/, 'listings_d', (m) => (listings.delete(Number(m[1])) ? { status: 204 } : { status: 404, body: { error: 'listing not found' } })],
    ['PATCH', /^\/shops\/(\d+)\/listings\/(\d+)$/, 'listings_w', (m, req) => (own(m[1]) ? withListing(m[2], (l) => patchListing(l, req)) : { status: 404, body: { error: 'shop not found' } })],
    ['GET', /^\/listings\/(\d+)\/inventory$/, 'listings_r', (m) => withListing(m[1], (l) => (l.inventory === null ? { status: 404, body: { error: 'no inventory' } } : { status: 200, body: inventoryJson(l) }))],
    ['PUT', /^\/listings\/(\d+)\/inventory$/, 'listings_w', (m, req) => withListing(m[1], (l) => putInventory(l, req))],
    ['GET', /^\/listings\/(\d+)\/images$/, 'listings_r', (m) => withListing(m[1], (l) => ({ status: 200, body: { count: l.images.length, results: [...l.images].sort((a, b) => a.rank - b.rank).map((i) => ({ listing_image_id: i.id, rank: i.rank })) } }))],
    ['POST', /^\/shops\/(\d+)\/listings\/(\d+)\/images$/, 'listings_w', (m, req) => (own(m[1]) ? withListing(m[2], (l) => {
      const file = req.multipart?.get('image')
      if (!(file instanceof Blob)) return bad('image is required')
      if (file.type !== 'image/jpeg' && file.type !== 'image/png') return bad('unsupported image type')
      if (file.size < 1 || file.size > IMAGE_BYTES_MAX) return bad('image size is not accepted')
      if (l.images.length >= IMAGE_MAX) return bad('too many images')
      const rank = Number(req.multipart?.get('rank') ?? l.images.length + 1)
      if (!Number.isInteger(rank) || rank < 1) return bad('invalid rank')
      const img: Img = { id: nextImage++, rank, bytes: file.size, type: file.type }
      l.images.push(img)
      return { status: 201, body: { listing_id: l.id, listing_image_id: img.id, rank } }
    }) : { status: 404, body: { error: 'shop not found' } })],
    ['DELETE', /^\/shops\/(\d+)\/listings\/(\d+)\/images\/(\d+)$/, 'listings_w', (m) => (own(m[1]) ? withListing(m[2], (l) => {
      const at = l.images.findIndex((i) => i.id === Number(m[3]))
      if (at < 0) return { status: 404, body: { error: 'image not found' } }
      l.images.splice(at, 1)
      return { status: 204 }
    }) : { status: 404, body: { error: 'shop not found' } })],
    ['PUT', /^\/shops\/(\d+)\/listings\/(\d+)\/properties\/(\d+)$/, 'listings_w', (m, req) => (own(m[1]) ? withListing(m[2], (l) => {
      const prop = FAKE_PROPERTIES.find((p) => p.property_id === Number(m[3]))
      if (!prop || prop.supports_attributes === false) return bad('unknown property')
      const valueIds = csv(req.form.value_ids).map(Number)
      if (valueIds.length === 0 || valueIds.some((v) => !(prop.possible_values ?? []).some((p) => p.value_id === v))) return bad('unknown property value')
      if (valueIds.length > 1 && prop.is_multivalued !== true) return bad('this property takes one value')
      l.properties.set(prop.property_id, { valueIds, values: csv(req.form.values) })
      return { status: 200, body: { property_id: prop.property_id, value_ids: valueIds, values: csv(req.form.values) } }
    }) : { status: 404, body: { error: 'shop not found' } })],
    ['GET', /^\/shops\/(\d+)\/receipts$/, 'transactions_r', (m, req) => (own(m[1]) ? listReceipts(req) : { status: 404, body: { error: 'shop not found' } })],
    ['GET', /^\/shops\/(\d+)\/receipts\/(\d+)$/, 'transactions_r', (m) => {
      if (!own(m[1])) return { status: 404, body: { error: 'shop not found' } }
      const r = receipts.get(Number(m[2]))
      if (!r) return { status: 404, body: { error: 'receipt not found' } }
      return r.unreadable ? { status: 500, body: { error: 'internal error' } } : { status: 200, body: receiptJson(r) }
    }],
  ]

  function authorise(req: Req, scope: string): Res | null {
    if (req.apiKey !== `${key.keystring}:${key.sharedSecret}`) return { status: 403, body: { error: 'Invalid API key.' } }
    if (scope === 'public') return null
    const token = req.bearer === null ? undefined : tokens.get(req.bearer)
    if (!token || token.revoked || token.expiresAt <= nowSec()) return { status: 401, body: { error: 'The access token is invalid or has expired.' } }
    if (!token.scopes.includes(scope)) return { status: 403, body: { error: `The access token is missing the required scope ${scope}.` } }
    return null
  }

  function route(req: Req): Res {
    if (req.path === '/token') return req.method === 'POST' ? tokenEndpoint(req) : { status: 405, body: { error: 'method not allowed' } }
    for (const [method, pattern, scope, handler] of routes) {
      if (method !== req.method) continue
      const m = pattern.exec(req.path)
      if (!m) continue
      return authorise(req, scope) ?? handler(m, req)
    }
    return { status: 404, body: { error: 'no such route' } }
  }

  // ---- the fetch ----------------------------------------------------------------------------------------------------------------------
  function parse(url: string, init: RequestInit): Req {
    const headers = new Headers(init.headers as Record<string, string> | undefined)
    let path: string
    let u: URL
    if (url.startsWith(ETSY_TOKEN_URL)) { u = new URL(url); path = '/token' } else if (url.startsWith(ETSY_API_BASE)) { u = new URL(url); path = u.pathname.slice('/v3/application'.length) } else throw new TypeError('unexpected host')
    const form: Record<string, string> = {}
    let json: unknown = null
    let multipart: FormData | null = null
    const body = init.body
    if (typeof body === 'string') {
      if ((headers.get('content-type') ?? '').startsWith('application/json')) json = JSON.parse(body)
      else for (const [k, v] of new URLSearchParams(body)) form[k] = v
    } else if (body instanceof FormData) multipart = body
    const auth = headers.get('authorization')
    return { method: (init.method ?? 'GET').toUpperCase(), path, query: u.searchParams, form, json, multipart, apiKey: headers.get('x-api-key'), bearer: auth?.startsWith('Bearer ') ? auth.slice(7) : null }
  }

  const fetchImpl: FetchLike = async (url, init) => {
    const req = parse(url, init)
    const fault = faults.find((f) => f.left > 0 && f.method === req.method && f.path.test(req.path) && (f.body?.(req.form, req.json) ?? true))
    if (fault) fault.left -= 1
    const log = (status: number) => requests.push({
      method: req.method, path: req.path, query: Object.fromEntries(req.query), form: req.form, json: req.json,
      multipart: req.multipart === null ? [] : [...req.multipart.keys()], status, keyOk: req.apiKey === `${key.keystring}:${key.sharedSecret}`, bearer: req.bearer !== null,
    })
    if (fault?.kind === 'network') { log(0); throw new TypeError('fetch failed') }
    if (fault?.kind === 'status') {
      log(fault.status ?? 500)
      return new Response(JSON.stringify({ error: fault.text ?? 'fault' }), { status: fault.status ?? 500, headers: { 'content-type': 'application/json', ...(fault.retryAfter === undefined ? {} : { 'retry-after': String(fault.retryAfter) }) } })
    }
    const res = route(req)
    log(res.status)
    if (fault?.kind === 'timeout_after_write') throw new TypeError('fetch failed') // applied above; the answer never arrives
    return res.status === 204 || res.body === undefined ? new Response(null, { status: res.status }) : new Response(JSON.stringify(res.body), { status: res.status, headers: { 'content-type': 'application/json', ...res.headers } })
  }

  const view = (l: FakeListing): FakeListing => l
  return {
    fetch: fetchImpl,
    key,
    shopId,
    userId,
    currency,
    requests,
    clock: { now: () => new Date(nowMs), advance: (s: number) => { nowMs += s * 1000 } },
    /** Arms a one-shot (or `times`) fault. */
    fault: (spec: FaultSpec) => { faults.push({ ...spec, left: spec.times ?? 1 }) },
    clearFaults: () => { faults.length = 0 },
    /** Tokens as if the owner had completed the flow with these scopes (the token endpoint is exercised separately). */
    grant: (scopes: readonly string[] = FAKE_SCOPES) => {
      const t = issue([...scopes])
      return { accessToken: t.access_token, refreshToken: t.refresh_token, accessExpiresAt: new Date((nowSec() + ttl) * 1000).toISOString(), scopes: [...scopes] }
    },
    /** What the owner's browser does at the connect URL: checks it like Etsy would and returns the authorisation code. */
    authorize: (authorizationUrl: string): string => {
      const u = new URL(authorizationUrl)
      const p = u.searchParams
      if (u.origin + u.pathname !== 'https://www.etsy.com/oauth/connect') throw new Error('not the Etsy connect URL')
      if (p.get('response_type') !== 'code' || p.get('client_id') !== key.keystring) throw new Error('bad client or response type')
      if (p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge')) throw new Error('PKCE S256 is required')
      const code = `fakecode${codes.size + 1}`
      codes.set(code, { scopes: (p.get('scope') ?? '').split(' ').filter(Boolean), challenge: p.get('code_challenge') as string, redirect: p.get('redirect_uri') as string, used: false })
      return code
    },
    /** Every current access token stops working (401); refresh tokens stay valid. */
    revokeTokens: () => { for (const t of tokens.values()) t.revoked = true },
    omitScopeInTokenAnswer: (on: boolean) => { omitScope = on },
    // ---- remote state ------------------------------------------------------------------------------------------------------------------
    seedListing,
    listing: (id: number | string): FakeListing | undefined => { const l = listings.get(Number(id)); return l ? view(l) : undefined },
    listings: (): FakeListing[] => [...listings.values()],
    setState: (id: number | string, state: ListingState) => { const l = listings.get(Number(id)); if (l) setState(l, state) },
    /** The owner edits the listing on etsy.com: fields change and `updated_timestamp` moves. */
    drift: (id: number | string, change: Partial<Pick<FakeListing, 'title' | 'description' | 'price' | 'quantity' | 'tags'>>) => {
      const l = listings.get(Number(id))
      if (!l) return
      Object.assign(l, change)
      if (l.inventory !== null && (change.price !== undefined || change.quantity !== undefined)) {
        const o = l.inventory.products[0]?.offerings[0]
        if (o && change.price) o.price = change.price
        if (o && change.quantity !== undefined && change.quantity !== null) o.quantity = change.quantity
      }
      touch(l)
    },
    deleteListing: (id: number | string) => listings.delete(Number(id)),
    failListing: (id: number | string, on = true) => { const l = listings.get(Number(id)); if (l) l.unreadable = on },
    seedReceipt,
    receipt: (id: number | string) => receipts.get(Number(id)),
    failReceipt: (id: number | string, on = true) => { const r = receipts.get(Number(id)); if (r) r.unreadable = on },
    shortPages: (size: number | null) => { shortPageSize = size },
    duplicateReceipts: (on: boolean) => { duplicateDelivery = on },
  }
}
