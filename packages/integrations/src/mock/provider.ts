// The deterministic in-memory MOCK provider (task M02). It implements every operation of its manifest against a small remote state
// (listings, orders, an auth grant, recorded idempotency keys) that tests can seed, inspect, drift and reset. Faults come from the
// scenario script (`scenarios.ts`). No timers, no network, no module state: every `createMockProvider()` is independent, time comes
// from the injected clock and ids from a seeded generator. It holds NO secrets: credentials are references (`mock-vault:...`).
import { canonicalJson } from '@marketplace/domain'
import {
  adapterError, buildReport, checkDraftAgainstManifest, err, issue, ok, orderSchema,
  type AccountContext, type AccountScope, type AdapterErrorCode, type AdapterOperation, type AttributeDefinition, type CapabilityManifest, type Category,
  type CategorySummary, type CreateListingInput, type EndListingInput, type ListingDraft, type MarketplaceAdapter, type NormalizedOrder,
  type RelistListingInput, type RemoteListing, type RemoteRef, type Result, type SetPriceInput, type SetQuantityInput, type UpdateListingInput, type ValidationIssue,
} from '../index.ts'
import { createManualClock, createSeededIds, type Clock, type IdGenerator, type ManualClock } from './clock.ts'
import { mockManifest, MOCK_PROVIDER_KEY } from './manifest.ts'
import { createScenarios, type CallInfo, type Fault, type Scenarios } from './scenarios.ts'
import { categoryPath, isLeaf, MOCK_CATEGORIES, MOCK_CONDITIONS, MOCK_POLICIES } from './taxonomy-data.ts'

export const MOCK_ACCOUNT_ID = '00000000-0000-4000-8000-0000000000a1'
export const MOCK_AUTH_CODE = 'mock-code-0001'
const TOKEN_LIFETIME_SECONDS = 3600
const DEFAULT_RATE_LIMIT_SECONDS = 30
const ORDERS_PAGE_DEFAULT = 10
const CATEGORY_PAGE_DEFAULT = 20
const CATEGORY_PAGE_MAX = 100
const LISTINGS_PAGE_DEFAULT = 20
const LISTINGS_PAGE_MAX = 200

type State = RemoteListing['state']
type ListingRecord = { listingId: string; offerId: string; draft: ListingDraft; state: State; revision: number; publishedAt: string | null; endedAt: string | null }
type IdempotencyRecord = { fingerprint: string; snapshot: RemoteListing }
type Mods = { maxItems?: number; duplicate?: boolean; after?: ReturnType<typeof err> }

export type MockAuthSnapshot = { readonly granted: boolean; readonly revoked: boolean; readonly expiresAt: string | null; readonly credentialVersion: number }

/** Test access to the mock's remote state. Everything returned is a copy. */
export type MockRemote = {
  listings(): RemoteListing[]
  listingDraft(listingId: string): ListingDraft | undefined
  orders(): NormalizedOrder[]
  /** Adds one valid order (ids and timestamps from the generator and the clock). Strict schema: a name, address, email or phone is refused. */
  seedOrder(overrides?: Partial<NormalizedOrder>): string
  /** Adds `count` orders, `stepSeconds` apart in `updatedAt` (0: all share one timestamp, which exercises the id tie-break). Returns their ids. */
  seedOrders(count: number, options?: { stepSeconds?: number }): string[]
  /** The order changed at the provider: same id, newer `updatedAt` (it shows up in a later poll again). */
  touchOrder(externalOrderId: string): void
  /** The listing vanished at the provider (drift): reconcile reports it missing. */
  deleteListing(listingId: string): void
  /** Somebody changed the listing at the provider directly (drift): the revision moves. */
  driftListing(listingId: string, change: { price?: ListingDraft['price']; quantity?: number; state?: State; title?: string }): void
  /** A listing nobody created through this adapter (an orphan: made at the provider directly). Returns its id. The draft defaults to `draft()`'s shape. */
  seedListing(overrides?: Partial<ListingDraft>, state?: State): string
  /** Makes `reconcile.*` report an error for ONE item (the rest of the batch is answered normally). */
  failReconcileItem(kind: 'listing' | 'order', id: string, code?: AdapterErrorCode): void
  idempotencyKeys(): string[]
  auth(): MockAuthSnapshot
  /** The grant was revoked at the provider: every operation but auth answers `auth_expired` until `auth.refresh`. */
  revokeAuth(): void
}

export type MockProviderOptions = {
  readonly clock?: Clock
  readonly ids?: IdGenerator
  /** Seed of the default id generator (ignored when `ids` is given). */
  readonly seed?: number | string
  /** Order cursors older than this answer `conflict` (`cursor_expired`). Default: they never expire by age. */
  readonly cursorTtlSeconds?: number
  readonly manifest?: CapabilityManifest
}

export type MockProvider = {
  readonly adapter: MarketplaceAdapter
  readonly manifest: CapabilityManifest
  /** Advance it to wait out a rate limit or expire a token. Not a real clock; the default is a ManualClock. */
  readonly clock: Clock | ManualClock
  readonly scenarios: Scenarios
  readonly remote: MockRemote
  /** An account context that matches the manifest (provider key, environment, scopes). */
  context(overrides?: Partial<AccountScope>): AccountContext
  /** A draft this provider accepts; each call has a new SKU and product id. */
  draft(overrides?: Partial<ListingDraft>): ListingDraft
  /** Clears remote state, scenarios, counters and ids; the clock goes back to its start when it is a ManualClock. */
  reset(): void
}

const REJECT_DEFAULT: readonly ValidationIssue[] = [issue('title', 'rejected_by_provider', 'error', 'The marketplace rejected this field.')]
const iso = (ms: number): string => new Date(ms).toISOString()

export function createMockProvider(options: MockProviderOptions = {}): MockProvider {
  const manifest = options.manifest ?? mockManifest()
  const clock = options.clock ?? createManualClock()
  const ids = options.ids ?? createSeededIds(options.seed ?? 1)
  const scenarios = createScenarios()
  const nowMs = () => clock.now().getTime()
  const nowIso = () => iso(nowMs())

  let listings = new Map<string, ListingRecord>()
  let orders = new Map<string, NormalizedOrder>()
  let idempotency = new Map<string, IdempotencyRecord>()
  let itemFailures = new Map<string, AdapterErrorCode>()
  let usedCodes = new Set<string>()
  let limitedUntil: number | null = null
  let auth = { granted: false, revoked: false, expiresAtMs: null as number | null, version: 0 }
  let draftCount = 0

  // ---- helpers -------------------------------------------------------------------------------------------------------------
  const snapshot = (r: ListingRecord): RemoteListing => ({
    ref: { listingId: r.listingId, offerId: r.offerId },
    state: r.state,
    remoteRevision: `r${r.revision}`,
    url: `https://mock.example.test/listing/${r.listingId}`,
    title: r.draft.title,
    price: { ...r.draft.price },
    quantity: r.draft.quantity,
    categoryId: r.draft.categoryId,
    publishedAt: r.publishedAt,
    endedAt: r.endedAt,
    observedAt: nowIso(),
  })

  const find = (ref: RemoteRef): ListingRecord | undefined => {
    const r = listings.get(ref.listingId)
    return r && (ref.offerId === null || ref.offerId === r.offerId) ? r : undefined
  }

  function draftIssues(draft: ListingDraft): ValidationIssue[] {
    const out = checkDraftAgainstManifest(manifest, draft)
    const category = draft.categoryId === null ? undefined : MOCK_CATEGORIES.find((c) => c.id === draft.categoryId)
    if (draft.description.trim() === '') out.push(issue('description', 'description_empty', 'warning', 'A description helps buyers.'))
    if (draft.categoryId !== null) {
      if (!category) out.push(issue('categoryId', 'category_unknown', 'error', 'The category does not exist.'))
      else if (!isLeaf(category.id)) out.push(issue('categoryId', 'category_not_leaf', 'error', 'Choose a more specific category.'))
      else for (const def of category.attributes) out.push(...attributeIssues(def, draft.attributes[def.key]))
    }
    if (draft.condition !== null && !MOCK_CONDITIONS.some((c) => c.code === draft.condition)) out.push(issue('condition', 'condition_unknown', 'error', 'The condition is not offered by this marketplace.'))
    if (draft.policies.shipping === undefined) out.push(issue('policies.shipping', 'policy_required', 'error', 'A shipping policy is required.'))
    for (const kind of ['shipping', 'returns'] as const) {
      const id = draft.policies[kind]
      // Stryker disable next-line OptionalChaining: both policy kinds the loop visits exist in MOCK_POLICIES; `?.` is only a type guard
      if (id !== undefined && !MOCK_POLICIES[kind]?.some((p) => p.id === id)) out.push(issue(`policies.${kind}`, 'policy_unknown', 'error', 'The policy does not exist.'))
    }
    return out
  }

  const attributeIssues = (def: AttributeDefinition, value: ListingDraft['attributes'][string] | undefined): ValidationIssue[] => {
    const path = `attributes.${def.key}`
    if (value === undefined) return def.required ? [issue(path, 'attribute_required', 'error', `${def.name} is required.`)] : []
    if (def.kind === 'enum' && !(typeof value === 'string' && def.allowedValues.includes(value))) return [issue(path, 'attribute_value_invalid', 'error', `${def.name} has a value this category does not allow.`)]
    if (def.kind === 'text' && (typeof value !== 'string' || (def.maxLength !== null && value.length > def.maxLength))) return [issue(path, 'attribute_value_invalid', 'error', `${def.name} is too long or not text.`)]
    return []
  }

  const rejected = (issues: readonly ValidationIssue[]) => err('validation_rejected', { issues })

  // ---- the per-call pipeline: scenario faults, sticky rate limit, auth, then the operation ---------------------------------------
  function enter(op: AdapterOperation, info: CallInfo): { early?: ReturnType<typeof err>; mods: Mods } {
    const mods: Mods = {}
    const fault: Fault | undefined = scenarios.begin(op, info)
    const write = (['listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.set_price', 'listing.set_quantity'] as const).includes(op as never)
    if (fault) {
      switch (fault.kind) {
        case 'success': break
        case 'reject_fields': return { early: rejected(fault.issues ?? REJECT_DEFAULT), mods }
        case 'rate_limited': {
          const seconds = fault.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_SECONDS
          if (fault.sticky !== false) limitedUntil = nowMs() + seconds * 1000
          return { early: err('rate_limited', { retryAfterSeconds: seconds, ...(fault.providerMessage === undefined ? {} : { message: fault.providerMessage }) }), mods }
        }
        case 'unavailable': return { early: err('unavailable', { ...(fault.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: fault.retryAfterSeconds }), ...(fault.providerMessage === undefined ? {} : { message: fault.providerMessage }) }), mods }
        case 'auth_expired':
          auth.revoked = true
          return { early: err('auth_expired'), mods }
        case 'cursor_expired': return { early: err('conflict', { providerCode: 'cursor_expired', message: 'The page cursor has expired; start again from the beginning.' }), mods }
        case 'short_page': mods.maxItems = fault.size; break
        case 'duplicate_order_delivery': mods.duplicate = true; break
        case 'timeout_after_write':
          mods.after = err('timeout_after_write')
          break
        case 'internal': {
          const message = fault.providerMessage
          const failed = err('internal', { outcomeUnknown: write, ...(message === undefined ? {} : { message }) })
          if (write && fault.applied === true) mods.after = failed
          else return { early: failed, mods }
        }
      }
    }
    if (limitedUntil !== null) {
      if (nowMs() < limitedUntil) return { early: err('rate_limited', { retryAfterSeconds: Math.ceil((limitedUntil - nowMs()) / 1000) }), mods }
      limitedUntil = null
    }
    const isAuthOp = op === 'auth.begin' || op === 'auth.complete' || op === 'auth.refresh' || op === 'auth.health'
    if (!isAuthOp && (auth.revoked || (auth.expiresAtMs !== null && nowMs() >= auth.expiresAtMs))) return { early: err('auth_expired'), mods }
    return { mods }
  }

  async function perform<T>(op: AdapterOperation, info: CallInfo, body: (mods: Mods) => Result<T>): Promise<Result<T>> {
    const { early, mods } = enter(op, info)
    if (early) return early
    const result = body(mods)
    return result.ok && mods.after ? mods.after : result
  }

  // ---- idempotent writes ---------------------------------------------------------------------------------------------------------
  /** Replays a recorded key, refuses a key reused for different input, else undefined (the write proceeds). */
  function replay(key: string, fingerprint: string): Result<{ listing: RemoteListing; replayed: boolean }> | undefined {
    const record = idempotency.get(key)
    if (!record) return undefined
    if (record.fingerprint !== fingerprint) return err('conflict', { message: 'The idempotency key was already used for a different request.', providerCode: 'idempotency_key_reused' })
    return ok({ listing: { ...record.snapshot }, replayed: true })
  }
  const remember = (key: string, fingerprint: string, r: ListingRecord) => {
    const snap = snapshot(r)
    idempotency.set(key, { fingerprint, snapshot: snap })
    return ok({ listing: { ...snap }, replayed: false })
  }

  type Existing = { idempotencyKey: string; ref: RemoteRef; expectedRemoteRevision: string }
  /** Common path of the five writes on an existing listing. `change` returns an error to refuse, or applies the change. */
  function writeExisting(op: AdapterOperation, input: Existing, extra: unknown, change: (r: ListingRecord) => Result<never> | undefined): Result<{ listing: RemoteListing; replayed: boolean }> {
    const fingerprint = canonicalJson({ op, ref: input.ref, expected: input.expectedRemoteRevision, extra })
    const replayed = replay(input.idempotencyKey, fingerprint)
    if (replayed) return replayed
    const r = find(input.ref)
    if (!r) return err('not_found', { message: 'The listing does not exist.' })
    if (`r${r.revision}` !== input.expectedRemoteRevision) return err('stale_revision', { currentRemoteRevision: `r${r.revision}` })
    const refused = change(r)
    if (refused) return refused
    r.revision += 1
    return remember(input.idempotencyKey, fingerprint, r)
  }

  const conflictAt = (r: ListingRecord, message: string) => err('conflict', { message, currentRemoteRevision: `r${r.revision}` })

  function changeDraft(op: AdapterOperation, input: Existing, patch: Partial<ListingDraft>) {
    return writeExisting(op, input, patch, (r) => {
      if (r.state !== 'active' && r.state !== 'draft') return conflictAt(r, 'The listing is not open for changes.')
      const merged = { ...r.draft, ...patch }
      const problems = draftIssues(merged).filter((i) => i.severity === 'error')
      if (problems.length > 0) return rejected(problems)
      r.draft = merged
      return undefined
    })
  }

  // ---- orders ------------------------------------------------------------------------------------------------------------------------
  const sortedOrders = () => [...orders.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : a.externalOrderId < b.externalOrderId ? -1 : a.externalOrderId > b.externalOrderId ? 1 : 0))
  const order = (o: NormalizedOrder): NormalizedOrder => structuredClone(o)

  function seedOrder(overrides: Partial<NormalizedOrder> = {}): string {
    const at = nowIso()
    const candidate = {
      externalOrderId: ids.next('O'),
      payment: 'paid',
      cancellation: 'none',
      fulfilment: 'unfulfilled',
      placedAt: at,
      paidAt: at,
      updatedAt: at,
      total: { minor: '1999', currency: 'EUR' },
      lines: [{ externalLineId: ids.next('OL'), externalListingId: null, sku: null, title: 'Mock item', quantity: 1, unitPrice: { minor: '1999', currency: 'EUR' } }],
      buyer: { ref: 'buyer_mock', countryCode: 'DE' },
      ...overrides,
    }
    const parsed = orderSchema.parse(candidate)
    orders.set(parsed.externalOrderId, parsed)
    return parsed.externalOrderId
  }

  const cursorFor = (o: NormalizedOrder) => `c1|${nowMs()}|${o.updatedAt}|${encodeURIComponent(o.externalOrderId)}`
  function parseOrderCursor(cursor: string): { issuedAt: number; updatedAt: string; id: string } | undefined {
    const m = /^c1\|(\d{1,16})\|([0-9TZ:.-]{20,30})\|([\x21-\x7e]{1,600})$/.exec(cursor)
    if (!m) return undefined
    // Stryker disable BlockStatement: an empty catch block also returns undefined; the block is there for the reader
    try {
      return { issuedAt: Number(m[1]), updatedAt: m[2] as string, id: decodeURIComponent(m[3] as string) }
    } catch {
      return undefined
    }
    // Stryker restore BlockStatement
  }
  const badCursor = () => rejected([issue('page.cursor', 'cursor_invalid', 'error', 'The page cursor is not valid.')])

  // ---- the adapter -------------------------------------------------------------------------------------------------------------------
  const adapter: MarketplaceAdapter = {
    manifest,

    async checkHealth(ctx) {
      return perform('auth.health', {}, () => {
        const missing = manifest.auth.scopes.filter((s) => !ctx.scope.grantedScopes.includes(s))
        const expired = auth.revoked || (auth.expiresAtMs !== null && nowMs() >= auth.expiresAtMs)
        const status = expired ? 'reauth_required' : missing.length > 0 ? 'degraded' : 'healthy'
        const reason = expired ? 'token_expired' : missing.length > 0 ? 'scope_missing' : null
        return ok({ status, checkedAt: nowIso(), accessExpiresAt: auth.expiresAtMs === null ? null : iso(auth.expiresAtMs), missingScopes: missing, reason })
      })
    },

    async beginAuth(_ctx, input) {
      return perform('auth.begin', {}, () => ok({ authorizationUrl: `https://mock.example.test/authorize?state=${input.state}`, state: input.state }))
    },

    async completeAuth(ctx, input) {
      return perform('auth.complete', {}, () => {
        if (!/^mock-code-[a-z0-9]+$/.test(input.code)) return rejected([issue('code', 'authorization_code_invalid', 'error', 'The authorisation code is not valid.')])
        if (usedCodes.has(input.code)) return rejected([issue('code', 'authorization_code_used', 'error', 'The authorisation code was already used.')])
        usedCodes.add(input.code)
        const externalAccountId = ctx.scope.externalAccountId || ids.next('A')
        auth = { granted: true, revoked: false, expiresAtMs: nowMs() + TOKEN_LIFETIME_SECONDS * 1000, version: 1 }
        return ok({ credentialRef: `mock-vault:${externalAccountId}:v1`, externalAccountId, region: ctx.scope.region ?? manifest.regions[0] ?? null, grantedScopes: [...manifest.auth.scopes], accessExpiresAt: iso(auth.expiresAtMs as number) })
      })
    },

    async refreshAuth(ctx) {
      return perform('auth.refresh', {}, () => {
        auth = { granted: true, revoked: false, expiresAtMs: nowMs() + TOKEN_LIFETIME_SECONDS * 1000, version: auth.version + 1 }
        return ok({ credentialRef: `mock-vault:${ctx.scope.externalAccountId}:v${auth.version}`, grantedScopes: [...manifest.auth.scopes], accessExpiresAt: iso(auth.expiresAtMs as number) })
      })
    },

    async validateListing(_ctx, draft) {
      return perform('listing.validate', {}, () => ok(buildReport(draftIssues(draft), nowIso())))
    },

    async searchCategories(_ctx, input) {
      return perform('taxonomy.search_categories', { cursor: input.page?.cursor ?? null }, (mods) => {
        const cursor = input.page?.cursor
        let after = ''
        if (cursor !== undefined && cursor !== null) {
          const m = /^t1\|([\x21-\x7e]{1,200})$/.exec(cursor)
          if (!m) return badCursor()
          after = m[1] as string
        }
        const q = input.query.toLowerCase()
        // Stryker disable next-line EqualityOperator: category ids are unique, so the comparator never sees a tie
        const matches = MOCK_CATEGORIES.filter((c) => (input.parentId === undefined || input.parentId === null || c.parentId === input.parentId) && categoryPath(c.id).join(' ').toLowerCase().includes(q)).sort((a, b) => (a.id < b.id ? -1 : 1)).filter((c) => c.id > after)
        const limit = Math.min(input.page?.limit ?? CATEGORY_PAGE_DEFAULT, CATEGORY_PAGE_MAX, mods.maxItems ?? Infinity)
        const items: CategorySummary[] = matches.slice(0, limit).map((c) => ({ id: c.id, name: c.name, path: categoryPath(c.id), leaf: isLeaf(c.id) }))
        return ok({ items, nextCursor: matches.length > limit ? `t1|${items[items.length - 1]?.id as string}` : null })
      })
    },

    async getCategory(_ctx, input) {
      return perform('taxonomy.get_category', {}, () => {
        const c = MOCK_CATEGORIES.find((x) => x.id === input.categoryId)
        if (!c) return err('not_found', { message: 'The category does not exist.' })
        const category: Category = { id: c.id, name: c.name, path: categoryPath(c.id), leaf: isLeaf(c.id), parentId: c.parentId, childIds: MOCK_CATEGORIES.filter((x) => x.parentId === c.id).map((x) => x.id) }
        return ok(category)
      })
    },

    async getCategoryAttributes(_ctx, input) {
      return perform('taxonomy.get_attributes', {}, () => {
        const c = MOCK_CATEGORIES.find((x) => x.id === input.categoryId)
        return c ? ok(structuredClone([...c.attributes])) : err('not_found', { message: 'The category does not exist.' })
      })
    },

    async getConditions() {
      return perform('taxonomy.get_conditions', {}, () => ok(structuredClone([...MOCK_CONDITIONS])))
    },

    async getPolicies(_ctx, input) {
      return perform('taxonomy.get_policies', {}, () => {
        const policies = MOCK_POLICIES[input.kind]
        return policies ? ok(structuredClone([...policies])) : rejected([issue('kind', 'policy_kind_unsupported', 'error', 'This marketplace has no policies of that kind.')])
      })
    },

    async createListing(_ctx, input: CreateListingInput) {
      return perform('listing.create', { idempotencyKey: input.idempotencyKey }, () => {
        const fingerprint = canonicalJson({ op: 'listing.create', draft: input.draft, publish: input.publish })
        const replayed = replay(input.idempotencyKey, fingerprint)
        if (replayed) return replayed
        const problems = draftIssues(input.draft).filter((i) => i.severity === 'error')
        if (problems.length > 0) return rejected(problems)
        const clash = [...listings.values()].find((l) => l.draft.sku === input.draft.sku && (l.state === 'active' || l.state === 'draft'))
        if (clash) return err('duplicate', { existingRemoteId: clash.listingId, message: 'A listing with this SKU already exists.' })
        const at = nowIso()
        const record: ListingRecord = { listingId: ids.next('L'), offerId: ids.next('OF'), draft: structuredClone(input.draft), state: input.publish ? 'active' : 'draft', revision: 1, publishedAt: input.publish ? at : null, endedAt: null }
        listings.set(record.listingId, record)
        return remember(input.idempotencyKey, fingerprint, record)
      })
    },

    async updateListing(_ctx, input: UpdateListingInput) {
      return perform('listing.update', { idempotencyKey: input.idempotencyKey }, () => changeDraft('listing.update', input, input.patch as Partial<ListingDraft>))
    },

    async setPrice(_ctx, input: SetPriceInput) {
      return perform('listing.set_price', { idempotencyKey: input.idempotencyKey }, () => changeDraft('listing.set_price', input, { price: input.price }))
    },

    async setQuantity(_ctx, input: SetQuantityInput) {
      return perform('listing.set_quantity', { idempotencyKey: input.idempotencyKey }, () => changeDraft('listing.set_quantity', input, { quantity: input.quantity }))
    },

    async endListing(_ctx, input: EndListingInput) {
      return perform('listing.end', { idempotencyKey: input.idempotencyKey }, () =>
        writeExisting('listing.end', input, input.reason, (r) => {
          if (r.state !== 'active' && r.state !== 'draft') return conflictAt(r, 'The listing has already ended.')
          r.state = 'inactive'
          r.endedAt = nowIso()
          return undefined
        }))
    },

    async relistListing(_ctx, input: RelistListingInput) {
      return perform('listing.relist', { idempotencyKey: input.idempotencyKey }, () =>
        writeExisting('listing.relist', input, null, (r) => {
          if (r.state !== 'inactive') return conflictAt(r, 'Only an ended listing can be relisted.')
          r.state = 'active'
          r.publishedAt = nowIso()
          r.endedAt = null
          return undefined
        }))
    },

    async getListing(_ctx, input) {
      return perform('listing.get', {}, () => {
        const r = find(input.ref)
        return r ? ok(snapshot(r)) : err('not_found', { message: 'The listing does not exist.' })
      })
    },

    async listListings(_ctx, input) {
      return perform('listing.list', { cursor: input.page?.cursor ?? null }, (mods) => {
        const cursor = input.page?.cursor
        let after: string | undefined
        if (cursor !== undefined && cursor !== null) {
          const m = /^l1\|(\d{1,16})\|([\x21-\x7e]{1,200})$/.exec(cursor)
          if (!m) return badCursor()
          // Stryker disable next-line ConditionalExpression: with the TTL undefined the age comparison is NaN, which is never true
          if (options.cursorTtlSeconds !== undefined && nowMs() - Number(m[1]) > options.cursorTtlSeconds * 1000) return err('conflict', { providerCode: 'cursor_expired', message: 'The page cursor has expired; start again from the beginning.' })
          after = m[2] as string
        }
        const sorted = [...listings.values()].sort((a, b) => (a.listingId < b.listingId ? -1 : a.listingId > b.listingId ? 1 : 0))
        const rest = sorted.filter((r) => after === undefined || r.listingId > after)
        const limit = Math.min(input.page?.limit ?? LISTINGS_PAGE_DEFAULT, LISTINGS_PAGE_MAX, mods.maxItems ?? Infinity)
        const page = rest.slice(0, limit)
        const nextCursor = rest.length > limit ? `l1|${nowMs()}|${page[page.length - 1]?.listingId as string}` : null
        return ok({ items: page.map(snapshot), nextCursor })
      })
    },

    async listOrders(_ctx, input) {
      return perform('orders.list', { cursor: input.page?.cursor ?? null }, (mods) => {
        const cursor = input.page?.cursor
        let position: { updatedAt: string; id: string } | undefined
        if (cursor !== undefined && cursor !== null) {
          const parsed = parseOrderCursor(cursor)
          if (!parsed) return badCursor()
          // Stryker disable next-line ConditionalExpression: with the TTL undefined the age comparison is NaN, which is never true
          if (options.cursorTtlSeconds !== undefined && nowMs() - parsed.issuedAt > options.cursorTtlSeconds * 1000) return err('conflict', { providerCode: 'cursor_expired', message: 'The page cursor has expired; start again from the beginning.' })
          position = parsed
        }
        const since = input.updatedSince === undefined ? undefined : new Date(input.updatedSince).toISOString()
        const rest = sortedOrders().filter((o) => (since === undefined || o.updatedAt >= since) && (position === undefined || o.updatedAt > position.updatedAt || (o.updatedAt === position.updatedAt && o.externalOrderId > position.id)))
        const limit = Math.min(input.page?.limit ?? ORDERS_PAGE_DEFAULT, manifest.orders.maxPageSize, mods.maxItems ?? Infinity)
        const page = rest.slice(0, limit)
        const nextCursor = rest.length > limit ? cursorFor(page[page.length - 1] as NormalizedOrder) : null
        const items = page.map(order)
        if (mods.duplicate) {
          const again = position === undefined ? page[0] : orders.get(position.id)
          // Stryker disable next-line ConditionalExpression: an order cannot be deleted, so the cursor's order always exists
          if (again) position === undefined ? items.push(order(again)) : items.unshift(order(again))
        }
        return ok({ items, nextCursor })
      })
    },

    async getOrder(_ctx, input) {
      return perform('orders.get', {}, () => {
        const o = orders.get(input.externalOrderId)
        return o ? ok(order(o)) : err('not_found', { message: 'The order does not exist.' })
      })
    },

    async reconcileListings(_ctx, input) {
      return perform('reconcile.listings', {}, () =>
        ok({
          observedAt: nowIso(),
          items: input.refs.map((ref) => {
            const code = itemFailures.get(`listing:${ref.listingId}`)
            if (code) return { outcome: 'error' as const, ref, error: adapterError(code) as never }
            const r = find(ref)
            return r ? { outcome: 'found' as const, ref, listing: snapshot(r) } : { outcome: 'missing' as const, ref }
          }),
        }))
    },

    async reconcileOrders(_ctx, input) {
      return perform('reconcile.orders', {}, () =>
        ok({
          observedAt: nowIso(),
          items: input.externalOrderIds.map((externalOrderId) => {
            const code = itemFailures.get(`order:${externalOrderId}`)
            if (code) return { outcome: 'error' as const, externalOrderId, error: adapterError(code) as never }
            const o = orders.get(externalOrderId)
            return o ? { outcome: 'found' as const, externalOrderId, order: order(o) } : { outcome: 'missing' as const, externalOrderId }
          }),
        }))
    },
  }

  // ---- inspection --------------------------------------------------------------------------------------------------------------------
  const remote: MockRemote = {
    listings: () => [...listings.values()].map(snapshot),
    listingDraft: (id) => {
      const r = listings.get(id)
      return r ? structuredClone(r.draft) : undefined
    },
    orders: () => sortedOrders().map(order),
    seedOrder,
    seedOrders(count, o = {}) {
      if (!Number.isInteger(count) || count < 0 || count > 1000) throw new RangeError('seed between 0 and 1000 orders')
      const base = nowMs()
      const step = (o.stepSeconds ?? 60) * 1000
      return Array.from({ length: count }, (_, i) => {
        const at = iso(base + i * step)
        return seedOrder({ placedAt: at, paidAt: at, updatedAt: at })
      })
    },
    touchOrder(id) {
      const o = orders.get(id)
      if (!o) throw new RangeError('no such order')
      const next = Math.max(nowMs(), new Date(o.updatedAt).getTime() + 1)
      orders.set(id, { ...o, updatedAt: iso(next) })
    },
    deleteListing: (id) => void listings.delete(id),
    driftListing(id, change) {
      const r = listings.get(id)
      if (!r) throw new RangeError('no such listing')
      if (change.price) r.draft = { ...r.draft, price: change.price }
      if (change.quantity !== undefined) r.draft = { ...r.draft, quantity: change.quantity }
      if (change.state) r.state = change.state
      if (change.title !== undefined) r.draft = { ...r.draft, title: change.title }
      r.revision += 1
    },
    seedListing(overrides = {}, state = 'active') {
      draftCount += 1
      const n = String(draftCount)
      const draft: ListingDraft = {
        productId: `00000000-0000-4000-8000-${n.padStart(12, '0')}`, sku: `X-${n}`, mode: 'fixed_price', title: `Orphan lamp ${n}`, description: 'Made at the provider.',
        price: { minor: '1999', currency: 'EUR' }, quantity: 1, categoryId: 'cat-lamps', condition: 'used', attributes: { colour: 'red' }, policies: { shipping: 'ship-standard' },
        images: [], video: [], providerFields: {}, ...overrides,
      }
      const at = nowIso()
      const record: ListingRecord = { listingId: ids.next('L'), offerId: ids.next('OF'), draft, state, revision: 1, publishedAt: state === 'active' ? at : null, endedAt: state === 'inactive' ? at : null }
      listings.set(record.listingId, record)
      return record.listingId
    },
    failReconcileItem: (kind, id, code = 'unavailable') => void itemFailures.set(`${kind}:${id}`, code),
    idempotencyKeys: () => [...idempotency.keys()],
    auth: () => ({ granted: auth.granted, revoked: auth.revoked, expiresAt: auth.expiresAtMs === null ? null : iso(auth.expiresAtMs), credentialVersion: auth.version }),
    revokeAuth: () => void (auth.revoked = true),
  }

  const asManual = (c: Clock | ManualClock): c is ManualClock => 'reset' in c

  return {
    adapter,
    manifest,
    clock,
    scenarios,
    remote,
    context: (overrides = {}) => ({
      accountId: MOCK_ACCOUNT_ID,
      scope: { providerKey: MOCK_PROVIDER_KEY, externalAccountId: 'mock-account-1', region: 'EU', environment: 'mock', credentialRef: 'mock-vault:mock-account-1:v1', grantedScopes: [...manifest.auth.scopes], ...overrides },
    }),
    draft(overrides = {}) {
      draftCount += 1
      const n = String(draftCount)
      return {
        productId: `00000000-0000-4000-8000-${n.padStart(12, '0')}`,
        sku: `P-${n}`,
        mode: 'fixed_price',
        title: `Mock lamp ${n}`,
        description: 'A deterministic test listing.',
        price: { minor: '1999', currency: 'EUR' },
        quantity: 1,
        categoryId: 'cat-lamps',
        condition: 'used',
        attributes: { colour: 'red' },
        policies: { shipping: 'ship-standard' },
        images: [],
        video: [],
        providerFields: {},
        ...overrides,
      }
    },
    reset() {
      listings = new Map()
      orders = new Map()
      idempotency = new Map()
      itemFailures = new Map()
      usedCodes = new Set()
      limitedUntil = null
      auth = { granted: false, revoked: false, expiresAtMs: null, version: 0 }
      draftCount = 0
      scenarios.reset()
      ids.reset()
      if (asManual(clock)) clock.reset()
    },
  }
}
