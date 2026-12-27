// The Etsy adapter (task E04; decisions A08, #131 to #135). Implements the operations its manifest declares against Etsy Open API v3, through
// injected collaborators only: `fetch`, the account-bound credential vault (M03), a media reader for image bytes, a clock. No environment,
// no global fetch, no logging. Built and tested against the in-process fake Etsy API (`@marketplace/etsy/fake`), NOT against Etsy.
//
// Rules that are not obvious from the contract:
//  - Etsy has no idempotency key and no conditional write. Every write first READS the listing and compares the expected revision; a write
//    whose effect is already visible under a moved revision is answered as a replay (it was applied by an earlier attempt), anything else
//    moved is `stale_revision`. The read-then-write window is unavoidable (no ETag) and documented.
//  - Create = draft + inventory + properties + images + fields, then ONE last PATCH that activates (when `publish`) and clears the marker the
//    draft carries in `materials`. A repeated create scans the shop first (decision #135): a listing in any state but removed with OUR marker
//    is the earlier attempt and is adopted (replayed), a draft with the SKU is adopted, a listed (non-draft) listing with the SKU and without
//    our marker is `duplicate`. So an interrupted create never leaves a second listing.
//  - Outcomes are also remembered per account and key for the life of the provider (`IdempotencyStore`), so a repeat in the same process
//    replays the recorded result, and the listing id of an unfinished create is kept (`pendingCreates`) so a retry finds it even after the
//    last PATCH cleared the marker. After a restart only the scan remains: if that last PATCH was applied but its answer lost, the retry
//    answers `duplicate` with the listing's id (documented in docs/etsy-adapter.md).
//  - Never deletes anything but surplus images of its own listing; never creates or edits shop profiles (decision #132).
import { createHash, randomUUID } from 'node:crypto'
import { canonicalJson } from '@marketplace/domain'
import {
  err, failure, issue, ok,
  type AccountContext, type AccountVault, type AttributeDefinition, type AuthGrant, type AuthRefresh, type AuthStart, type CapabilityManifest, type Category,
  type ConnectionHealth, type ListingDraft, type ListingPatch, type ListingWriteResult, type MarketplaceAdapter, type NormalizedOrder, type Policy, type RemoteListing,
  type Result, type ValidationIssue, type ValidationReport, type VaultReadResult,
} from '@marketplace/integrations'
import { z } from 'zod'
import { createHttp, EtsyFailure, fail, ETSY_CONNECT_URL, type EtsyAppKey, type FetchLike, type FormValue, type Http } from './http.ts'
import { createForm, isEtsyId, localDraftIssues, patchForm, patchIssues, readProviderFields } from './listing-fields.ts'
import { etsyManifest, ETSY_PAGE_SIZE, ETSY_QUANTITY_MAX, ETSY_QUANTITY_MIN } from './manifest.ts'
import { hasSku, listingFromEtsy, MappingError, markerOf, moneyFromEtsy, orderFromReceipt, priceNumber, revisionOf } from './mapping.ts'
import { attributesOf, categoryOf, flattenTree, searchTree, summaryOf, type FlatTree } from './taxonomy.ts'
import * as W from './wire.ts'

/** Image bytes by image id (the worker gives a storage-backed reader). `not_found` refuses the listing data; `unavailable` is retried. */
export type MediaReader = {
  /** `accountId` is the account the read is for: a storage-backed reader derives the workspace from it, so an image id of another workspace is `not_found`. */
  read(imageId: string, signal?: AbortSignal, accountId?: string): Promise<{ readonly ok: true; readonly bytes: Uint8Array; readonly mimeType: string } | { readonly ok: false; readonly code: 'not_found' | 'unavailable' }>
}

type Recorded = { readonly fingerprint: string; readonly listing: RemoteListing }
type MaybeAsync<T> = T | Promise<T>
/** Keyed by account and a key of the adapter's own: `<operation> <idempotency key>` (a key is printable ASCII without spaces, and a persistent store cannot hold NUL). A persistent implementation (task E04a) is async; the in-memory one is not. */
type BoundedStore<V> = { get(accountId: string, key: string): MaybeAsync<V | undefined>; set(accountId: string, key: string, value: V): MaybeAsync<void> }
export type IdempotencyStore = BoundedStore<Recorded>
export type PendingCreateStore = BoundedStore<{ readonly fingerprint: string; readonly id: string }>

/** A bounded in-memory store (oldest entries leave first). Survives only the provider object, by design: see the header. */
export function createMemoryIdempotencyStore<V = Recorded>(capacity = 2000): BoundedStore<V> {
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

/** State shared by every adapter a provider builds: the taxonomy tree and properties (the same for every shop), shop currencies, outcomes. */
export type EtsyShared = {
  readonly idempotency: IdempotencyStore
  /** Listing id of a create that got that far, by account and key: lets a retry in the same process find a listing whose marker is already cleared. */
  readonly pendingCreates: PendingCreateStore
  tree: { at: number; tree: FlatTree } | null
  readonly properties: Map<string, { at: number; list: W.TaxonomyProperty[] }>
  readonly shops: Map<string, { at: number; currency: string }>
}
export type EtsyStores = { readonly idempotency?: IdempotencyStore; readonly pendingCreates?: PendingCreateStore }
export const createEtsyShared = (stores: EtsyStores = {}): EtsyShared => ({
  idempotency: stores.idempotency ?? createMemoryIdempotencyStore(),
  pendingCreates: stores.pendingCreates ?? createMemoryIdempotencyStore(),
  tree: null,
  properties: new Map(),
  shops: new Map(),
})

export type EtsyAdapterDeps = {
  readonly fetch: FetchLike
  readonly key: EtsyAppKey
  readonly vault: AccountVault
  readonly media: MediaReader
  readonly now?: () => Date
  /** A NEW credential reference per grant and refresh (M03 rule). Default `etsy/<accountId>/<uuid>`. */
  readonly newCredentialRef?: (accountId: string) => string
  readonly baseUrl?: string
  readonly timeoutMs?: number
  readonly shared?: EtsyShared
  readonly manifest?: CapabilityManifest
}

const CACHE_MS = 6 * 60 * 60 * 1000
const SHOP_CACHE_MS = 15 * 60 * 1000
const SCAN_STATES = ['draft', 'active', 'inactive', 'sold_out', 'expired'] as const
const LIST_STATES = ['draft', 'active', 'inactive', 'sold_out', 'expired', 'removed'] as const
const MAX_SCAN_PAGES = 50

const sha = (value: unknown) => createHash('sha256').update(canonicalJson(value as never)).digest('hex')
const parse = <S extends z.ZodType>(schema: S, body: unknown): z.output<S> => schema.parse(body)
const errorsOf = (issues: readonly ValidationIssue[]) => issues.some((i) => i.severity === 'error')
const reject = (issues: readonly ValidationIssue[]): never => fail('validation_rejected', { issues: issues.slice(0, 100) })

export function createEtsyAdapter(deps: EtsyAdapterDeps): MarketplaceAdapter {
  const manifest = deps.manifest ?? etsyManifest()
  const shared = deps.shared ?? createEtsyShared()
  const http: Http = createHttp({ fetch: deps.fetch, key: deps.key, ...(deps.baseUrl === undefined ? {} : { baseUrl: deps.baseUrl }), timeoutMs: deps.timeoutMs ?? 60_000 })
  const now = (ctx?: AccountContext) => ctx?.now?.() ?? deps.now?.() ?? new Date()
  const newRef = deps.newCredentialRef ?? ((accountId: string) => `etsy/${accountId}/${randomUUID()}`)

  // ---- plumbing ------------------------------------------------------------------------------------------------------------------------
  async function run<T>(write: boolean, body: () => Promise<T>): Promise<Result<T>> {
    try {
      return ok(await body())
    } catch (thrown) {
      if (thrown instanceof EtsyFailure) return failure(thrown.error)
      // An answer we cannot read (unexpected shape or money): after a write it may have been applied.
      if (thrown instanceof MappingError) return err('internal', { providerCode: thrown.code, outcomeUnknown: write })
      if (thrown instanceof z.ZodError) return err('internal', { providerCode: 'response_shape', outcomeUnknown: write })
      throw thrown // callOperation turns it into `internal`
    }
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
  const shopOf = (ctx: AccountContext): string => (isEtsyId(ctx.scope.externalAccountId) ? ctx.scope.externalAccountId : fail('not_found', { providerCode: 'shop_unknown' }))
  const listingIdOf = (id: string): string => (isEtsyId(id) ? id : fail('not_found', { providerCode: 'listing_unknown' }))

  async function call(ctx: AccountContext, c: Omit<Parameters<Http['send']>[0], 'accessToken' | 'signal'>, owner = true): Promise<unknown> {
    return http.send({ ...c, ...(owner ? { accessToken: await tokenOf(ctx) } : {}), signal: ctx.signal })
  }
  const get = (ctx: AccountContext, path: string, query?: Record<string, FormValue>) => call(ctx, { method: 'GET', path, ...(query ? { query } : {}), write: false })

  // ---- reads -----------------------------------------------------------------------------------------------------------------------------
  const readListing = async (ctx: AccountContext, id: string) => parse(W.listingSchema, await get(ctx, `/listings/${id}`))

  async function shopCurrency(ctx: AccountContext): Promise<string> {
    const shop = shopOf(ctx)
    const cached = shared.shops.get(shop)
    if (cached && now(ctx).getTime() - cached.at < SHOP_CACHE_MS) return cached.currency
    const answer = parse(W.shopSchema, await get(ctx, `/shops/${shop}`))
    const currency = (answer.currency_code ?? '').toUpperCase()
    if (currency.length !== 3) throw new MappingError('currency_unsupported')
    shared.shops.set(shop, { at: now(ctx).getTime(), currency })
    return currency
  }

  async function tree(ctx: AccountContext): Promise<FlatTree> {
    const t = now(ctx).getTime()
    if (shared.tree && t - shared.tree.at < CACHE_MS) return shared.tree.tree
    const answer = parse(W.taxonomyNodesSchema, await call(ctx, { method: 'GET', path: '/seller-taxonomy/nodes', write: false }, false))
    const flat = flattenTree(answer.results)
    shared.tree = { at: t, tree: flat }
    return flat
  }

  async function properties(ctx: AccountContext, taxonomyId: string): Promise<W.TaxonomyProperty[]> {
    const t = now(ctx).getTime()
    const cached = shared.properties.get(taxonomyId)
    if (cached && t - cached.at < CACHE_MS) return cached.list
    const answer = parse(W.taxonomyPropertiesSchema, await call(ctx, { method: 'GET', path: `/seller-taxonomy/nodes/${taxonomyId}/properties`, write: false }, false))
    shared.properties.set(taxonomyId, { at: t, list: answer.results })
    return answer.results
  }

  async function readInventory(ctx: AccountContext, id: string): Promise<W.EtsyInventory | null> {
    try {
      return parse(W.inventorySchema, await get(ctx, `/listings/${id}/inventory`))
    } catch (thrown) {
      // "Listings you did not edit using the inventory tools have no inventory records" (spec): a fresh draft may have none.
      if (thrown instanceof EtsyFailure && thrown.error.code === 'not_found') return null
      throw thrown
    }
  }

  // ---- validation with the shop's facts ---------------------------------------------------------------------------------------------------
  type PropertyWrite = { readonly propertyId: number; readonly valueIds: number[]; readonly values: string[] }

  /** Category exists and is a leaf; attributes map to property value ids; required properties are present. */
  async function attributeIssues(ctx: AccountContext, categoryId: string, attributes: ListingDraft['attributes'], checkRequired: boolean): Promise<{ issues: ValidationIssue[]; writes: PropertyWrite[] }> {
    const issues: ValidationIssue[] = []
    const writes: PropertyWrite[] = []
    const node = (await tree(ctx)).byId.get(categoryId)
    if (!node) return { issues: [issue('categoryId', 'category_unknown', 'error', 'Etsy has no such category.')], writes }
    if (node.childIds.length > 0) issues.push(issue('categoryId', 'category_not_leaf', 'error', 'Choose the most specific Etsy category.'))
    const props = (await properties(ctx, categoryId)).filter((p) => p.supports_attributes !== false)
    for (const [key, raw] of Object.entries(attributes)) {
      const path = `attributes.${key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}`
      const prop = props.find((p) => String(p.property_id) === key)
      if (!prop) {
        issues.push(issue(path, 'attribute_unknown', 'error', 'This attribute does not exist for the Etsy category.'))
        continue
      }
      const names = (Array.isArray(raw) ? raw : [raw]).map((v) => String(v).trim()).filter((v) => v.length > 0)
      if (names.length > 1 && prop.is_multivalued !== true) issues.push(issue(path, 'attribute_single_value', 'error', 'This attribute takes one value.'))
      const valueIds: number[] = []
      for (const name of names) {
        const match = (prop.possible_values ?? []).find((v) => v.name.trim().toLowerCase() === name.toLowerCase())
        if (!match || match.value_id === null || match.value_id === undefined) issues.push(issue(path, 'attribute_value_unknown', 'error', 'Etsy does not offer this value for the attribute.'))
        else valueIds.push(match.value_id)
      }
      if (valueIds.length === names.length && names.length > 0) writes.push({ propertyId: prop.property_id, valueIds, values: names })
    }
    if (checkRequired) for (const p of props) if (p.is_required && !Object.hasOwn(attributes, String(p.property_id))) issues.push(issue(`attributes.${p.property_id}`, 'attribute_required', 'error', 'Etsy requires this attribute for the category.'))
    return { issues, writes }
  }

  /** Every check of a whole draft. The network checks run only when the local shape allows them. */
  async function checkDraft(ctx: AccountContext, draft: ListingDraft): Promise<{ issues: ValidationIssue[]; writes: PropertyWrite[] }> {
    const issues = localDraftIssues(manifest, draft)
    let writes: PropertyWrite[] = []
    const currency = await shopCurrency(ctx)
    if (draft.price.currency !== currency) issues.push(issue('price.currency', 'currency_mismatch', 'error', 'The price must be in the shop currency.'))
    if (draft.categoryId !== null && isEtsyId(draft.categoryId)) {
      const checked = await attributeIssues(ctx, draft.categoryId, draft.attributes, true)
      issues.push(...checked.issues)
      writes = checked.writes
    }
    return { issues, writes }
  }

  // ---- listing write steps ----------------------------------------------------------------------------------------------------------------
  const write = (ctx: AccountContext, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body: { form?: Record<string, FormValue>; json?: unknown; multipart?: FormData } = {}) =>
    call(ctx, { method, path, ...body, write: true })

  const patchListing = (ctx: AccountContext, id: string, form: Record<string, FormValue>) => write(ctx, 'PATCH', `/shops/${shopOf(ctx)}/listings/${id}`, { form })

  /** Replaces the inventory with ONE product and ONE offering (variations are not supported yet and are never overwritten). */
  async function writeInventory(ctx: AccountContext, id: string, change: { sku?: string; price?: ListingDraft['price']; quantity?: number; readiness?: string }): Promise<void> {
    const inventory = await readInventory(ctx, id)
    const products = (inventory?.products ?? []).filter((p) => p.is_deleted !== true)
    const offerings = products[0]?.offerings.filter((o) => o.is_deleted !== true) ?? []
    if (products.length > 1 || offerings.length > 1) reject([issue('quantity', 'variations_unsupported', 'error', 'This Etsy listing has variations, which are not supported yet.')])
    const product = products[0]
    const offering = offerings[0]
    const currentPrice = offering ? moneyFromEtsy(offering.price) : null
    const price = change.price ?? currentPrice
    const quantity = change.quantity ?? offering?.quantity
    if (price === null || quantity === undefined) reject([issue('price', 'inventory_incomplete', 'error', 'The Etsy listing has no price or quantity to keep.')])
    const readiness = change.readiness !== undefined ? Number(change.readiness) : (offering?.readiness_state_id ?? null)
    await write(ctx, 'PUT', `/listings/${id}/inventory`, {
      json: {
        products: [{
          sku: change.sku ?? product?.sku ?? null,
          property_values: (product?.property_values ?? []).map((v) => ({ property_id: v.property_id, value_ids: v.value_ids, scale_id: v.scale_id ?? null, property_name: v.property_name ?? '', values: v.values })),
          offerings: [{ price: priceNumber(price as NonNullable<typeof price>), quantity, is_enabled: offering?.is_enabled ?? true, readiness_state_id: readiness }],
        }],
        price_on_property: [],
        quantity_on_property: [],
        sku_on_property: [],
        readiness_state_on_property: [],
      },
    })
  }

  async function writeProperties(ctx: AccountContext, id: string, writes: readonly PropertyWrite[]): Promise<void> {
    for (const w of writes) await write(ctx, 'PUT', `/shops/${shopOf(ctx)}/listings/${id}/properties/${w.propertyId}`, { form: { value_ids: w.valueIds, values: w.values } })
  }

  /**
   * Makes the listing hold as many images as the draft, in order: uploads the missing ones (rank = position) and deletes surplus ones from the
   * end. Etsy keeps no id of ours on an image, so an image REPLACED at the same position is not detected (documented limit).
   */
  async function ensureImages(ctx: AccountContext, id: string, images: ListingDraft['images']): Promise<void> {
    const current = parse(W.imagesSchema, await get(ctx, `/listings/${id}/images`)).results.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    for (const surplus of current.slice(images.length).reverse()) await write(ctx, 'DELETE', `/shops/${shopOf(ctx)}/listings/${id}/images/${surplus.listing_image_id}`)
    for (let i = current.length; i < images.length; i += 1) {
      const image = images[i] as ListingDraft['images'][number]
      const read = await deps.media.read(image.imageId, ctx.signal, ctx.accountId)
      if (!read.ok) {
        if (read.code === 'not_found') reject([issue(`images[${i}]`, 'image_unreadable', 'error', 'This photo could not be read.')])
        fail('unavailable', { message: 'The photo store is unavailable.', providerCode: 'media_unavailable' })
      }
      const ok_ = read as Extract<typeof read, { ok: true }>
      const form = new FormData()
      form.append('image', new Blob([ok_.bytes as Uint8Array<ArrayBuffer>], { type: ok_.mimeType }), `photo-${i + 1}.${ok_.mimeType === 'image/png' ? 'png' : 'jpg'}`)
      form.append('rank', String(i + 1))
      await write(ctx, 'POST', `/shops/${shopOf(ctx)}/listings/${id}/images`, { multipart: form })
    }
  }

  /** Brings a draft (new or adopted) to the draft's content. Each step is idempotent, so an interrupted create resumes here. */
  async function completeDraft(ctx: AccountContext, id: string, draft: ListingDraft, writes: readonly PropertyWrite[]): Promise<void> {
    await writeInventory(ctx, id, { sku: draft.sku, price: draft.price, quantity: draft.quantity, ...(draft.policies.fulfilment === undefined ? {} : { readiness: draft.policies.fulfilment }) })
    await writeProperties(ctx, id, writes)
    await ensureImages(ctx, id, draft.images)
    const { productId: _p, sku: _s, ...asPatch } = draft
    const form = patchForm(asPatch)
    // The marker stays in `materials` until the very last write (activation), so a lost activation answer still finds the listing as ours.
    delete form.materials
    await patchListing(ctx, id, form)
  }

  type Found = { kind: 'ours' | 'draft' | 'listed'; listing: W.EtsyListing }
  /**
   * Decision #135, refined: a listing in any state but removed that carries OUR marker is an earlier attempt of this create (adopted, even when
   * already active); otherwise a listed (non-draft) listing with the SKU is a duplicate, and a draft with the SKU is adopted.
   */
  async function findExisting(ctx: AccountContext, sku: string, marker: string): Promise<Found | null> {
    let draft: W.EtsyListing | null = null
    let listed: W.EtsyListing | null = null
    for (const state of SCAN_STATES) {
      for (let page = 0, offset = 0; ; page += 1) {
        if (page >= MAX_SCAN_PAGES) fail('conflict', { message: 'The shop has too many listings to check for an earlier attempt.', providerCode: 'scan_limit' })
        const answer = parse(W.listingsSchema, await get(ctx, `/shops/${shopOf(ctx)}/listings`, { state, limit: ETSY_PAGE_SIZE, offset }))
        for (const l of answer.results) {
          if (l.state === 'removed') continue
          if ((l.materials ?? []).includes(marker)) return { kind: 'ours', listing: l }
          if (!hasSku(l, sku)) continue
          if (l.state === 'draft') draft ??= l
          else listed ??= l
        }
        offset += answer.results.length
        if (answer.results.length < ETSY_PAGE_SIZE || (answer.count !== null && answer.count !== undefined && offset >= answer.count)) break
      }
    }
    if (listed !== null) return { kind: 'listed', listing: listed }
    return draft === null ? null : { kind: 'draft', listing: draft }
  }

  /** The listing an earlier attempt of this create in THIS process got to (its marker may already be cleared), if it still holds our SKU or marker. */
  async function pendingCreate(ctx: AccountContext, key: string, fingerprint: string, sku: string, marker: string): Promise<Found | null> {
    const hit = await storeRead(() => shared.pendingCreates.get(ctx.accountId, `create ${key}`))
    if (!hit) return null
    if (hit.fingerprint !== fingerprint) fail('conflict', { message: 'The idempotency key was already used for a different request.', providerCode: 'idempotency_key_reused' })
    let l: W.EtsyListing
    try {
      l = await readListing(ctx, hit.id)
    } catch (thrown) {
      if (thrown instanceof EtsyFailure && thrown.error.code === 'not_found') return null
      throw thrown
    }
    return l.state !== 'removed' && (hasSku(l, sku) || (l.materials ?? []).includes(marker)) ? { kind: 'ours', listing: l } : null
  }

  // ---- idempotency and revisions ------------------------------------------------------------------------------------------------------
  /**
   * A write to a store is best effort: the work on Etsy is already done, and without the record a retry still finds the listing by its marker or SKU
   * (see the header), so a store failure must not turn an applied write into a failed one. A READ failure does propagate: nothing was written yet.
   */
  /** A record store that cannot be READ fails the call BEFORE any write, as a retryable `unavailable` (not `internal` with an unknown outcome, which is never retried). */
  const storeRead = async <T>(read: () => MaybeAsync<T>): Promise<T> => {
    try {
      return await read()
    } catch {
      return fail('unavailable', { message: 'The idempotency record store is unavailable.', providerCode: 'store_unavailable' })
    }
  }
  // A thunk, so a store whose `set` throws SYNCHRONOUSLY is caught too (the database store only rejects).
  const bestEffort = async (write: () => MaybeAsync<void>): Promise<void> => {
    try {
      await write()
    } catch {
      /* shortcut: the record is lost, recovery falls back to the scan; add a counter when the adapter gets a logger */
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
   * The revision gate: the listing as it is now, or a replay when the requested effect is already visible under a moved revision, or
   * `stale_revision`. `shows` answers only for effects the listing answer shows; anything else counts as not shown (never assumed applied).
   */
  async function gate(ctx: AccountContext, id: string, expected: string, shows: (l: W.EtsyListing) => boolean): Promise<{ current: W.EtsyListing; replay: RemoteListing | null }> {
    const current = await readListing(ctx, id)
    const revision = revisionOf(current)
    if (revision === expected) return { current, replay: null }
    if (shows(current)) return { current, replay: listingFromEtsy(current, now(ctx)) }
    return fail('stale_revision', { currentRemoteRevision: revision })
  }
  const sameMoney = (l: W.EtsyListing, price: ListingDraft['price']) => {
    if (!l.price) return false
    try {
      const m = moneyFromEtsy(l.price)
      return m.minor === price.minor && m.currency === price.currency
    } catch {
      return false
    }
  }
  const COMPARABLE = new Set(['title', 'description', 'price', 'quantity', 'categoryId'])
  const showsPatch = (patch: ListingPatch) => (l: W.EtsyListing) =>
    Object.keys(patch).every((k) => COMPARABLE.has(k)) &&
    (patch.title === undefined || l.title === patch.title) &&
    (patch.description === undefined || l.description === patch.description) &&
    (patch.price === undefined || sameMoney(l, patch.price)) &&
    (patch.quantity === undefined || l.quantity === patch.quantity) &&
    (patch.categoryId === undefined || String(l.taxonomy_id ?? '') === String(patch.categoryId ?? ''))

  async function finish(ctx: AccountContext, operation: string, key: string, fingerprint: string, id: string, replayed: boolean): Promise<ListingWriteResult> {
    const listing = listingFromEtsy(await readListing(ctx, id), now(ctx))
    await remember(ctx, operation, key, fingerprint, listing)
    return { listing, replayed }
  }
  const replayOf = async (ctx: AccountContext, operation: string, key: string, fingerprint: string, listing: RemoteListing): Promise<ListingWriteResult> => {
    await remember(ctx, operation, key, fingerprint, listing)
    return { listing, replayed: true }
  }
  const ensureNotRemoved = (l: W.EtsyListing) => {
    if (l.state === 'removed') fail('conflict', { message: 'Etsy removed this listing.', providerCode: 'listing_removed' })
  }

  // ---- receipts -----------------------------------------------------------------------------------------------------------------------
  const orderOf = (r: W.EtsyReceipt): NormalizedOrder => orderFromReceipt(r)
  const parseOrderCursor = (cursor: string | null | undefined): { offset: number; until: number | null } | null => {
    if (cursor === null || cursor === undefined) return { offset: 0, until: null }
    const m = /^r(\d{1,7})\.(\d{9,11})$/.exec(cursor)
    return m ? { offset: Number(m[1]), until: Number(m[2]) } : null
  }

  /**
   * The token exchange has already spent the one-time code (or the old refresh token, which Etsy rotates), so a store that keeps failing cannot be retried
   * by repeating the call: it would present a spent token and be refused. Retry the write a few times here, then say the owner must reconnect.
   */
  async function storeCredential(ref: string, secrets: Parameters<typeof deps.vault.write>[1]): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) if ((await deps.vault.write(ref, secrets)).ok) return
    fail('auth_expired', { message: 'The credential could not be stored after the token exchange; reconnect the account.', providerCode: 'credential_store_failed' })
  }

  // ---- the adapter --------------------------------------------------------------------------------------------------------------------
  const adapter = {
    manifest,

    async beginAuth(_ctx: AccountContext, input: { redirectUri: string; state: string; codeChallenge?: string | undefined; scopes?: string[] | undefined }): Promise<Result<AuthStart>> {
      if (input.codeChallenge === undefined) return err('validation_rejected', { issues: [issue('codeChallenge', 'pkce_required', 'error', 'Etsy requires PKCE for every authorisation.')] })
      const url = new URL(ETSY_CONNECT_URL)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', deps.key.keystring)
      url.searchParams.set('redirect_uri', input.redirectUri)
      // Decision #132: never ask for more than the manifest lists (a caller may narrow the request, never widen it).
      if ((input.scopes ?? []).some((s) => !manifest.auth.scopes.includes(s))) return err('validation_rejected', { issues: [issue('scopes', 'scope_not_allowed', 'error', 'Only the scopes in the manifest may be requested.')] })
      url.searchParams.set('scope', (input.scopes ?? manifest.auth.scopes).join(' '))
      url.searchParams.set('state', input.state)
      url.searchParams.set('code_challenge', input.codeChallenge)
      url.searchParams.set('code_challenge_method', 'S256')
      return ok({ authorizationUrl: url.toString(), state: input.state })
    },

    async completeAuth(ctx: AccountContext, input: { code: string; state: string; redirectUri: string; codeVerifier?: string | undefined }): Promise<Result<AuthGrant>> {
      return run(false, async () => {
        if (input.codeVerifier === undefined) return reject([issue('codeVerifier', 'pkce_required', 'error', 'Etsy requires PKCE for every authorisation.')])
        const token = parse(W.tokenSchema, await http.token({ grant_type: 'authorization_code', client_id: deps.key.keystring, redirect_uri: input.redirectUri, code: input.code, code_verifier: input.codeVerifier }, ctx.signal))
        const me = parse(W.selfSchema, await http.send({ method: 'GET', path: '/users/me', accessToken: token.access_token, write: false, signal: ctx.signal }))
        const scopes = (token.scope ?? '').split(/\s+/).filter((s) => /^[\x21-\x7e]{1,300}$/.test(s)).slice(0, 100)
        const accessExpiresAt = new Date(now(ctx).getTime() + token.expires_in * 1000).toISOString()
        const ref = newRef(ctx.accountId)
        await storeCredential(ref, { accessToken: token.access_token, refreshToken: token.refresh_token, accessExpiresAt, scopes })
        return { credentialRef: ref, externalAccountId: String(me.shop_id), region: null, grantedScopes: scopes, accessExpiresAt }
      })
    },

    async refreshAuth(ctx: AccountContext): Promise<Result<AuthRefresh>> {
      return run(false, async () => {
        const secrets = await secretsOf(ctx)
        if (secrets.refreshToken === null) fail('auth_expired', { providerCode: 'refresh_token_missing' })
        const token = parse(W.tokenSchema, await http.token({ grant_type: 'refresh_token', client_id: deps.key.keystring, refresh_token: secrets.refreshToken as string }, ctx.signal))
        // The answer carries a refresh token that must replace the old one (docs/etsy-prerequisites.md section 2): always store the returned one.
        const scopes = token.scope ? token.scope.split(/\s+/).filter((s) => /^[\x21-\x7e]{1,300}$/.test(s)).slice(0, 100) : [...secrets.scopes]
        const accessExpiresAt = new Date(now(ctx).getTime() + token.expires_in * 1000).toISOString()
        const ref = newRef(ctx.accountId)
        await storeCredential(ref, { accessToken: token.access_token, refreshToken: token.refresh_token, accessExpiresAt, scopes })
        return { credentialRef: ref, grantedScopes: scopes, accessExpiresAt }
      })
    },

    async checkHealth(ctx: AccountContext): Promise<Result<ConnectionHealth>> {
      return run(false, async () => {
        const checkedAt = now(ctx).toISOString()
        const health = (status: ConnectionHealth['status'], reason: string | null, accessExpiresAt: string | null, missingScopes: string[] = []): ConnectionHealth => ({ status, checkedAt, accessExpiresAt, missingScopes, reason })
        const ref = ctx.scope.credentialRef
        const read = ref === null ? null : await deps.vault.read(ref)
        if (read === null || (!read.ok && (read.code === 'credential_not_found' || read.code === 'credential_invalid'))) return health('reauth_required', 'credential_missing', null)
        if (!read.ok) return vaultFailure(read)
        const expiresAt = read.secrets.accessExpiresAt
        const expiry = expiresAt === null ? null : Date.parse(expiresAt)
        if (expiry !== null && Number.isFinite(expiry) && expiry <= now(ctx).getTime()) return health('reauth_required', 'token_expired', expiresAt)
        let me: z.output<typeof W.selfSchema>
        try {
          me = parse(W.selfSchema, await http.send({ method: 'GET', path: '/users/me', accessToken: read.secrets.accessToken, write: false, signal: ctx.signal }))
        } catch (thrown) {
          if (thrown instanceof EtsyFailure && thrown.error.code === 'auth_expired') return health('reauth_required', 'token_expired', expiresAt)
          throw thrown
        }
        if (isEtsyId(ctx.scope.externalAccountId) && String(me.shop_id) !== ctx.scope.externalAccountId) return health('failing', 'not_found', expiresAt)
        const missing = manifest.auth.scopes.filter((s) => !read.secrets.scopes.includes(s))
        if (missing.length > 0) return health('degraded', 'scope_missing', expiresAt, missing)
        if (read.secrets.scopes.some((s) => !manifest.auth.scopes.includes(s))) return health('degraded', 'scope_unexpected', expiresAt) // wider than decision #132 allows
        return health('healthy', null, expiresAt)
      })
    },

    async validateListing(ctx: AccountContext, draft: ListingDraft): Promise<Result<ValidationReport>> {
      return run(false, async () => {
        const { issues } = await checkDraft(ctx, draft)
        const bounded = issues.slice(0, 100)
        return { valid: !errorsOf(bounded), issues: bounded, checkedAt: now(ctx).toISOString() }
      })
    },

    // ---- taxonomy -------------------------------------------------------------------------------------------------------------------
    async searchCategories(ctx: AccountContext, input: { query: string; parentId?: string | null | undefined; page?: { cursor?: string | null | undefined; limit?: number | undefined } | undefined }) {
      return run(false, async () => {
        const cursor = input.page?.cursor
        if (cursor !== null && cursor !== undefined && !/^\d{1,6}$/.test(cursor)) reject([issue('page.cursor', 'cursor_invalid', 'error', 'The page cursor is not valid.')])
        const offset = cursor === null || cursor === undefined ? 0 : Number(cursor)
        const limit = input.page?.limit ?? 50
        const matches = searchTree(await tree(ctx), input.query, input.parentId)
        const items = matches.slice(offset, offset + limit).map(summaryOf)
        return { items, nextCursor: offset + items.length < matches.length && items.length > 0 ? String(offset + items.length) : null }
      })
    },

    async getCategory(ctx: AccountContext, input: { categoryId: string }): Promise<Result<Category>> {
      return run(false, async () => {
        const node = (await tree(ctx)).byId.get(input.categoryId)
        return node ? categoryOf(node) : fail('not_found', { providerCode: 'category_unknown' })
      })
    },

    async getCategoryAttributes(ctx: AccountContext, input: { categoryId: string }): Promise<Result<AttributeDefinition[]>> {
      return run(false, async () => {
        if (!(await tree(ctx)).byId.has(input.categoryId)) fail('not_found', { providerCode: 'category_unknown' })
        return attributesOf(await properties(ctx, input.categoryId))
      })
    },

    async getPolicies(ctx: AccountContext, input: { kind: Policy['kind'] }): Promise<Result<Policy[]>> {
      return run(false, async () => {
        const shop = shopOf(ctx)
        if (input.kind === 'shipping') {
          const answer = parse(W.shippingProfilesSchema, await get(ctx, `/shops/${shop}/shipping-profiles`))
          return answer.results.map((p) => ({ id: String(p.shipping_profile_id), kind: 'shipping' as const, name: (p.title ?? '').trim().slice(0, 200) || `Shipping profile ${p.shipping_profile_id}`, isDefault: false }))
        }
        if (input.kind === 'fulfilment') {
          const out: Policy[] = []
          for (let offset = 0, page = 0; page < 20; page += 1) {
            const answer = parse(W.processingProfilesSchema, await get(ctx, `/shops/${shop}/readiness-state-definitions`, { limit: 100, offset }))
            for (const p of answer.results) {
              const label = (p.processing_days_display_label ?? '').trim()
              const days = p.min_processing_days !== null && p.min_processing_days !== undefined ? ` (${p.min_processing_days}-${p.max_processing_days ?? p.min_processing_days} days)` : ''
              out.push({ id: String(p.readiness_state_id), kind: 'fulfilment', name: (label || `${p.readiness_state === 'made_to_order' ? 'Made to order' : 'Ready to ship'}${days}`).slice(0, 200), isDefault: false })
            }
            offset += answer.results.length
            if (answer.results.length < 100) break
          }
          return out
        }
        if (input.kind === 'returns') {
          const answer = parse(W.returnPoliciesSchema, await get(ctx, `/shops/${shop}/policies/return`))
          return answer.results.map((p) => ({
            id: String(p.return_policy_id),
            kind: 'returns' as const,
            name: p.accepts_returns ? `Returns accepted${p.return_deadline ? ` within ${p.return_deadline} days` : ''}${p.accepts_exchanges ? ', exchanges accepted' : ''}` : (p.accepts_exchanges ? 'Exchanges only' : 'No returns or exchanges'),
            isDefault: false,
          }))
        }
        return []
      })
    },

    // ---- listing writes -------------------------------------------------------------------------------------------------------------
    async createListing(ctx: AccountContext, input: { idempotencyKey: string; draft: ListingDraft; publish: boolean }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const { idempotencyKey: key, draft, publish } = input
        const fingerprint = sha({ draft, publish })
        const replay = await recorded(ctx, 'create', key, fingerprint)
        if (replay) return replay
        const checked = await checkDraft(ctx, draft)
        if (errorsOf(checked.issues)) reject(checked.issues)
        const marker = markerOf(key)
        const found = (await pendingCreate(ctx, key, fingerprint, draft.sku, marker)) ?? (await findExisting(ctx, draft.sku, marker))
        if (found?.kind === 'listed') fail('duplicate', { message: 'A listing with this SKU already exists on Etsy.', existingRemoteId: String(found.listing.listing_id) })
        const id = found !== null ? String(found.listing.listing_id) : String(parse(W.listingSchema, await write(ctx, 'POST', `/shops/${shopOf(ctx)}/listings`, { form: createForm(draft, marker) })).listing_id)
        await bestEffort(() => shared.pendingCreates.set(ctx.accountId, `create ${key}`, { fingerprint, id }))
        await completeDraft(ctx, id, draft, checked.writes)
        // ONE last write activates (when asked and still a draft) and clears the marker: applied or not as a whole.
        const activate = publish && (found === null || found.listing.state === 'draft')
        await patchListing(ctx, id, { ...(activate ? { state: 'active' } : {}), materials: readProviderFields(draft.providerFields, false).values.materials ?? [] })
        return finish(ctx, 'create', key, fingerprint, id, found !== null)
      })
    },

    async updateListing(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string; patch: ListingPatch }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const { idempotencyKey: key, patch } = input
        const id = listingIdOf(input.ref.listingId)
        const fingerprint = sha({ id, patch })
        const replay = await recorded(ctx, 'update', key, fingerprint)
        if (replay) return replay
        const { current, replay: shown } = await gate(ctx, id, input.expectedRemoteRevision, showsPatch(patch))
        if (shown) return replayOf(ctx, 'update', key, fingerprint, shown)
        ensureNotRemoved(current)
        const currency = current.price?.currency_code.toUpperCase() ?? (patch.price !== undefined ? await shopCurrency(ctx) : null)
        const issues = patchIssues(patch, currency)
        let writes: PropertyWrite[] = []
        const category = patch.categoryId ?? (current.taxonomy_id ? String(current.taxonomy_id) : null)
        if (patch.attributes !== undefined && category !== null && isEtsyId(category)) {
          const checked = await attributeIssues(ctx, category, patch.attributes, false)
          issues.push(...checked.issues)
          writes = checked.writes
        }
        if (errorsOf(issues)) reject(issues)
        const form = patchForm(patch)
        if (Object.keys(form).length > 0) await patchListing(ctx, id, form)
        if (patch.price !== undefined || patch.quantity !== undefined || patch.policies?.fulfilment !== undefined) {
          await writeInventory(ctx, id, { ...(patch.price === undefined ? {} : { price: patch.price }), ...(patch.quantity === undefined ? {} : { quantity: patch.quantity }), ...(patch.policies?.fulfilment === undefined ? {} : { readiness: patch.policies.fulfilment }) })
        }
        await writeProperties(ctx, id, writes)
        if (patch.images !== undefined) await ensureImages(ctx, id, patch.images)
        return finish(ctx, 'update', key, fingerprint, id, false)
      })
    },

    async endListing(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string; reason: string }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const id = listingIdOf(input.ref.listingId)
        const fingerprint = sha({ id, end: true })
        const replay = await recorded(ctx, 'end', input.idempotencyKey, fingerprint)
        if (replay) return replay
        const ended = (l: W.EtsyListing) => l.state === 'inactive' || l.state === 'expired' || l.state === 'sold_out'
        const { current, replay: shown } = await gate(ctx, id, input.expectedRemoteRevision, ended)
        if (shown) return replayOf(ctx, 'end', input.idempotencyKey, fingerprint, shown)
        ensureNotRemoved(current)
        if (current.state === 'draft') fail('conflict', { message: 'A draft is not listed; it cannot be ended.', providerCode: 'listing_is_draft' })
        // Deactivation is the only end (decision #132: never delete). Already ended states need no write.
        if (current.state === 'active') await patchListing(ctx, id, { state: 'inactive' })
        return finish(ctx, 'end', input.idempotencyKey, fingerprint, id, false)
      })
    },

    async relistListing(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const id = listingIdOf(input.ref.listingId)
        const fingerprint = sha({ id, relist: true })
        const replay = await recorded(ctx, 'relist', input.idempotencyKey, fingerprint)
        if (replay) return replay
        const { current, replay: shown } = await gate(ctx, id, input.expectedRemoteRevision, (l) => l.state === 'active')
        if (shown) return replayOf(ctx, 'relist', input.idempotencyKey, fingerprint, shown)
        // Only an INACTIVE listing is reactivated. Expired and sold-out relisting renews with fees or resets quantity to 1 (unverified): refused.
        if (current.state !== 'inactive') fail('conflict', { message: 'Only a deactivated listing can be reactivated.', providerCode: `listing_${current.state.replace(/[^a-z_]/g, '_').slice(0, 20)}` })
        await patchListing(ctx, id, { state: 'active' })
        return finish(ctx, 'relist', input.idempotencyKey, fingerprint, id, false)
      })
    },

    async setPrice(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string; price: ListingDraft['price'] }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const id = listingIdOf(input.ref.listingId)
        const fingerprint = sha({ id, price: input.price })
        const replay = await recorded(ctx, 'set_price', input.idempotencyKey, fingerprint)
        if (replay) return replay
        const { current, replay: shown } = await gate(ctx, id, input.expectedRemoteRevision, (l) => sameMoney(l, input.price))
        if (shown) return replayOf(ctx, 'set_price', input.idempotencyKey, fingerprint, shown)
        ensureNotRemoved(current)
        const currency = current.price?.currency_code.toUpperCase() ?? (await shopCurrency(ctx))
        if (input.price.currency !== currency) reject([issue('price.currency', 'currency_mismatch', 'error', 'The price must be in the shop currency.')])
        if (BigInt(input.price.minor) <= 0n) reject([issue('price.minor', 'price_not_positive', 'error', 'The price must be greater than zero.')])
        await writeInventory(ctx, id, { price: input.price })
        return finish(ctx, 'set_price', input.idempotencyKey, fingerprint, id, false)
      })
    },

    async setQuantity(ctx: AccountContext, input: { idempotencyKey: string; ref: { listingId: string }; expectedRemoteRevision: string; quantity: number }): Promise<Result<ListingWriteResult>> {
      return run(true, async () => {
        const id = listingIdOf(input.ref.listingId)
        const fingerprint = sha({ id, quantity: input.quantity })
        const replay = await recorded(ctx, 'set_quantity', input.idempotencyKey, fingerprint)
        if (replay) return replay
        const { current, replay: shown } = await gate(ctx, id, input.expectedRemoteRevision, (l) => l.quantity === input.quantity)
        if (shown) return replayOf(ctx, 'set_quantity', input.idempotencyKey, fingerprint, shown)
        ensureNotRemoved(current)
        // Quantity 0 through the inventory endpoint is unverified: the core ends the listing instead (manifest quantityMin).
        if (input.quantity < ETSY_QUANTITY_MIN || input.quantity > ETSY_QUANTITY_MAX) reject([issue('quantity', 'quantity_out_of_range', 'error', `The quantity must be between ${ETSY_QUANTITY_MIN} and ${ETSY_QUANTITY_MAX}.`)])
        await writeInventory(ctx, id, { quantity: input.quantity })
        return finish(ctx, 'set_quantity', input.idempotencyKey, fingerprint, id, false)
      })
    },

    // ---- listing reads --------------------------------------------------------------------------------------------------------------
    async getListing(ctx: AccountContext, input: { ref: { listingId: string } }): Promise<Result<RemoteListing>> {
      return run(false, async () => listingFromEtsy(await readListing(ctx, listingIdOf(input.ref.listingId)), now(ctx)))
    },

    /** Every state in turn (`getListingsByShop` filters by ONE state), offset paging. Etsy offers no id order: see docs/etsy-adapter.md. */
    async listListings(ctx: AccountContext, input: { page?: { cursor?: string | null | undefined; limit?: number | undefined } | undefined }) {
      return run(false, async () => {
        const cursor = input.page?.cursor
        let stateIndex = 0
        let offset = 0
        if (cursor !== null && cursor !== undefined) {
          const m = /^l(\d)\.(\d{1,7})$/.exec(cursor)
          if (!m || Number(m[1]) >= LIST_STATES.length) reject([issue('page.cursor', 'cursor_invalid', 'error', 'The page cursor is not valid.')])
          stateIndex = Number((m as RegExpExecArray)[1])
          offset = Number((m as RegExpExecArray)[2])
        }
        const limit = Math.min(input.page?.limit ?? ETSY_PAGE_SIZE, ETSY_PAGE_SIZE)
        const observedAt = now(ctx)
        // An empty state moves on to the next one in the same call, so a page with no items is always the last.
        for (; stateIndex < LIST_STATES.length; stateIndex += 1, offset = 0) {
          const answer = parse(W.listingsSchema, await get(ctx, `/shops/${shopOf(ctx)}/listings`, { state: LIST_STATES[stateIndex], limit, offset }))
          if (answer.results.length === 0) continue
          const next = offset + answer.results.length
          const more = answer.results.length >= limit || (answer.count !== null && answer.count !== undefined && next < answer.count)
          const nextCursor = more ? `l${stateIndex}.${next}` : stateIndex + 1 < LIST_STATES.length ? `l${stateIndex + 1}.0` : null
          return { items: answer.results.map((l) => listingFromEtsy(l, observedAt)), nextCursor }
        }
        return { items: [], nextCursor: null }
      })
    },

    async reconcileListings(ctx: AccountContext, input: { refs: { listingId: string; offerId: string | null }[] }) {
      return run(false, async () => {
        const observedAt = now(ctx)
        const ids = [...new Set(input.refs.map((r) => r.listingId).filter(isEtsyId))]
        const byId = new Map<string, W.EtsyListing>()
        if (ids.length > 0) {
          try {
            const answer = parse(W.listingsSchema, await get(ctx, '/listings/batch', { listing_ids: ids }))
            for (const l of answer.results) byId.set(String(l.listing_id), l)
          } catch (thrown) {
            if (!(thrown instanceof EtsyFailure) || thrown.error.code === 'auth_expired' || thrown.error.code === 'rate_limited') throw thrown
            // Any other batch failure: ask about each listing on its own below, so one bad id does not fail the others.
          }
        }
        // Absent from the batch is not proof of absence (owner-only states may be omitted): every absent id is read on its own.
        const single = new Map<string, Result<W.EtsyListing>>()
        for (const id of ids) {
          if (byId.has(id)) continue
          try {
            single.set(id, ok(await readListing(ctx, id)))
          } catch (thrown) {
            if (thrown instanceof EtsyFailure) {
              if (thrown.error.code === 'auth_expired' || thrown.error.code === 'rate_limited') throw thrown
              single.set(id, failure(thrown.error))
            } else if (thrown instanceof z.ZodError) single.set(id, err('internal', { providerCode: 'response_shape' }))
            else throw thrown
          }
        }
        const items = input.refs.map((ref) => {
          if (!isEtsyId(ref.listingId)) return { outcome: 'missing' as const, ref }
          const listing = byId.get(ref.listingId) ?? (single.get(ref.listingId)?.ok ? (single.get(ref.listingId) as { value: W.EtsyListing }).value : undefined)
          if (listing) {
            try {
              return { outcome: 'found' as const, ref, listing: listingFromEtsy(listing, observedAt) }
            } catch {
              return { outcome: 'error' as const, ref, error: err('internal', { providerCode: 'listing_unmappable' }).error }
            }
          }
          const res = single.get(ref.listingId)
          if (res && !res.ok && res.error.code === 'not_found') return { outcome: 'missing' as const, ref }
          return { outcome: 'error' as const, ref, error: res && !res.ok ? res.error : err('internal', { providerCode: 'listing_unread' }).error }
        })
        return { observedAt: observedAt.toISOString(), items }
      })
    },

    // ---- orders ---------------------------------------------------------------------------------------------------------------------
    /**
     * Receipts changed since `updatedSince`, oldest change first, offset paging. The first page FREEZES the upper bound (`max_last_modified` =
     * now), so a receipt changed during the scan does not shift later pages; it is picked up by the next poll (S01 overlaps). The cursor
     * holds the offset and that bound.
     */
    async listOrders(ctx: AccountContext, input: { page?: { cursor?: string | null | undefined; limit?: number | undefined } | undefined; updatedSince?: string | undefined }) {
      return run(false, async () => {
        const cursor = parseOrderCursor(input.page?.cursor)
        if (cursor === null) return reject([issue('page.cursor', 'cursor_invalid', 'error', 'The page cursor is not valid.')])
        const until = cursor.until ?? Math.floor(now(ctx).getTime() / 1000)
        const since = input.updatedSince === undefined ? null : Math.floor(Date.parse(input.updatedSince) / 1000)
        const limit = Math.min(input.page?.limit ?? ETSY_PAGE_SIZE, ETSY_PAGE_SIZE)
        const answer = parse(W.receiptsSchema, await get(ctx, `/shops/${shopOf(ctx)}/receipts`, {
          ...(since === null ? {} : { min_last_modified: Math.max(since, 946_684_800) }), max_last_modified: until, sort_on: 'updated', sort_order: 'asc', limit, offset: cursor.offset,
        }))
        const items = answer.results.map(orderOf)
        const next = cursor.offset + answer.results.length
        const more = answer.results.length > 0 && (answer.results.length >= limit || (answer.count !== null && answer.count !== undefined && next < answer.count))
        return { items, nextCursor: more ? `r${next}.${until}` : null }
      })
    },

    async getOrder(ctx: AccountContext, input: { externalOrderId: string }): Promise<Result<NormalizedOrder>> {
      return run(false, async () => {
        if (!isEtsyId(input.externalOrderId)) return fail('not_found', { providerCode: 'receipt_unknown' })
        return orderOf(parse(W.receiptSchema, await get(ctx, `/shops/${shopOf(ctx)}/receipts/${input.externalOrderId}`)))
      })
    },

    async reconcileOrders(ctx: AccountContext, input: { externalOrderIds: string[] }) {
      return run(false, async () => {
        const observedAt = now(ctx).toISOString()
        const items = []
        for (const id of input.externalOrderIds) {
          if (!isEtsyId(id)) {
            items.push({ outcome: 'missing' as const, externalOrderId: id })
            continue
          }
          try {
            items.push({ outcome: 'found' as const, externalOrderId: id, order: orderOf(parse(W.receiptSchema, await get(ctx, `/shops/${shopOf(ctx)}/receipts/${id}`))) })
          } catch (thrown) {
            if (thrown instanceof EtsyFailure) {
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
