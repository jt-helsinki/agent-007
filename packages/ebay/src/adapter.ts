// The eBay adapter (task E02; owner decisions on #49). Implements the operations its manifest declares against eBay's Inventory, Account, Fulfillment, Taxonomy and
// Media APIs, through injected collaborators only: `fetch`, the account-bound credential vault (M03), a media reader for image bytes, a clock. No environment, no global
// fetch, no logging. Built and tested against the in-process fake eBay API (`@marketplace/ebay/fake`), NOT against eBay.
//
// Rules that are not obvious from the contracts:
//  - Our SKU is eBay's inventory SKU and the natural key; `ref.listingId` IS the SKU and `ref.offerId` the offer. NO delete endpoint is ever called: `listing.end` is
//    withdrawOffer (the offer stays UNPUBLISHED), `listing.relist` is publishOffer on that offer.
//  - The Inventory API has no idempotency key and no conditional write. Every write first READS the listing and compares the expected revision; a write whose effect
//    is already visible under a moved revision is answered as a replay. createOrReplaceInventoryItem and updateOffer REPLACE the whole record, so a change reads the
//    record, changes what it owns and writes the rest back.
//  - Create = images (Picture Services), inventory item, offer, publish. A repeated create reads the offers of the SKU first: an offer that is provably ours (a
//    remembered `pending_create` id, or an UNPUBLISHED offer that carries what this attempt writes) is the earlier attempt and is adopted; anything else with that SKU is
//    `duplicate` (decision #143: the owner adopts it, never the adapter). An inventory item with the SKU and NO offer is an orphan of an interrupted attempt and is rewritten.
import { createHash, randomUUID } from 'node:crypto'
import { canonicalJson } from '@marketplace/domain'
import {
  err, failure, issue, ok,
  type AccountContext, type AccountVault, type AttributeDefinition, type AuthGrant, type AuthRefresh, type AuthStart, type CapabilityManifest, type Category,
  type ConnectionHealth, type ListingDraft, type ListingPatch, type ListingWriteResult, type MarketplaceAdapter, type NormalizedOrder, type Policy, type RemoteListing,
  type Result, type ValidationIssue, type ValidationReport, type VaultReadResult,
} from '@marketplace/integrations'
import { z } from 'zod'
import { createHttp, EBAY_CONSENT_URLS, EbayFailure, fail, type Call, type EbayEnvironment, type EbayKeyset, type FetchLike, type Http } from './http.ts'
import { aspectsOf, isCategoryId, isEbaySku, localDraftIssues, MARKETPLACE_ID, marketplaceIssues, patchIssues, readProviderFields } from './listing-fields.ts'
import { EBAY_APP_SCOPE, EBAY_ITEM_PAGE_SIZE, EBAY_ORDER_PAGE_SIZE, EBAY_QUANTITY_MAX, EBAY_QUANTITY_MIN, ebayManifest } from './manifest.ts'
import { amountOf, listingFromEbay, MappingError, orderFromEbay, revisionOf } from './mapping.ts'
import { aspectIssues, attributesOf, categoryOfSubtree, CONDITIONS, summaryOfSuggestion } from './taxonomy.ts'
import * as W from './wire.ts'

/** Image bytes by image id (the worker gives a storage-backed reader). `not_found` refuses the listing data; `unavailable` is retried. */
export type MediaReader = {
  /** `accountId` is the account the read is for: a storage-backed reader derives the workspace from it, so an image id of another workspace is `not_found`. */
  read(imageId: string, signal?: AbortSignal, accountId?: string): Promise<{ readonly ok: true; readonly bytes: Uint8Array; readonly mimeType: string } | { readonly ok: false; readonly code: 'not_found' | 'unavailable' }>
}

export type EbayKeysets = { readonly sandbox?: EbayKeyset; readonly production?: EbayKeyset }
export type RecordedOutcome = { readonly fingerprint: string; readonly listing: RemoteListing }
export type PendingCreate = { readonly fingerprint: string; readonly id: string }
type MaybeAsync<T> = T | Promise<T>
/** Keyed by account and a key of the adapter's own: `<operation> <idempotency key>` (a key is printable ASCII without spaces, and a persistent store cannot hold NUL). A persistent implementation is async; the in-memory one is not. */
export type BoundedStore<V> = { get(accountId: string, key: string): MaybeAsync<V | undefined>; set(accountId: string, key: string, value: V): MaybeAsync<void> }
export type IdempotencyStore<V = RecordedOutcome> = BoundedStore<V>
/** Holds the offer id of a create that got that far: lets a retry find an offer whose publish answer was lost. */
export type PendingCreateStore = BoundedStore<PendingCreate>

/** A bounded in-memory store (oldest entries leave first). Survives only the provider object, by design. */
export function createMemoryIdempotencyStore<V = RecordedOutcome>(capacity = 2000): BoundedStore<V> {
  const entries = new Map<string, V>()
  return {
    get: (accountId, key) => entries.get(`${accountId}\u0000${key}`),
    set(accountId, rawKey, value) {
      const key = `${accountId}\u0000${rawKey}`
      entries.delete(key)
      entries.set(key, value)
      while (entries.size > capacity) entries.delete(entries.keys().next().value as string)
    },
  }
}

/** State shared by every adapter a provider builds: the outcome stores, the application tokens (per environment) and the taxonomy caches. */
export type EbayShared = {
  readonly idempotency: IdempotencyStore
  readonly pendingCreates: PendingCreateStore
  readonly appTokens: Map<EbayEnvironment, { token: string; expiresAt: number }>
  readonly treeIds: Map<string, { at: number; id: string }>
  readonly aspects: Map<string, { at: number; list: W.EbayAspect[] }>
}
export type EbayStores = { readonly idempotency?: IdempotencyStore; readonly pendingCreates?: PendingCreateStore }
export const createEbayShared = (stores: EbayStores = {}): EbayShared => ({
  idempotency: stores.idempotency ?? createMemoryIdempotencyStore(),
  pendingCreates: stores.pendingCreates ?? createMemoryIdempotencyStore<PendingCreate>(),
  appTokens: new Map(),
  treeIds: new Map(),
  aspects: new Map(),
})

export type EbayAdapterDeps = {
  readonly fetch: FetchLike
  readonly keysets: EbayKeysets
  readonly vault: AccountVault
  readonly media: MediaReader
  readonly now?: () => Date
  /** A NEW credential reference per grant and refresh (M03 rule). Default `ebay/<accountId>/<uuid>`. */
  readonly newCredentialRef?: (accountId: string) => string
  readonly timeoutMs?: number
  readonly shared?: EbayShared
  readonly manifest?: CapabilityManifest
}

const INV = '/sell/inventory/v1'
const ACC = '/sell/account/v1'
const FUL = '/sell/fulfillment/v1'
const MEDIA = '/commerce/media/v1_beta'
const TAX = '/commerce/taxonomy/v1'
const IDENTITY = '/commerce/identity/v1/user/'

const CACHE_MS = 6 * 60 * 60 * 1000
/** The application token is renewed this long before it expires. */
const APP_TOKEN_MARGIN_MS = 5 * 60 * 1000
/** [D] getOrders: a time range is limited to two years; the adapter stays a little inside it. */
const ORDER_HORIZON_MS = 700 * 24 * 60 * 60 * 1000
/** [D] getOrders without a filter returns the last 90 days; with no `updatedSince` the adapter asks for the same window. */
const ORDER_DEFAULT_WINDOW_MS = 90 * 24 * 60 * 60 * 1000
const MAX_LIST_SKIPS = 10
/** Offer fields `updateOffer` accepts back ([D] EbayOfferDetailsWithId); read-only ones (offerId, sku, marketplaceId, format, status, listing) are never sent. */
const OFFER_KEYS = [
  'availableQuantity', 'categoryId', 'charity', 'extendedProducerResponsibility', 'hideBuyerDetails', 'includeCatalogProductDetails', 'listingDescription', 'listingDuration', 'listingPolicies',
  'listingStartDate', 'lotSize', 'merchantLocationKey', 'pricingSummary', 'quantityLimitPerBuyer', 'regulatory', 'secondaryCategoryId', 'storeCategoryNames', 'tax',
] as const
/** Inventory item fields `createOrReplaceInventoryItem` accepts back ([D] InventoryItem). */
const ITEM_KEYS = ['availability', 'condition', 'conditionDescription', 'conditionDescriptors', 'packageWeightAndSize', 'product'] as const
/** Publish errors that mean "the photos are not usable" ([D] 25014, 25015, 25501): Picture Services images can expire ([U]). */
const IMAGE_ERROR_IDS = ['ebay_25014', 'ebay_25015', 'ebay_25501']

type Remote = { readonly item: W.EbayItem | null; readonly offer: W.EbayOffer }
type Obj = Record<string, unknown>

const sha = (value: unknown) => createHash('sha256').update(canonicalJson(value as never)).digest('hex')
const canon = (value: unknown) => canonicalJson(value as never)
const parse = <S extends z.ZodType>(schema: S, body: unknown): z.output<S> => schema.parse(body)
const errorsOf = (issues: readonly ValidationIssue[]) => issues.some((i) => i.severity === 'error')
const reject = (issues: readonly ValidationIssue[]): never => fail('validation_rejected', { issues: issues.slice(0, 100) })
const pick = (source: Obj, keys: readonly string[]): Obj => Object.fromEntries(keys.filter((k) => source[k] !== undefined && source[k] !== null).map((k) => [k, source[k]]))

export function createEbayAdapter(deps: EbayAdapterDeps): MarketplaceAdapter {
  const environments = (['sandbox', 'production'] as const).filter((e) => deps.keysets[e] !== undefined)
  const manifest = deps.manifest ?? ebayManifest(environments)
  const shared = deps.shared ?? createEbayShared()
  const http: Http = createHttp({ fetch: deps.fetch, timeoutMs: deps.timeoutMs ?? 60_000 })
  const now = (ctx?: AccountContext) => ctx?.now?.() ?? deps.now?.() ?? new Date()
  const newRef = deps.newCredentialRef ?? ((accountId: string) => `ebay/${accountId}/${randomUUID()}`)

  // ---- plumbing ------------------------------------------------------------------------------------------------------------------------
  async function run<T>(write: boolean, body: () => Promise<T>): Promise<Result<T>> {
    try {
      return ok(await body())
    } catch (thrown) {
      if (thrown instanceof EbayFailure) return failure(thrown.error)
      // An answer we cannot read (unexpected shape or money): after a write it may have been applied.
      if (thrown instanceof MappingError) return err('internal', { providerCode: thrown.code, outcomeUnknown: write })
      if (thrown instanceof z.ZodError) return err('internal', { providerCode: 'response_shape', outcomeUnknown: write })
      throw thrown // callOperation turns it into `internal`
    }
  }

  /** Keyset and host family of the account's environment. The manifest lists only configured environments, so this is a second line of defence. */
  function envOf(ctx: AccountContext): { env: EbayEnvironment; keyset: EbayKeyset } {
    const env = ctx.scope.environment
    const keyset = env === 'sandbox' || env === 'production' ? deps.keysets[env] : undefined
    if (keyset === undefined || (env !== 'sandbox' && env !== 'production')) return reject([issue('scope.environment', 'environment_unsupported', 'error', 'No eBay keyset is configured for this environment.')])
    return { env, keyset }
  }
  /** The marketplace (site) is the account's region: never a default. */
  function marketplaceOf(ctx: AccountContext): string {
    const region = ctx.scope.region
    if (region === null || !MARKETPLACE_ID.test(region)) return reject(marketplaceIssues(region))
    return region
  }

  /** Vault codes per the adapter rule (docs/credential-vault.md): nothing stored = reconnect; an unreadable vault is the operator's problem. */
  const vaultFailure = (read: Extract<VaultReadResult, { ok: false }> | null): never => {
    const code = read === null ? 'credential_not_found' : read.code
    if (code === 'credential_not_found' || code === 'credential_invalid') return fail('auth_expired', { providerCode: code })
    return fail('unavailable', { message: 'The credential vault is unavailable.', providerCode: code })
  }
  async function secretsOf(ctx: AccountContext) {
    const ref = ctx.scope.credentialRef
    const read = ref === null ? null : await deps.vault.read(ref)
    if (read === null || !read.ok) return vaultFailure(read === null ? null : read)
    return read.secrets
  }
  async function tokenOf(ctx: AccountContext): Promise<string> {
    const secrets = await secretsOf(ctx)
    const expires = secrets.accessExpiresAt === null ? null : Date.parse(secrets.accessExpiresAt)
    if (expires !== null && Number.isFinite(expires) && expires <= now(ctx).getTime()) return fail('auth_expired', { providerCode: 'token_expired' })
    return secrets.accessToken
  }

  /** The application token (client credentials) for taxonomy calls: cached per environment until shortly before it expires, never the seller's token. */
  async function appToken(ctx: AccountContext): Promise<string> {
    const { env, keyset } = envOf(ctx)
    const cached = shared.appTokens.get(env)
    if (cached && cached.expiresAt - APP_TOKEN_MARGIN_MS > now(ctx).getTime()) return cached.token
    try {
      const token = parse(W.tokenSchema, await http.token(env, keyset, { grant_type: 'client_credentials', scope: EBAY_APP_SCOPE }, ctx.signal))
      shared.appTokens.set(env, { token: token.access_token, expiresAt: now(ctx).getTime() + token.expires_in * 1000 })
      return token.access_token
    } catch (thrown) {
      // A refused keyset is the operator's problem, not a reason to ask the owner to reconnect the account.
      if (thrown instanceof EbayFailure && thrown.error.code === 'auth_expired') return fail('unavailable', { message: 'eBay refused the application credentials.', providerCode: 'app_credentials_rejected' })
      throw thrown
    }
  }

  type Send = Omit<Call, 'environment' | 'accessToken' | 'signal'>
  const userCall = async (ctx: AccountContext, c: Send): Promise<unknown> => http.send({ ...c, environment: envOf(ctx).env, accessToken: await tokenOf(ctx), signal: ctx.signal })
  const get = (ctx: AccountContext, path: string, query?: Call['query']) => userCall(ctx, { method: 'GET', path, ...(query ? { query } : {}), write: false })
  const put = (ctx: AccountContext, method: 'POST' | 'PUT', path: string, body: { json?: unknown; multipart?: FormData; contentLanguage?: string } = {}, write = true) => userCall(ctx, { method, path, ...body, write })
  async function appGet(ctx: AccountContext, path: string, query?: Call['query']): Promise<unknown> {
    const token = await appToken(ctx)
    try {
      return await http.send({ environment: envOf(ctx).env, method: 'GET', path, ...(query ? { query } : {}), accessToken: token, write: false, signal: ctx.signal })
    } catch (thrown) {
      if (thrown instanceof EbayFailure && thrown.error.code === 'auth_expired') {
        shared.appTokens.delete(envOf(ctx).env)
        return fail('unavailable', { message: 'eBay refused the application token.', providerCode: 'app_token_rejected' })
      }
      throw thrown
    }
  }

  // ---- reads ---------------------------------------------------------------------------------------------------------------------------
  const skuOf = (id: string): string => (isEbaySku(id) ? id : fail('not_found', { providerCode: 'listing_unknown' }))

  async function readItem(ctx: AccountContext, sku: string): Promise<W.EbayItem | null> {
    try {
      return parse(W.itemSchema, await get(ctx, `${INV}/inventory_item/${sku}`))
    } catch (thrown) {
      if (thrown instanceof EbayFailure && thrown.error.code === 'not_found') return null
      throw thrown
    }
  }
  /** Every offer of the SKU, any marketplace and format ([D] getOffers; at most 25). An unknown SKU is no offers. */
  async function offersOf(ctx: AccountContext, sku: string): Promise<W.EbayOffer[]> {
    try {
      return parse(W.offersSchema, await get(ctx, `${INV}/offer`, { sku })).offers ?? []
    } catch (thrown) {
      if (thrown instanceof EbayFailure && thrown.error.code === 'not_found') return []
      throw thrown
    }
  }
  const isFixed = (o: W.EbayOffer) => (o.format ?? 'FIXED_PRICE') === 'FIXED_PRICE'
  /** The fixed-price offer of the SKU on the account's marketplace, with its inventory item. */
  async function resolve(ctx: AccountContext, sku: string): Promise<Remote | null> {
    const marketplace = marketplaceOf(ctx)
    const offer = (await offersOf(ctx, sku)).find((o) => o.marketplaceId === marketplace && isFixed(o))
    return offer ? { item: await readItem(ctx, sku), offer } : null
  }
  const mustResolve = async (ctx: AccountContext, sku: string): Promise<Remote> => (await resolve(ctx, sku)) ?? fail('not_found', { providerCode: 'listing_unknown' })
  const observe = (ctx: AccountContext, r: Remote): RemoteListing => listingFromEbay(r.item, r.offer, now(ctx))

  // ---- taxonomy --------------------------------------------------------------------------------------------------------------------------
  async function treeId(ctx: AccountContext): Promise<string> {
    const marketplace = marketplaceOf(ctx)
    const cacheKey = `${envOf(ctx).env}:${marketplace}`
    const cached = shared.treeIds.get(cacheKey)
    if (cached && now(ctx).getTime() - cached.at < CACHE_MS) return cached.id
    const id = parse(W.categoryTreeIdSchema, await appGet(ctx, `${TAX}/get_default_category_tree_id`, { marketplace_id: marketplace })).categoryTreeId
    shared.treeIds.set(cacheKey, { at: now(ctx).getTime(), id })
    return id
  }
  async function aspectsOfCategory(ctx: AccountContext, categoryId: string): Promise<W.EbayAspect[]> {
    const tree = await treeId(ctx)
    const cacheKey = `${envOf(ctx).env}:${tree}:${categoryId}`
    const cached = shared.aspects.get(cacheKey)
    if (cached && now(ctx).getTime() - cached.at < CACHE_MS) return cached.list
    const list = parse(W.aspectsSchema, await appGet(ctx, `${TAX}/category_tree/${tree}/get_item_aspects_for_category`, { category_id: categoryId })).aspects ?? []
    shared.aspects.set(cacheKey, { at: now(ctx).getTime(), list })
    return list
  }

  /** Every check of a whole draft. The network checks (item specifics of the category) run only when the local shape allows them. */
  async function checkDraft(ctx: AccountContext, draft: ListingDraft): Promise<ValidationIssue[]> {
    const issues = localDraftIssues(manifest, draft, ctx.scope.region)
    // No call to eBay for a draft that is already refused locally (a hostile value must never travel).
    if (!errorsOf(issues) && draft.categoryId !== null && isCategoryId(draft.categoryId)) {
      try {
        issues.push(...aspectIssues(await aspectsOfCategory(ctx, draft.categoryId), draft.attributes, true))
      } catch (thrown) {
        // eBay answers an unknown or non-leaf category with a refusal: that is a finding about the draft, not a failure of the check.
        if (!(thrown instanceof EbayFailure) || (thrown.error.code !== 'validation_rejected' && thrown.error.code !== 'not_found')) throw thrown
        issues.push(issue('categoryId', 'category_unknown', 'error', 'eBay has no such leaf category.'))
      }
    }
    return issues
  }

  // ---- idempotency and revisions ---------------------------------------------------------------------------------------------------------
  /** A record store that cannot be READ fails the call BEFORE any write, as a retryable `unavailable` (not `internal` with an unknown outcome, which is never retried). */
  const storeRead = async <T>(read: () => MaybeAsync<T>): Promise<T> => {
    try {
      return await read()
    } catch {
      return fail('unavailable', { message: 'The idempotency record store is unavailable.', providerCode: 'store_unavailable' })
    }
  }
  /** A write to a store is best effort: the work on eBay is already done, and without the record a retry still finds the offer by its SKU, so a store failure must not turn an applied write into a failed one. */
  const bestEffort = async (write: () => MaybeAsync<void>): Promise<void> => {
    try {
      await write()
    } catch {
      /* shortcut: the record is lost, recovery falls back to reading the offers of the SKU; add a counter when the adapter gets a logger */
    }
  }
  async function recorded(ctx: AccountContext, operation: string, key: string, fingerprint: string): Promise<ListingWriteResult | null> {
    const hit = await storeRead(() => shared.idempotency.get(ctx.accountId, `${operation} ${key}`))
    if (!hit) return null
    if (hit.fingerprint !== fingerprint) fail('conflict', { message: 'The idempotency key was already used for a different request.', providerCode: 'idempotency_key_reused' })
    return { listing: hit.listing, replayed: true }
  }
  const remember = (ctx: AccountContext, operation: string, key: string, fingerprint: string, listing: RemoteListing) =>
    bestEffort(() => shared.idempotency.set(ctx.accountId, `${operation} ${key}`, { fingerprint, listing }))

  /**
   * The revision gate: the listing as it is now, or a replay when the requested effect is already visible under a moved revision, or `stale_revision`. `shows`
   * answers only for effects the listing answer shows; anything else counts as not shown (never assumed applied).
   */
  async function gate(ctx: AccountContext, sku: string, expected: string, shows: (r: Remote) => boolean): Promise<{ current: Remote; replay: RemoteListing | null }> {
    const current = await mustResolve(ctx, sku)
    const revision = revisionOf(current.item, current.offer)
    if (revision === expected) return { current, replay: null }
    if (shows(current)) return { current, replay: observe(ctx, current) }
    return fail('stale_revision', { currentRemoteRevision: revision })
  }
  async function finish(ctx: AccountContext, operation: string, key: string, fingerprint: string, sku: string, replayed: boolean): Promise<ListingWriteResult> {
    const listing = observe(ctx, await mustResolve(ctx, sku))
    await remember(ctx, operation, key, fingerprint, listing)
    return { listing, replayed }
  }
  const replayOf = async (ctx: AccountContext, operation: string, key: string, fingerprint: string, listing: RemoteListing): Promise<ListingWriteResult> => {
    await remember(ctx, operation, key, fingerprint, listing)
    return { listing, replayed: true }
  }

  // ---- listing write steps ---------------------------------------------------------------------------------------------------------------
  /** Uploads each photo to Picture Services (`createImageFromFile`, field `image`) from the bytes the reader gives (the worker's reader gives only the web derivative) and returns the EPS URLs in order. */
  async function uploadImages(ctx: AccountContext, images: ListingDraft['images']): Promise<string[]> {
    const urls: string[] = []
    for (const [i, image] of images.entries()) {
      const read = await deps.media.read(image.imageId, ctx.signal, ctx.accountId)
      if (!read.ok) {
        if (read.code === 'not_found') reject([issue(`images[${i}]`, 'image_unreadable', 'error', 'This photo could not be read.')])
        fail('unavailable', { message: 'The photo store is unavailable.', providerCode: 'media_unavailable' })
      }
      const bytes = read as Extract<typeof read, { ok: true }>
      const form = new FormData()
      form.append('image', new Blob([bytes.bytes as Uint8Array<ArrayBuffer>], { type: bytes.mimeType }), `photo-${i + 1}.${bytes.mimeType === 'image/png' ? 'png' : bytes.mimeType === 'image/webp' ? 'webp' : 'jpg'}`)
      // Not a listing write: a lost answer leaves at most an unused picture, which eBay expires. A failure is therefore a known, retryable one.
      urls.push(parse(W.mediaSchema, await put(ctx, 'POST', `${MEDIA}/image/create_image_from_file`, { multipart: form }, false)).imageUrl)
    }
    return urls
  }

  const localeOf = (item: W.EbayItem | null): string | null => (item?.locale ? item.locale.replace('_', '-') : null)
  const languageFor = (item: W.EbayItem | null, patch?: ListingPatch): string => {
    const given = patch?.providerFields ? readProviderFields(patch.providerFields, false).values.contentLanguage : undefined
    const language = given ?? localeOf(item)
    return language !== null && language !== undefined && /^[a-z]{2,3}-[A-Z]{2}$/.test(language) ? language : reject([issue('providerFields.contentLanguage', 'language_missing', 'error', 'eBay needs the language of the listing text (for example en-US).')])
  }

  const writeItem = (ctx: AccountContext, sku: string, body: Obj, language: string) => put(ctx, 'PUT', `${INV}/inventory_item/${sku}`, { json: body, contentLanguage: language })
  const writeOffer = (ctx: AccountContext, offerId: string, body: Obj, language: string) => put(ctx, 'PUT', `${INV}/offer/${offerId}`, { json: body, contentLanguage: language })

  /** The inventory item of a draft: ONE ship-to-home availability, the product details and the Picture Services URLs. */
  function itemBodyOf(draft: ListingDraft, urls: readonly string[]): Obj {
    const p = readProviderFields(draft.providerFields, true).values
    return {
      availability: { shipToLocationAvailability: { quantity: draft.quantity } },
      condition: draft.condition,
      ...(p.conditionDescription === undefined ? {} : { conditionDescription: p.conditionDescription }),
      product: {
        title: draft.title,
        description: draft.description,
        aspects: aspectsOf(draft.attributes),
        imageUrls: [...urls],
        ...(p.brand === undefined ? {} : { brand: p.brand }), ...(p.mpn === undefined ? {} : { mpn: p.mpn }), ...(p.epid === undefined ? {} : { epid: p.epid }),
        ...(p.ean === undefined ? {} : { ean: p.ean }), ...(p.upc === undefined ? {} : { upc: p.upc }), ...(p.isbn === undefined ? {} : { isbn: p.isbn }),
      },
    }
  }
  /** The offer of a draft: fixed price, GTC ([D] "for fixed-price listings, this value must be set to GTC"), the three business policies and the merchant location. */
  function offerBodyOf(draft: ListingDraft, marketplace: string): Obj {
    return {
      sku: draft.sku,
      marketplaceId: marketplace,
      format: 'FIXED_PRICE',
      availableQuantity: draft.quantity,
      categoryId: draft.categoryId,
      listingDescription: draft.description,
      listingDuration: 'GTC',
      listingPolicies: { paymentPolicyId: draft.policies.payment, fulfillmentPolicyId: draft.policies.fulfilment, returnPolicyId: draft.policies.returns },
      merchantLocationKey: draft.policies.location,
      pricingSummary: { price: amountOf(draft.price) },
    }
  }
  /** An item without its photos: what an attempt compares to know an existing item holds what it would write. */
  function itemShape(item: Obj): Obj {
    const { imageUrls: _urls, ...product } = ((item.product as Obj | undefined) ?? {}) as Obj
    return { ...item, product }
  }
  /** Does an offer carry what an earlier attempt of THIS create writes? Then it is that attempt's offer, not a foreign one. */
  function carries(offer: W.EbayOffer, body: Obj): boolean {
    const projection = (o: Obj) => ({ c: o.categoryId, d: o.listingDescription, q: o.availableQuantity, l: o.listingPolicies && pick(o.listingPolicies as Obj, ['paymentPolicyId', 'fulfillmentPolicyId', 'returnPolicyId']), m: o.merchantLocationKey, p: (o.pricingSummary as { price?: unknown } | undefined)?.price })
    return canon(projection(offer as Obj)) === canon(projection(body))
  }

  /** The offer an earlier attempt of THIS create reached (its id was remembered), if it is still there and still holds our SKU. */
  async function pendingOffer(ctx: AccountContext, key: string, fingerprint: string, sku: string, marketplace: string): Promise<W.EbayOffer | null> {
    const hit = await storeRead(() => shared.pendingCreates.get(ctx.accountId, `create ${key}`))
    if (!hit || !W.offerIdSchema.safeParse(hit.id).success) return null // a malformed id from a store never reaches a path
    if (hit.fingerprint !== fingerprint) fail('conflict', { message: 'The idempotency key was already used for a different request.', providerCode: 'idempotency_key_reused' })
    try {
      const offer = parse(W.offerSchema, await get(ctx, `${INV}/offer/${hit.id}`))
      return offer.sku === sku && offer.marketplaceId === marketplace ? offer : null
    } catch (thrown) {
      if (thrown instanceof EbayFailure && thrown.error.code === 'not_found') return null
      throw thrown
    }
  }
  /**
   * Reads the offers of the SKU (any marketplace and format). None: the SKU is free. An UNPUBLISHED offer of ours that carries what this attempt writes is adopted;
   * anything else is `duplicate` with the SKU as the existing id (decision #143: the owner adopts it, the adapter never does).
   */
  async function findExisting(ctx: AccountContext, sku: string, marketplace: string, body: Obj): Promise<W.EbayOffer | null> {
    const offers = await offersOf(ctx, sku)
    if (offers.length === 0) return null
    const mine = offers.find((o) => o.marketplaceId === marketplace && isFixed(o))
    if (mine && mine.status === 'UNPUBLISHED' && carries(mine, body)) return mine
    return fail('duplicate', { message: 'A listing with this SKU already exists on eBay.', existingRemoteId: sku })
  }

  /** publishOffer, with a stale or refused photo told apart from other refusals (a withdrawn offer's Picture Services images may have expired, [U]). */
  async function publish(ctx: AccountContext, offerId: string): Promise<void> {
    try {
      await put(ctx, 'POST', `${INV}/offer/${offerId}/publish`)
    } catch (thrown) {
      if (thrown instanceof EbayFailure && thrown.error.code === 'validation_rejected' && thrown.error.issues?.some((i) => IMAGE_ERROR_IDS.includes(i.code))) {
        return reject([issue('images', 'images_unusable', 'error', 'eBay no longer accepts the photos of this listing; update the photos, then publish again.')])
      }
      throw thrown
    }
  }

  // ---- the change of an existing listing -----------------------------------------------------------------------------------------------------
  type Change = Pick<ListingPatch, 'title' | 'description' | 'price' | 'quantity' | 'categoryId' | 'condition' | 'attributes' | 'policies' | 'providerFields'>
  const itemPutBody = (item: W.EbayItem): Obj => {
    const body = pick(item as Obj, ITEM_KEYS)
    const ship = item.availability?.shipToLocationAvailability
    const availability = pick((item.availability ?? {}) as Obj, ['pickupAtLocationAvailability'])
    // `allocationByFormat` is read-only: only the quantity and the distributions go back.
    if (ship) availability.shipToLocationAvailability = pick(ship as Obj, ['quantity', 'availabilityDistributions'])
    if (Object.keys(availability).length > 0) body.availability = availability
    return body
  }
  function mergedItem(item: W.EbayItem, change: Change, urls: readonly string[] | undefined): Obj {
    const body = structuredClone(itemPutBody(item)) as Obj
    const product = { ...((body.product as Obj | undefined) ?? {}) }
    if (change.title !== undefined) product.title = change.title
    if (change.description !== undefined) product.description = change.description
    if (change.attributes !== undefined) product.aspects = aspectsOf(change.attributes)
    if (urls !== undefined) product.imageUrls = [...urls]
    if (change.providerFields !== undefined) {
      const p = readProviderFields(change.providerFields, false).values
      for (const k of ['brand', 'mpn', 'epid', 'ean', 'upc', 'isbn'] as const) if (p[k] !== undefined) product[k] = p[k]
      if (p.conditionDescription !== undefined) body.conditionDescription = p.conditionDescription
    }
    body.product = product
    if (change.condition !== undefined && change.condition !== null) body.condition = change.condition
    if (change.quantity !== undefined) body.availability = { ...((body.availability as Obj | undefined) ?? {}), shipToLocationAvailability: { ...(((body.availability as Obj | undefined)?.shipToLocationAvailability as Obj | undefined) ?? {}), quantity: change.quantity } }
    return body
  }
  const offerPutBody = (offer: W.EbayOffer): Obj => pick(offer as Obj, OFFER_KEYS)
  function mergedOffer(offer: W.EbayOffer, change: Change): Obj {
    const body = structuredClone(offerPutBody(offer)) as Obj
    if (change.price !== undefined) body.pricingSummary = { ...((body.pricingSummary as Obj | undefined) ?? {}), price: amountOf(change.price) }
    if (change.quantity !== undefined) body.availableQuantity = change.quantity
    if (change.categoryId !== undefined && change.categoryId !== null) body.categoryId = change.categoryId
    if (change.description !== undefined) body.listingDescription = change.description
    if (change.policies !== undefined) {
      const policies = { ...((body.listingPolicies as Obj | undefined) ?? {}) }
      if (change.policies.payment !== undefined) policies.paymentPolicyId = change.policies.payment
      if (change.policies.fulfilment !== undefined) policies.fulfillmentPolicyId = change.policies.fulfilment
      if (change.policies.returns !== undefined) policies.returnPolicyId = change.policies.returns
      body.listingPolicies = policies
      if (change.policies.location !== undefined) body.merchantLocationKey = change.policies.location
    }
    return body
  }
  /**
   * Writes a change as absolute replacements, each only when it differs from what is there (a listing may be revised only 250 times a day, [D]). The offer may not
   * promise more than the item holds ([D] updateOffer), so a raised quantity writes the item first and a lowered one the offer first.
   */
  async function applyChange(ctx: AccountContext, sku: string, current: Remote, change: Change, urls: readonly string[] | undefined, language: string): Promise<void> {
    if (current.item === null) return fail('conflict', { message: 'The inventory item of this listing is missing on eBay.', providerCode: 'item_missing' })
    const item = mergedItem(current.item, change, urls)
    const offer = mergedOffer(current.offer, change)
    const itemDirty = canon(item) !== canon(itemPutBody(current.item))
    const offerDirty = canon(offer) !== canon(offerPutBody(current.offer))
    const lowered = change.quantity !== undefined && current.offer.availableQuantity !== null && current.offer.availableQuantity !== undefined && change.quantity < current.offer.availableQuantity
    if (lowered && offerDirty) await writeOffer(ctx, current.offer.offerId, offer, language)
    if (itemDirty) await writeItem(ctx, sku, item, language)
    if (!lowered && offerDirty) await writeOffer(ctx, current.offer.offerId, offer, language)
  }

  const COMPARABLE = new Set(['title', 'description', 'price', 'quantity', 'categoryId'])
  const samePrice = (r: Remote, price: ListingDraft['price']) => {
    const p = r.offer.pricingSummary?.price
    return p !== undefined && p !== null && p.currency === price.currency && canon(amountOf(price)) === canon({ currency: p.currency, value: p.value })
  }
  const showsPatch = (patch: ListingPatch) => (r: Remote) =>
    Object.keys(patch).every((k) => COMPARABLE.has(k)) &&
    (patch.title === undefined || r.item?.product?.title === patch.title) &&
    (patch.description === undefined || r.offer.listingDescription === patch.description) &&
    (patch.price === undefined || samePrice(r, patch.price)) &&
    (patch.quantity === undefined || r.offer.availableQuantity === patch.quantity) &&
    (patch.categoryId === undefined || (r.offer.categoryId ?? null) === patch.categoryId)

  // ---- orders ----------------------------------------------------------------------------------------------------------------------------
  const ORDER_ID = /^[A-Za-z0-9-]{1,60}$/
  const parseOrderCursor = (cursor: string | null | undefined): { offset: number; until: number | null } | null => {
    if (cursor === null || cursor === undefined) return { offset: 0, until: null }
    const m = /^o(\d{1,7})\.(\d{9,11})$/.exec(cursor)
    return m ? { offset: Number(m[1]), until: Number(m[2]) } : null
  }

  /**
   * The token exchange has already spent the one-time code (or the old refresh token), so a store that keeps failing cannot be retried by repeating the call. Retry
   * the write a few times here, then say the owner must reconnect.
   */
  async function storeCredential(ref: string, secrets: Parameters<typeof deps.vault.write>[1]): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) if ((await deps.vault.write(ref, secrets)).ok) return
    fail('auth_expired', { message: 'The credential could not be stored after the token exchange; reconnect the account.', providerCode: 'credential_store_failed' })
  }
  const scopesOf = (scope: string | null | undefined): string[] => (scope ?? '').split(/\s+/).filter((s) => /^[\x21-\x7e]{1,300}$/.test(s)).slice(0, 100)

  // ---- the adapter -------------------------------------------------------------------------------------------------------------------------
  const adapter = {
    manifest,

    async beginAuth(ctx: AccountContext, input: { redirectUri: string; state: string; codeChallenge?: string | undefined; scopes?: string[] | undefined }): Promise<Result<AuthStart>> {
      return run(false, async () => {
        const { env, keyset } = envOf(ctx)
        // Owner decision: never ask for more than the manifest lists (a caller may narrow the request, never widen it).
        if ((input.scopes ?? []).some((s) => !manifest.auth.scopes.includes(s))) return reject([issue('scopes', 'scope_not_allowed', 'error', 'Only the scopes in the manifest may be requested.')])
        // eBay's `redirect_uri` is the RuName, which names the accepted URL registered in the developer account; `input.redirectUri` is not sent ([U], docs/ebay-adapter.md).
        const query = [['client_id', keyset.clientId], ['response_type', 'code'], ['redirect_uri', keyset.ruName], ['scope', (input.scopes ?? manifest.auth.scopes).join(' ')], ['state', input.state]]
          .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`).join('&')
        return { authorizationUrl: `${EBAY_CONSENT_URLS[env]}?${query}`, state: input.state }
      })
    },

    async completeAuth(ctx: AccountContext, input: { code: string; state: string; redirectUri: string; codeVerifier?: string | undefined }): Promise<Result<AuthGrant>> {
      return run(false, async () => {
        const { env, keyset } = envOf(ctx)
        const token = parse(W.tokenSchema, await http.token(env, keyset, { grant_type: 'authorization_code', code: input.code, redirect_uri: keyset.ruName }, ctx.signal))
        // The token answer does not name the scopes ([U]): the grant is stored with what was asked for unless eBay says otherwise.
        const scopes = token.scope ? scopesOf(token.scope) : [...manifest.auth.scopes]
        const accessExpiresAt = new Date(now(ctx).getTime() + token.expires_in * 1000).toISOString()
        // The immutable eBay user id is the external account id: the core refuses a reconnect that brings a different one (as for Etsy's shop id). Nothing else of the answer is read.
        const externalAccountId = parse(W.userSchema, await http.send({ environment: env, api: 'identity', method: 'GET', path: IDENTITY, accessToken: token.access_token, write: false, signal: ctx.signal })).userId
        const ref = newRef(ctx.accountId)
        await storeCredential(ref, { accessToken: token.access_token, refreshToken: token.refresh_token ?? null, accessExpiresAt, scopes })
        return { credentialRef: ref, externalAccountId, region: null, grantedScopes: scopes, accessExpiresAt }
      })
    },

    async refreshAuth(ctx: AccountContext): Promise<Result<AuthRefresh>> {
      return run(false, async () => {
        const { env, keyset } = envOf(ctx)
        const secrets = await secretsOf(ctx)
        if (secrets.refreshToken === null) fail('auth_expired', { providerCode: 'refresh_token_missing' })
        const token = parse(W.tokenSchema, await http.token(env, keyset, { grant_type: 'refresh_token', refresh_token: secrets.refreshToken as string, scope: secrets.scopes.join(' ') }, ctx.signal))
        const scopes = token.scope ? scopesOf(token.scope) : [...secrets.scopes]
        const accessExpiresAt = new Date(now(ctx).getTime() + token.expires_in * 1000).toISOString()
        const ref = newRef(ctx.accountId)
        // Whether a refresh returns a new refresh token is [U]: keep the returned one when there is one, the old one otherwise.
        await storeCredential(ref, { accessToken: token.access_token, refreshToken: token.refresh_token ?? secrets.refreshToken, accessExpiresAt, scopes })
        return { credentialRef: ref, grantedScopes: scopes, accessExpiresAt }
      })
    },

    async checkHealth(ctx: AccountContext): Promise<Result<ConnectionHealth>> {
      return run(false, async () => {
        const checkedAt = now(ctx).toISOString()
        const health = (status: ConnectionHealth['status'], reason: string | null, accessExpiresAt: string | null, missingScopes: string[] = []): ConnectionHealth => ({ status, checkedAt, accessExpiresAt, missingScopes, reason })
        const { env } = envOf(ctx)
        const ref = ctx.scope.credentialRef
        const read = ref === null ? null : await deps.vault.read(ref)
        if (read === null || (!read.ok && (read.code === 'credential_not_found' || read.code === 'credential_invalid'))) return health('reauth_required', 'credential_missing', null)
        if (!read.ok) return vaultFailure(read)
        const expiresAt = read.secrets.accessExpiresAt
        const expiry = expiresAt === null ? null : Date.parse(expiresAt)
        if (expiry !== null && Number.isFinite(expiry) && expiry <= now(ctx).getTime()) return health('reauth_required', 'token_expired', expiresAt)
        const accountScope = manifest.auth.scopes.find((s) => s.endsWith('sell.account.readonly')) as string
        let programs: z.output<typeof W.programsSchema>
        try {
          programs = parse(W.programsSchema, await http.send({ environment: env, method: 'GET', path: `${ACC}/program/get_opted_in_programs`, accessToken: read.secrets.accessToken, write: false, signal: ctx.signal }))
        } catch (thrown) {
          if (thrown instanceof EbayFailure && thrown.error.code === 'auth_expired') {
            // 401: the token is no good. 403: it is good but lacks the scope this probe needs ([U] eBay's words for either).
            return thrown.error.providerCode === 'http_403' ? health('degraded', 'scope_missing', expiresAt, [accountScope]) : health('reauth_required', 'token_expired', expiresAt)
          }
          throw thrown
        }
        const missing = manifest.auth.scopes.filter((s) => !read.secrets.scopes.includes(s))
        if (missing.length > 0) return health('degraded', 'scope_missing', expiresAt, missing)
        if (read.secrets.scopes.some((s) => !manifest.auth.scopes.includes(s))) return health('degraded', 'scope_unexpected', expiresAt) // wider than the owner decision allows
        // One more cheap read confirms the token still belongs to the seller this account was connected as.
        const identityScope = manifest.auth.scopes.find((s) => s.endsWith('commerce.identity.readonly')) as string
        try {
          const user = parse(W.userSchema, await http.send({ environment: env, api: 'identity', method: 'GET', path: IDENTITY, accessToken: read.secrets.accessToken, write: false, signal: ctx.signal }))
          if (user.userId !== ctx.scope.externalAccountId) return health('degraded', 'identity_mismatch', expiresAt)
        } catch (thrown) {
          if (thrown instanceof EbayFailure && thrown.error.code === 'auth_expired') return health('degraded', 'scope_missing', expiresAt, [identityScope])
          throw thrown
        }
        // Publishing needs business policies ([D] prerequisites): without the program the listing commands would fail one by one.
        if (!(programs.programs ?? []).some((p) => p.programType === 'SELLING_POLICY_MANAGEMENT')) return health('degraded', 'policies_not_enabled', expiresAt)
        return health('healthy', null, expiresAt)
      })
    },

    async validateListing(ctx: AccountContext, draft: ListingDraft): Promise<Result<ValidationReport>> {
      return run(false, async () => {
        const bounded = (await checkDraft(ctx, draft)).slice(0, 100)
        return { valid: !errorsOf(bounded), issues: bounded, checkedAt: now(ctx).toISOString() }
      })
    },

    // ---- taxonomy -----------------------------------------------------------------------------------------------------------------------
    async searchCategories(ctx: AccountContext, input: { query: string; parentId?: string | null | undefined; page?: { cursor?: string | null | undefined; limit?: number | undefined } | undefined }) {
      return run(false, async () => {
        const cursor = input.page?.cursor
        if (cursor !== null && cursor !== undefined && !/^\d{1,6}$/.test(cursor)) reject([issue('page.cursor', 'cursor_invalid', 'error', 'The page cursor is not valid.')])
        const offset = cursor === null || cursor === undefined ? 0 : Number(cursor)
        const limit = input.page?.limit ?? 50
        // eBay answers the whole suggestion list in one call (a 204 is no suggestion), so the page is a window over it. The sandbox answers it too (E06, live).
        const answer = parse(W.suggestionsSchema, await appGet(ctx, `${TAX}/category_tree/${await treeId(ctx)}/get_category_suggestions`, { q: input.query }))
        const matches = (answer.categorySuggestions ?? []).filter((s) => input.parentId === undefined || input.parentId === null || (s.categoryTreeNodeAncestors ?? []).some((a) => a.categoryId === input.parentId))
        const items = matches.slice(offset, offset + limit).map((s) => summaryOfSuggestion(s.category, s.categoryTreeNodeAncestors ?? []))
        return { items, nextCursor: offset + items.length < matches.length && items.length > 0 ? String(offset + items.length) : null }
      })
    },

    async getCategory(ctx: AccountContext, input: { categoryId: string }): Promise<Result<Category>> {
      return run(false, async () => {
        if (!isCategoryId(input.categoryId)) return fail('not_found', { providerCode: 'category_unknown' })
        return categoryOfSubtree(parse(W.subtreeSchema, await appGet(ctx, `${TAX}/category_tree/${await treeId(ctx)}/get_category_subtree`, { category_id: input.categoryId })).categorySubtreeNode)
      })
    },

    async getCategoryAttributes(ctx: AccountContext, input: { categoryId: string }): Promise<Result<AttributeDefinition[]>> {
      return run(false, async () => {
        if (!isCategoryId(input.categoryId)) return fail('not_found', { providerCode: 'category_unknown' })
        return attributesOf(await aspectsOfCategory(ctx, input.categoryId))
      })
    },

    async getConditions(): Promise<Result<typeof CONDITIONS>> {
      return ok(CONDITIONS)
    },

    async getPolicies(ctx: AccountContext, input: { kind: Policy['kind'] }): Promise<Result<Policy[]>> {
      return run(false, async () => {
        const marketplace = marketplaceOf(ctx)
        const named = (id: string, kind: Policy['kind'], name: string | null | undefined): Policy => ({ id, kind, name: (name ?? '').trim().slice(0, 200) || `${kind} ${id}`.slice(0, 200), isDefault: false })
        if (input.kind === 'payment') return (parse(W.paymentPoliciesSchema, await get(ctx, `${ACC}/payment_policy`, { marketplace_id: marketplace })).paymentPolicies ?? []).map((p) => named(p.paymentPolicyId, 'payment', p.name))
        if (input.kind === 'fulfilment') return (parse(W.fulfillmentPoliciesSchema, await get(ctx, `${ACC}/fulfillment_policy`, { marketplace_id: marketplace })).fulfillmentPolicies ?? []).map((p) => named(p.fulfillmentPolicyId, 'fulfilment', p.name))
        if (input.kind === 'returns') return (parse(W.returnPoliciesSchema, await get(ctx, `${ACC}/return_policy`, { marketplace_id: marketplace })).returnPolicies ?? []).map((p) => named(p.returnPolicyId, 'returns', p.name))
        // Only the key and the name of a location are read: its address is personal data of the seller.
        if (input.kind === 'location') return (parse(W.locationsSchema, await get(ctx, `${INV}/location`, { limit: 100, offset: 0 })).locations ?? []).map((l) => named(l.merchantLocationKey, 'location', l.name ?? l.merchantLocationKey))
        return []
      })
    },

    // ---- listing writes -----------------------------------------------------------------------------------------------------------------
    async createListing(ctx: AccountContext, input: { idempotencyKey: string; draft: ListingDraft; publish: boolean }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const { idempotencyKey: key, draft, publish: wantPublish } = input
        const fingerprint = sha({ draft, publish: wantPublish })
        const replay = await recorded(ctx, 'create', key, fingerprint)
        if (replay) return replay
        const issues = await checkDraft(ctx, draft)
        if (errorsOf(issues)) reject(issues)
        const marketplace = marketplaceOf(ctx)
        const offerBody = offerBodyOf(draft, marketplace)
        const language = (readProviderFields(draft.providerFields, true).values.contentLanguage) as string
        let offer = await pendingOffer(ctx, key, fingerprint, draft.sku, marketplace)
        let adopted = offer !== null
        if (offer === null) {
          offer = await findExisting(ctx, draft.sku, marketplace, offerBody)
          adopted = offer !== null
          // Adopted by content: its offer says what this attempt writes, so the item must too (the match ignores item fields); the photos already there are kept.
          if (offer !== null) {
            const item = await readItem(ctx, draft.sku)
            if (item === null || canon(itemShape(itemPutBody(item))) !== canon(itemShape(itemBodyOf(draft, [])))) await writeItem(ctx, draft.sku, itemBodyOf(draft, item?.product?.imageUrls ?? (await uploadImages(ctx, draft.images))), language)
          }
        }
        if (offer === null) {
          // An inventory item with this SKU and no offer is the orphan of an interrupted attempt ONLY if it holds what this attempt would write (photos aside): then it is
          // rewritten (an absolute replacement). Anything else is someone else's item (decision #143): a duplicate, nothing written.
          const orphan = await readItem(ctx, draft.sku)
          if (orphan !== null && canon(itemShape(itemPutBody(orphan))) !== canon(itemShape(itemBodyOf(draft, [])))) fail('duplicate', { message: 'An inventory item with this SKU already exists on eBay.', existingRemoteId: draft.sku })
          await writeItem(ctx, draft.sku, itemBodyOf(draft, await uploadImages(ctx, draft.images)), language)
          try {
            offer = parse(W.offerSchema, { ...offerBody, ...parse(W.offerCreatedSchema, await put(ctx, 'POST', `${INV}/offer`, { json: offerBody, contentLanguage: language })), status: 'UNPUBLISHED' })
          } catch (thrown) {
            // A concurrent create answered "already exists" ([D] 25002 is a generic user error, so this re-reads before judging): ours is adopted, a foreign one is a duplicate.
            if (!(thrown instanceof EbayFailure) || !thrown.error.issues?.some((i) => i.code === 'ebay_25002')) throw thrown
            offer = await findExisting(ctx, draft.sku, marketplace, offerBody)
            if (offer === null) throw thrown
          }
        }
        await bestEffort(() => shared.pendingCreates.set(ctx.accountId, `create ${key}`, { fingerprint, id: offer.offerId }))
        if (wantPublish && offer.status !== 'PUBLISHED') await publish(ctx, offer.offerId)
        return finish(ctx, 'create', key, fingerprint, draft.sku, adopted)
      })
    },

    async updateListing(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string; patch: ListingPatch }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const { idempotencyKey: key, patch } = input
        const sku = skuOf(input.ref.listingId)
        const fingerprint = sha({ sku, patch })
        const replay = await recorded(ctx, 'update', key, fingerprint)
        if (replay) return replay
        const { current, replay: shown } = await gate(ctx, sku, input.expectedRemoteRevision, showsPatch(patch))
        if (shown) return replayOf(ctx, 'update', key, fingerprint, shown)
        const issues = patchIssues(patch)
        const category = patch.categoryId ?? current.offer.categoryId ?? null
        if (patch.attributes !== undefined && category !== null && isCategoryId(category)) issues.push(...aspectIssues(await aspectsOfCategory(ctx, category), patch.attributes, false))
        const currency = current.offer.pricingSummary?.price?.currency
        if (patch.price !== undefined && currency !== undefined && patch.price.currency !== currency) issues.push(issue('price.currency', 'currency_mismatch', 'error', 'The price must stay in the currency of the offer.'))
        if (errorsOf(issues)) reject(issues)
        const language = languageFor(current.item, patch)
        const urls = patch.images === undefined ? undefined : await uploadImages(ctx, patch.images)
        await applyChange(ctx, sku, current, patch, urls, language)
        return finish(ctx, 'update', key, fingerprint, sku, false)
      })
    },

    async endListing(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string; reason: string }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const sku = skuOf(input.ref.listingId)
        const fingerprint = sha({ sku, end: true })
        const replay = await recorded(ctx, 'end', input.idempotencyKey, fingerprint)
        if (replay) return replay
        const { current, replay: shown } = await gate(ctx, sku, input.expectedRemoteRevision, (r) => r.offer.status === 'UNPUBLISHED')
        if (shown) return replayOf(ctx, 'end', input.idempotencyKey, fingerprint, shown)
        // Withdraw is the only end: the offer stays UNPUBLISHED and publishOffer relists it. NEVER a delete.
        if (current.offer.status === 'PUBLISHED') await put(ctx, 'POST', `${INV}/offer/${current.offer.offerId}/withdraw`)
        return finish(ctx, 'end', input.idempotencyKey, fingerprint, sku, false)
      })
    },

    async relistListing(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const sku = skuOf(input.ref.listingId)
        const fingerprint = sha({ sku, relist: true })
        const replay = await recorded(ctx, 'relist', input.idempotencyKey, fingerprint)
        if (replay) return replay
        const { current, replay: shown } = await gate(ctx, sku, input.expectedRemoteRevision, (r) => r.offer.status === 'PUBLISHED')
        if (shown) return replayOf(ctx, 'relist', input.idempotencyKey, fingerprint, shown)
        if (current.offer.status !== 'UNPUBLISHED') fail('conflict', { message: 'Only a withdrawn offer can be published again.', providerCode: 'offer_not_unpublished' })
        await publish(ctx, current.offer.offerId)
        return finish(ctx, 'relist', input.idempotencyKey, fingerprint, sku, false)
      })
    },

    async setPrice(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string; price: ListingDraft['price'] }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const sku = skuOf(input.ref.listingId)
        const fingerprint = sha({ sku, price: input.price })
        const replay = await recorded(ctx, 'set_price', input.idempotencyKey, fingerprint)
        if (replay) return replay
        const { current, replay: shown } = await gate(ctx, sku, input.expectedRemoteRevision, (r) => samePrice(r, input.price))
        if (shown) return replayOf(ctx, 'set_price', input.idempotencyKey, fingerprint, shown)
        const currency = current.offer.pricingSummary?.price?.currency
        if (currency !== undefined && input.price.currency !== currency) reject([issue('price.currency', 'currency_mismatch', 'error', 'The price must stay in the currency of the offer.')])
        if (BigInt(input.price.minor) <= 0n) reject([issue('price.minor', 'price_not_positive', 'error', 'The price must be greater than zero.')])
        await applyChange(ctx, sku, current, { price: input.price }, undefined, languageFor(current.item))
        return finish(ctx, 'set_price', input.idempotencyKey, fingerprint, sku, false)
      })
    },

    async setQuantity(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string; quantity: number }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const sku = skuOf(input.ref.listingId)
        const fingerprint = sha({ sku, quantity: input.quantity })
        const replay = await recorded(ctx, 'set_quantity', input.idempotencyKey, fingerprint)
        if (replay) return replay
        const { current, replay: shown } = await gate(ctx, sku, input.expectedRemoteRevision, (r) => r.offer.availableQuantity === input.quantity && (r.item?.availability?.shipToLocationAvailability?.quantity ?? input.quantity) === input.quantity)
        if (shown) return replayOf(ctx, 'set_quantity', input.idempotencyKey, fingerprint, shown)
        // Quantity 0 is an out-of-stock listing ([D]), not an end: the core ends a listing instead (manifest quantityMin).
        if (input.quantity < EBAY_QUANTITY_MIN || input.quantity > EBAY_QUANTITY_MAX) reject([issue('quantity', 'quantity_out_of_range', 'error', `The quantity must be between ${EBAY_QUANTITY_MIN} and ${EBAY_QUANTITY_MAX}.`)])
        await applyChange(ctx, sku, current, { quantity: input.quantity }, undefined, languageFor(current.item))
        return finish(ctx, 'set_quantity', input.idempotencyKey, fingerprint, sku, false)
      })
    },

    // ---- listing reads ------------------------------------------------------------------------------------------------------------------
    async getListing(ctx: AccountContext, input: { ref: { listingId: string } }): Promise<Result<RemoteListing>> {
      return run(false, async () => observe(ctx, await mustResolve(ctx, skuOf(input.ref.listingId))))
    },

    /** Inventory items by page (the contract's `offset` is a PAGE number), each with its offer on the account's marketplace; items without one are not listings. Order is eBay's own ([U]). */
    async listListings(ctx: AccountContext, input: { page?: { cursor?: string | null | undefined; limit?: number | undefined } | undefined }) {
      return run(false, async () => {
        const cursor = input.page?.cursor
        if (cursor !== null && cursor !== undefined && !/^\d{1,6}$/.test(cursor)) reject([issue('page.cursor', 'cursor_invalid', 'error', 'The page cursor is not valid.')])
        let pageNumber = cursor === null || cursor === undefined ? 0 : Number(cursor)
        const limit = Math.min(input.page?.limit ?? EBAY_ITEM_PAGE_SIZE, EBAY_ITEM_PAGE_SIZE)
        const observedAt = now(ctx)
        // A page of items none of which has an offer moves on to the next in the same call, so a page with no items is always the last.
        for (let skipped = 0; skipped < MAX_LIST_SKIPS; skipped += 1, pageNumber += 1) {
          const answer = parse(W.itemsSchema, await get(ctx, `${INV}/inventory_item`, { limit, offset: pageNumber }))
          const rows = answer.inventoryItems ?? []
          const items: RemoteListing[] = []
          for (const item of rows) {
            const sku = item.sku
            if (!sku || !isEbaySku(sku)) continue
            const offer = (await offersOf(ctx, sku)).find((o) => o.marketplaceId === marketplaceOf(ctx) && isFixed(o))
            if (offer) items.push(listingFromEbay(item, offer, observedAt))
          }
          const more = rows.length >= limit && rows.length > 0
          if (items.length > 0 || !more) return { items, nextCursor: more ? String(pageNumber + 1) : null }
        }
        return { items: [], nextCursor: String(pageNumber) }
      })
    },

    async reconcileListings(ctx: AccountContext, input: { refs: { listingId: string; offerId: string | null }[] }) {
      return run(false, async () => {
        const observedAt = now(ctx)
        const items = []
        for (const ref of input.refs) {
          if (!isEbaySku(ref.listingId)) {
            items.push({ outcome: 'missing' as const, ref })
            continue
          }
          try {
            const remote = await resolve(ctx, ref.listingId)
            items.push(remote ? { outcome: 'found' as const, ref, listing: listingFromEbay(remote.item, remote.offer, observedAt) } : { outcome: 'missing' as const, ref })
          } catch (thrown) {
            if (thrown instanceof EbayFailure) {
              if (thrown.error.code === 'auth_expired' || thrown.error.code === 'rate_limited') throw thrown
              items.push({ outcome: 'error' as const, ref, error: thrown.error })
            } else if (thrown instanceof MappingError || thrown instanceof z.ZodError) {
              items.push({ outcome: 'error' as const, ref, error: err('internal', { providerCode: thrown instanceof MappingError ? thrown.code : 'response_shape' }).error })
            } else throw thrown
          }
        }
        return { observedAt: observedAt.toISOString(), items }
      })
    },

    // ---- orders ----------------------------------------------------------------------------------------------------------------------------
    /**
     * Orders changed since `updatedSince` ([D] getOrders filter `lastmodifieddate`, a start date is required and the range at most two years), `limit` at most 200,
     * `offset` = orders skipped. The first page FREEZES the upper bound (now), so an order changed during the scan does not shift later pages; the next poll picks it up (S01
     * overlaps). The cursor holds the offset and that bound. Their order is eBay's ([U] for a modified-date filter; creation date, oldest first, by default).
     */
    async listOrders(ctx: AccountContext, input: { page?: { cursor?: string | null | undefined; limit?: number | undefined } | undefined; updatedSince?: string | undefined }) {
      return run(false, async () => {
        const cursor = parseOrderCursor(input.page?.cursor)
        if (cursor === null) return reject([issue('page.cursor', 'cursor_invalid', 'error', 'The page cursor is not valid.')])
        const requested = input.updatedSince === undefined ? null : Date.parse(input.updatedSince)
        if (requested !== null && !Number.isFinite(requested)) return reject([issue('updatedSince', 'since_invalid', 'error', 'updatedSince is not a valid timestamp.')])
        const nowMs = now(ctx).getTime()
        const untilMs = (cursor.until ?? Math.floor(nowMs / 1000)) * 1000
        const sinceMs = Math.min(untilMs, Math.max(requested ?? untilMs - ORDER_DEFAULT_WINDOW_MS, untilMs - ORDER_HORIZON_MS))
        const limit = Math.min(input.page?.limit ?? EBAY_ORDER_PAGE_SIZE, EBAY_ORDER_PAGE_SIZE)
        const answer = parse(W.ordersSchema, await get(ctx, `${FUL}/order`, { filter: `lastmodifieddate:[${new Date(sinceMs).toISOString()}..${new Date(untilMs).toISOString()}]`, limit, offset: cursor.offset }))
        const orders = answer.orders ?? []
        const next = cursor.offset + orders.length
        const more = orders.length > 0 && (orders.length >= limit || (answer.total !== null && answer.total !== undefined && next < answer.total))
        return { items: orders.map(orderFromEbay), nextCursor: more ? `o${next}.${untilMs / 1000}` : null }
      })
    },

    async getOrder(ctx: AccountContext, input: { externalOrderId: string }): Promise<Result<NormalizedOrder>> {
      return run(false, async () => {
        if (!ORDER_ID.test(input.externalOrderId)) return fail('not_found', { providerCode: 'order_unknown' })
        return orderFromEbay(parse(W.orderSchema, await get(ctx, `${FUL}/order/${input.externalOrderId}`)))
      })
    },

    async reconcileOrders(ctx: AccountContext, input: { externalOrderIds: string[] }) {
      return run(false, async () => {
        const observedAt = now(ctx).toISOString()
        const items = []
        for (const id of input.externalOrderIds) {
          if (!ORDER_ID.test(id)) {
            items.push({ outcome: 'missing' as const, externalOrderId: id })
            continue
          }
          try {
            items.push({ outcome: 'found' as const, externalOrderId: id, order: orderFromEbay(parse(W.orderSchema, await get(ctx, `${FUL}/order/${id}`))) })
          } catch (thrown) {
            if (thrown instanceof EbayFailure) {
              if (thrown.error.code === 'auth_expired' || thrown.error.code === 'rate_limited') throw thrown
              items.push(thrown.error.code === 'not_found' ? { outcome: 'missing' as const, externalOrderId: id } : { outcome: 'error' as const, externalOrderId: id, error: thrown.error })
            } else if (thrown instanceof MappingError || thrown instanceof z.ZodError) {
              items.push({ outcome: 'error' as const, externalOrderId: id, error: err('internal', { providerCode: thrown instanceof MappingError ? thrown.code : 'response_shape' }).error })
            } else throw thrown
          }
        }
        return { observedAt, items }
      })
    },
  }
  return adapter as unknown as MarketplaceAdapter
}
