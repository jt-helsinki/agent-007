// The behavioural tests of the contract suite (task M02). Each test builds its own fixture, drives the adapter ONLY through
// `callOperation`, and ends with `probe.verify()`. Tests are registered only when the harness manifest declares the operations they
// need and the harness lists the features they need.
import { canonicalJson } from '@marketplace/domain'
import {
  actionForError, checkAdapterContract, type AdapterOperation, type ErrorAction, type ListingDraft, type NormalizedOrder, type RemoteListing, type RemoteRef, type Result,
} from '../index.ts'
import { ContractFailure, createProbe, must, need, needError, type Probe } from './probe.ts'
import type { ContractFeature, ContractFixture, ContractHarness, ContractTest, ErrorExpectation, WriteOperationName } from './types.ts'

const CANARY = 'Bearer abcdef0123456789abcdef0123456789 buyer@example.com 5551234567890123'
const CANARY_PIECES = ['abcdef0123456789', 'buyer@example.com', '5551234567890123']
const STALE = 'stale-revision-0'
const MAX_PAGES = 200

type Context = { readonly harness: ContractHarness; readonly has: (op: AdapterOperation) => boolean; readonly feature: (f: ContractFeature) => boolean }

type Spec = {
  readonly name: string
  readonly ops?: readonly AdapterOperation[]
  readonly features?: readonly ContractFeature[]
  /** Registered only when this holds (for tests that need a condition on the manifest). */
  readonly when?: (c: Context) => boolean
  readonly body: (probe: Probe, c: Context) => Promise<void>
}

function expectError(error: ReturnType<typeof needError>, expected: ErrorExpectation, action: ErrorAction, what: string): void {
  must(error.code === expected.code, `${what}: expected ${expected.code}, got ${error.code}`)
  must(error.retryable === expected.retryable, `${what}: retryable must be ${expected.retryable}`)
  must(error.outcomeUnknown === expected.outcomeUnknown, `${what}: outcomeUnknown must be ${expected.outcomeUnknown}`)
  must(actionForError(error) === action, `${what}: the recommended action must be ${action}`)
}

const refOf = (l: RemoteListing): RemoteRef => l.ref

async function createListing(p: Probe, draft: ListingDraft = p.fixture.validDraft()) {
  const key = p.key()
  const result = await p.call('listing.create', { idempotencyKey: key, draft, publish: true })
  const value = need(result, 'listing.create')
  must(value.replayed === false, 'a first create must not be reported as replayed')
  return { key, draft, listing: value.listing }
}

const fixedWrite = (p: Probe, operation: WriteOperationName, listing: RemoteListing, key: string = p.key()) => {
  const base = { idempotencyKey: key, ref: refOf(listing), expectedRemoteRevision: listing.remoteRevision }
  switch (operation) {
    case 'listing.update': return { operation, key, input: { ...base, patch: { title: 'Changed title' } }, call: () => p.call('listing.update', { ...base, patch: { title: 'Changed title' } }) }
    case 'listing.set_price': return { operation, key, input: base, call: () => p.call('listing.set_price', { ...base, price: { minor: '2499', currency: listing.price?.currency ?? 'EUR' } }) }
    case 'listing.set_quantity': return { operation, key, input: base, call: () => p.call('listing.set_quantity', { ...base, quantity: 3 }) }
    case 'listing.end': return { operation, key, input: base, call: () => p.call('listing.end', { ...base, reason: 'owner_request' as const }) }
    case 'listing.relist': return { operation, key, input: base, call: () => p.call('listing.relist', base) }
    case 'listing.create': throw new Error('create has no existing listing')
  }
}

async function pages<T>(fetchPage: (cursor: string | null) => Promise<{ items: readonly T[]; nextCursor: string | null }>, limitPages = MAX_PAGES): Promise<{ items: T[]; sizes: number[] }> {
  const items: T[] = []
  const sizes: number[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  for (let n = 0; n < limitPages; n += 1) {
    const page = await fetchPage(cursor)
    items.push(...page.items)
    sizes.push(page.items.length)
    if (page.nextCursor === null) return { items, sizes }
    must(page.items.length > 0, 'an empty page must not carry a next cursor')
    must(!seen.has(page.nextCursor), 'a cursor repeated: pagination does not advance')
    seen.add(page.nextCursor)
    cursor = page.nextCursor
  }
  throw new Error(`pagination did not finish within ${limitPages} pages`)
}

const orderPages = (p: Probe, limit: number, updatedSince?: string) =>
  pages(async (cursor) => need(await p.call('orders.list', { page: { cursor, limit }, ...(updatedSince === undefined ? {} : { updatedSince }) }), 'orders.list'))

async function seeded(p: Probe, count: number, stepSeconds?: number): Promise<string[]> {
  const seed = p.fixture.seedOrders
  must(seed !== undefined, 'the fixture must seed orders')
  return [...(await seed(count, stepSeconds === undefined ? undefined : { stepSeconds }))]
}

const faultsOf = (f: ContractFixture) => {
  must(f.faults !== undefined, 'the fixture has no fault controls')
  return f.faults
}

/** A gated read that is cheap and declared: used to prove auth and rate limit behaviour on reads. */
function readOperation(c: Context): AdapterOperation | undefined {
  return (['orders.list', 'taxonomy.get_conditions', 'listing.validate'] as const).find((o) => c.has(o))
}
const readCall = (p: Probe, op: AdapterOperation): Promise<Result<unknown>> => {
  if (op === 'orders.list') return p.call('orders.list', {})
  if (op === 'taxonomy.get_conditions') return p.call('taxonomy.get_conditions', {})
  return p.call('listing.validate', p.fixture.validDraft())
}

const SPECS: readonly Spec[] = [
  // ---- manifest and gate ------------------------------------------------------------------------------------------------------------
  {
    name: 'the manifest is valid, matches the account scope and declares health',
    body: async (p, c) => {
      const m = p.fixture.adapter.manifest
      must(m.key === c.harness.manifest.key, 'the fixture adapter and the harness must describe the same provider')
      must(m.key === p.fixture.ctx.scope.providerKey, 'the account scope must use the adapter key')
      must(m.environments.includes(p.fixture.ctx.scope.environment), 'the account environment must be one the manifest supports')
      must(m.operations.includes('auth.health'), 'auth.health is mandatory')
    },
  },
  {
    name: 'declared and implemented operations agree, every undeclared one is refused, error shapes hold',
    body: async (p) => {
      const problems = await checkAdapterContract(p.fixture.adapter)
      must(problems.length === 0, problems.join('; '))
    },
  },
  {
    name: 'an undeclared operation is refused with unsupported_capability and the adapter is not called',
    when: (c) => c.harness.manifest.operations.length < 21,
    body: async (p, c) => {
      const undeclared = (['orders.list', 'listing.get', 'listing.end', 'taxonomy.get_conditions', 'reconcile.orders'] as const).filter((o) => !c.has(o))
      for (const op of undeclared) {
        const error = needError(await p.call(op, {} as never), op)
        expectError(error, { code: 'unsupported_capability', retryable: false, outcomeUnknown: false }, 'give_up', op)
      }
    },
  },
  {
    name: 'writes never throw: malformed input is a validation_rejected result with issues',
    ops: ['listing.create'],
    body: async (p) => {
      const error = needError(await p.call('listing.create', {} as never), 'malformed create')
      expectError(error, { code: 'validation_rejected', retryable: false, outcomeUnknown: false }, 'fix_data', 'malformed create')
      must((error.issues ?? []).length > 0, 'validation_rejected carries field issues')
    },
  },
  // ---- auth --------------------------------------------------------------------------------------------------------------------------
  {
    name: 'health answers with a valid status and no secret',
    body: async (p) => {
      const health = need(await p.call('auth.health', {}), 'auth.health')
      must(['healthy', 'degraded', 'failing', 'reauth_required'].includes(health.status), 'a health check answers with a status')
    },
  },
  {
    name: 'the authorisation flow returns references and scopes, never the code',
    ops: ['auth.begin', 'auth.complete'],
    features: ['auth_flow'],
    body: async (p) => {
      const state = 'contract-state-0123456789'
      const start = need(await p.call('auth.begin', { redirectUri: 'https://app.example.test/callback', state }), 'auth.begin')
      must(start.state === state, 'begin must echo the state it was given')
      const code = p.fixture.authCode as string
      const grant = need(await p.call('auth.complete', { code, state, redirectUri: 'https://app.example.test/callback' }), 'auth.complete')
      must(!JSON.stringify(grant).includes(code), 'the authorisation code must not be echoed')
    },
  },
  {
    name: 'an expired token is auth_expired (refresh_auth), and works again after auth.refresh',
    ops: ['auth.refresh'],
    features: ['auth_expired'],
    when: (c) => readOperation(c) !== undefined,
    body: async (p, c) => {
      const op = readOperation(c) as AdapterOperation
      faultsOf(p.fixture).authExpired?.()
      expectError(needError(await readCall(p, op), op), { code: 'auth_expired', retryable: false, outcomeUnknown: false }, 'refresh_auth', op)
      need(await p.call('auth.refresh', {}), 'auth.refresh')
      need(await readCall(p, op), `${op} after refresh`)
    },
  },
  // ---- taxonomy ----------------------------------------------------------------------------------------------------------------------
  {
    name: 'category search pages cover every match once, without gaps or duplicates',
    ops: ['taxonomy.search_categories'],
    body: async (p) => {
      const query = p.fixture.searchQuery ?? 'a'
      const all = await pages(async (cursor) => need(await p.call('taxonomy.search_categories', { query, page: { cursor, limit: 100 } }), 'search'))
      const small = await pages(async (cursor) => need(await p.call('taxonomy.search_categories', { query, page: { cursor, limit: 1 } }), 'search'))
      must(all.items.length >= 2, 'the search query must match at least two categories')
      must(new Set(small.items.map((i) => i.id)).size === small.items.length, 'a category appeared on two pages')
      must(canonicalJson(small.items.map((i) => i.id).sort()) === canonicalJson(all.items.map((i) => i.id).sort()), 'small pages must cover the same categories as one large page')
      must(small.sizes.every((s) => s <= 1), 'a page must not exceed the requested limit')
    },
  },
  {
    name: 'category, attributes, conditions and policies are consistent',
    ops: ['taxonomy.get_category'],
    body: async (p, c) => {
      const found = need(await p.call('taxonomy.search_categories', { query: p.fixture.searchQuery ?? 'a' }), 'search')
      const first = found.items[0]
      must(first !== undefined, 'the search must find a category')
      const category = need(await p.call('taxonomy.get_category', { categoryId: first.id }), 'get_category')
      must(category.id === first.id, 'get_category returns the category asked for')
      expectError(needError(await p.call('taxonomy.get_category', { categoryId: 'no-such-category-zz' }), 'unknown category'), { code: 'not_found', retryable: false, outcomeUnknown: false }, 'reread', 'unknown category')
      if (c.has('taxonomy.get_attributes')) {
        const attributes = need(await p.call('taxonomy.get_attributes', { categoryId: first.id }), 'get_attributes')
        must(new Set(attributes.map((a) => a.key)).size === attributes.length, 'attribute keys must be unique')
      }
      if (c.has('taxonomy.get_conditions')) {
        const conditions = need(await p.call('taxonomy.get_conditions', {}), 'get_conditions')
        must(new Set(conditions.map((x) => x.code)).size === conditions.length, 'condition codes must be unique')
      }
      if (c.has('taxonomy.get_policies')) for (const kind of c.harness.manifest.taxonomy.policyKinds) for (const policy of need(await p.call('taxonomy.get_policies', { kind }), 'get_policies')) must(policy.kind === kind, 'a policy has the kind that was asked for')
    },
  },
  // ---- validation --------------------------------------------------------------------------------------------------------------------
  {
    name: 'validation reports field issues for a bad draft and none for a good one',
    ops: ['listing.validate'],
    body: async (p) => {
      const good = need(await p.call('listing.validate', p.fixture.validDraft()), 'validate good')
      must(good.valid && !good.issues.some((i) => i.severity === 'error'), 'a valid draft has no error issue')
      const bad = need(await p.call('listing.validate', { ...p.fixture.validDraft(), title: '' }), 'validate bad')
      must(!bad.valid && bad.issues.some((i) => i.severity === 'error' && i.path.length > 0 && i.code.length > 0), 'a draft without a title has a field-level error issue')
      const malformed = need(await p.call('listing.validate', {} as never), 'validate malformed')
      must(!malformed.valid && malformed.issues.length > 0, 'a malformed draft is a report with issues, not an error')
    },
  },
  // ---- listing writes ----------------------------------------------------------------------------------------------------------------
  {
    name: 'create succeeds, is readable and carries a revision',
    ops: ['listing.create', 'listing.get'],
    body: async (p) => {
      const { listing, draft } = await createListing(p)
      must(listing.state === 'active', 'a published listing is active')
      must(listing.remoteRevision.length > 0, 'a listing has a revision')
      const read = need(await p.call('listing.get', { ref: refOf(listing) }), 'listing.get')
      must(read.remoteRevision === listing.remoteRevision && read.ref.listingId === listing.ref.listingId, 'the listing reads back as written')
      must(read.title === draft.title, 'the title reads back')
    },
  },
  {
    name: 'create with rejected fields is validation_rejected with issues (fix_data), no listing',
    ops: ['listing.create'],
    body: async (p) => {
      const error = needError(await p.call('listing.create', { idempotencyKey: p.key(), draft: { ...p.fixture.validDraft(), title: '' }, publish: true }), 'create without title')
      expectError(error, { code: 'validation_rejected', retryable: false, outcomeUnknown: false }, 'fix_data', 'create without title')
      must((error.issues ?? []).some((i) => i.severity === 'error'), 'rejected fields carry an error issue')
    },
  },
  {
    name: 'provider-side field rejection is validation_rejected with issues',
    ops: ['listing.create'],
    features: ['reject_fields'],
    body: async (p) => {
      faultsOf(p.fixture).rejectFields?.('listing.create')
      expectError(needError(await p.call('listing.create', { idempotencyKey: p.key(), draft: p.fixture.validDraft(), publish: true }), 'rejected'), { code: 'validation_rejected', retryable: false, outcomeUnknown: false }, 'fix_data', 'rejected')
    },
  },
  {
    name: 'a replayed idempotency key returns the first outcome; the same key with other input is refused',
    ops: ['listing.create'],
    body: async (p) => {
      const { key, draft, listing } = await createListing(p)
      const replay = need(await p.call('listing.create', { idempotencyKey: key, draft, publish: true }), 'replayed create')
      must(replay.replayed === true, 'a replayed key must say replayed=true')
      must(replay.listing.ref.listingId === listing.ref.listingId && replay.listing.remoteRevision === listing.remoteRevision, 'a replay returns the same listing and revision')
      const other = needError(await p.call('listing.create', { idempotencyKey: key, draft: { ...draft, title: 'Another title' }, publish: true }), 'key reused')
      must(other.code === 'conflict' || other.code === 'duplicate', 'a key reused with different input is conflict or duplicate')
      must(!other.retryable && !other.outcomeUnknown, 'a reused key is not retryable and not unknown')
    },
  },
  {
    name: 'a replayed key on an existing listing returns the recorded outcome even after the revision moved',
    ops: ['listing.create', 'listing.set_price'],
    body: async (p) => {
      const { listing } = await createListing(p)
      const write = fixedWrite(p, 'listing.set_price', listing)
      const first = need(await write.call(), 'set_price')
      const again = need(await write.call(), 'set_price replay')
      must(again.replayed === true && again.listing.remoteRevision === first.listing.remoteRevision, 'the replay returns the recorded revision')
    },
  },
  ...(['listing.update', 'listing.set_price', 'listing.set_quantity', 'listing.end'] as const).map((operation): Spec => ({
    name: `${operation} with a stale revision is stale_revision with the current revision (reread)`,
    ops: ['listing.create', operation],
    body: async (p) => {
      const { listing } = await createListing(p)
      const stale = fixedWrite(p, operation, { ...listing, remoteRevision: STALE })
      const error = needError(await stale.call(), `${operation} stale`)
      expectError(error, { code: 'stale_revision', retryable: false, outcomeUnknown: false }, 'reread', operation)
      must(error.currentRemoteRevision === listing.remoteRevision, 'stale_revision reports the current revision')
      const fresh = need(await fixedWrite(p, operation, listing).call(), `${operation} with the current revision`)
      must(fresh.listing.remoteRevision !== listing.remoteRevision, 'a write moves the revision')
    },
  })),
  {
    name: 'relist with a stale revision is stale_revision',
    ops: ['listing.create', 'listing.end', 'listing.relist'],
    body: async (p) => {
      const { listing } = await createListing(p)
      const ended = need(await fixedWrite(p, 'listing.end', listing).call(), 'end').listing
      expectError(needError(await fixedWrite(p, 'listing.relist', { ...ended, remoteRevision: STALE }).call(), 'relist stale'), { code: 'stale_revision', retryable: false, outcomeUnknown: false }, 'reread', 'relist')
    },
  },
  {
    name: 'writes are applied: update, price, quantity, end and relist read back',
    ops: ['listing.create', 'listing.get'],
    body: async (p, c) => {
      let current = (await createListing(p)).listing
      const read = async () => need(await p.call('listing.get', { ref: refOf(current) }), 'listing.get')
      for (const operation of ['listing.update', 'listing.set_price', 'listing.set_quantity', 'listing.end', 'listing.relist'] as const) {
        if (!c.has(operation)) continue
        current = need(await fixedWrite(p, operation, current).call(), operation).listing
        const seen = await read()
        must(seen.remoteRevision === current.remoteRevision, `${operation}: the read must match the write result`)
        if (operation === 'listing.update') must(seen.title === 'Changed title', 'update changes the title')
        if (operation === 'listing.set_price') must(seen.price?.minor === '2499', 'set_price changes the price')
        if (operation === 'listing.set_quantity') must(seen.quantity === 3, 'set_quantity changes the quantity')
        if (operation === 'listing.end') must(seen.state !== 'active', 'an ended listing is not active')
        if (operation === 'listing.relist') must(seen.state === 'active', 'a relisted listing is active')
      }
    },
  },
  {
    name: 'an unknown listing is not_found (reread)',
    ops: ['listing.get'],
    body: async (p) => {
      expectError(needError(await p.call('listing.get', { ref: { listingId: 'no-such-listing-zz', offerId: null } }), 'unknown listing'), { code: 'not_found', retryable: false, outcomeUnknown: false }, 'reread', 'unknown listing')
    },
  },
  // ---- faults on writes --------------------------------------------------------------------------------------------------------------
  {
    name: 'a rate limited call is retryable with retryAfterSeconds and works after the wait; a limited write applied nothing',
    ops: ['listing.create'],
    features: ['rate_limited'],
    body: async (p) => {
      const faults = faultsOf(p.fixture)
      faults.rateLimited?.('listing.create', 7)
      const key = p.key()
      const draft = p.fixture.validDraft()
      const error = needError(await p.call('listing.create', { idempotencyKey: key, draft, publish: true }), 'limited create')
      expectError(error, { code: 'rate_limited', retryable: true, outcomeUnknown: false }, 'retry_later', 'limited create')
      must(error.retryAfterSeconds !== undefined && error.retryAfterSeconds > 0, 'rate_limited needs retryAfterSeconds')
      await faults.waitOut?.(7)
      const retry = need(await p.call('listing.create', { idempotencyKey: key, draft, publish: true }), 'create after the wait')
      must(retry.replayed === false, 'a rate limited write was not applied, so the retry is a first run')
    },
  },
  {
    name: 'a rate limited read is retry_later too',
    features: ['rate_limited'],
    when: (c) => readOperation(c) !== undefined,
    body: async (p, c) => {
      const op = readOperation(c) as AdapterOperation
      const faults = faultsOf(p.fixture)
      faults.rateLimited?.(op, 5)
      expectError(needError(await readCall(p, op), op), { code: 'rate_limited', retryable: true, outcomeUnknown: false }, 'retry_later', op)
      await faults.waitOut?.(5)
      need(await readCall(p, op), `${op} after the wait`)
    },
  },
  {
    name: 'unavailable is retryable and known: the write was not applied',
    ops: ['listing.create'],
    features: ['unavailable'],
    body: async (p) => {
      faultsOf(p.fixture).unavailable?.('listing.create')
      const key = p.key()
      const draft = p.fixture.validDraft()
      expectError(needError(await p.call('listing.create', { idempotencyKey: key, draft, publish: true }), 'unavailable'), { code: 'unavailable', retryable: true, outcomeUnknown: false }, 'retry_later', 'unavailable')
      const retry = need(await p.call('listing.create', { idempotencyKey: key, draft, publish: true }), 'create after unavailable')
      must(retry.replayed === false, 'a refused write was not applied')
    },
  },
  {
    name: 'an unexpected failure of a write has an unknown outcome (reconcile)',
    ops: ['listing.create'],
    features: ['internal_error'],
    body: async (p) => {
      faultsOf(p.fixture).internalError?.('listing.create')
      expectError(needError(await p.call('listing.create', { idempotencyKey: p.key(), draft: p.fixture.validDraft(), publish: true }), 'internal'), { code: 'internal', retryable: false, outcomeUnknown: true }, 'reconcile', 'internal write failure')
    },
  },
  {
    name: 'error text carries no token, email or number even when the provider text had them',
    features: ['unavailable'],
    ops: ['listing.create'],
    body: async (p) => {
      faultsOf(p.fixture).unavailable?.('listing.create', CANARY)
      const error = needError(await p.call('listing.create', { idempotencyKey: p.key(), draft: p.fixture.validDraft(), publish: true }), 'canary')
      const text = JSON.stringify(error)
      for (const piece of CANARY_PIECES) must(!text.includes(piece), 'the provider text must be redacted in the error')
    },
  },
  {
    name: 'error text carries no token, email or number on a rate limit either',
    features: ['rate_limited'],
    ops: ['listing.create'],
    body: async (p) => {
      faultsOf(p.fixture).rateLimited?.('listing.create', 3, CANARY)
      const error = needError(await p.call('listing.create', { idempotencyKey: p.key(), draft: p.fixture.validDraft(), publish: true }), 'canary')
      const text = JSON.stringify(error)
      for (const piece of CANARY_PIECES) must(!text.includes(piece), 'the provider text must be redacted in the error')
    },
  },
  ...(['listing.create', 'listing.update', 'listing.set_price', 'listing.set_quantity', 'listing.end'] as const).map((operation): Spec => ({
    name: `${operation}: timeout after write is outcome unknown, reconcile finds the applied write, the same key replays it`,
    ops: operation === 'listing.create' ? [operation] : ['listing.create', operation],
    features: ['timeout_after_write'],
    body: async (p, c) => {
      const faults = faultsOf(p.fixture)
      let key: string
      let ref: RemoteRef | undefined
      let before: RemoteListing | undefined
      let attempt: () => ReturnType<Probe['call']>
      if (operation === 'listing.create') {
        key = p.key()
        const draft = p.fixture.validDraft()
        attempt = () => p.call('listing.create', { idempotencyKey: key, draft, publish: true })
      } else {
        before = (await createListing(p)).listing
        ref = refOf(before)
        const write = fixedWrite(p, operation, before)
        key = write.key
        attempt = write.call as never
      }
      faults.timeoutAfterWrite?.(operation)
      expectError(needError(await attempt(), `${operation} timeout`), { code: 'timeout_after_write', retryable: false, outcomeUnknown: true }, 'reconcile', `${operation} timeout`)
      if (before !== undefined && ref !== undefined && c.has('reconcile.listings')) {
        const item = need(await p.call('reconcile.listings', { refs: [ref] }), 'reconcile').items[0]
        must(item !== undefined && item.outcome === 'found', 'reconcile must find the listing')
        must(item.listing.remoteRevision !== before.remoteRevision, 'reconcile must show that the write was applied (the revision moved)')
      }
      const replay = need(await attempt(), `${operation} retried with the same key`) as { replayed: boolean; listing: RemoteListing }
      must(replay.replayed === true, 'the applied write is replayed, not done twice')
      if (c.has('reconcile.listings')) {
        const item = need(await p.call('reconcile.listings', { refs: [replay.listing.ref] }), 'reconcile').items[0]
        must(item !== undefined && item.outcome === 'found', 'reconcile finds the listing after a replay')
      }
    },
  })),
  // ---- reconcile ---------------------------------------------------------------------------------------------------------------------
  {
    name: 'reconcile listings answers found and missing per item, in order',
    ops: ['listing.create', 'reconcile.listings'],
    body: async (p) => {
      const { listing } = await createListing(p)
      const missing: RemoteRef = { listingId: 'no-such-listing-zz', offerId: null }
      const { items } = need(await p.call('reconcile.listings', { refs: [refOf(listing), missing, refOf(listing)] }), 'reconcile')
      must(items.length === 3, 'one answer per reference')
      must(items[0]?.outcome === 'found' && items[1]?.outcome === 'missing' && items[2]?.outcome === 'found', 'found, missing, found in request order')
    },
  },
  {
    name: 'reconcile listings reports an error for one item and answers the rest',
    ops: ['listing.create', 'reconcile.listings'],
    features: ['reconcile_item_error'],
    body: async (p) => {
      const a = (await createListing(p)).listing
      const b = (await createListing(p)).listing
      faultsOf(p.fixture).reconcileItemError?.('listing', a.ref.listingId)
      const { items } = need(await p.call('reconcile.listings', { refs: [refOf(a), refOf(b)] }), 'reconcile with an item error')
      const first = items[0]
      must(first?.outcome === 'error' && first.error.code.length > 0, 'the failing item is an error item')
      must(items[1]?.outcome === 'found', 'the other item is still answered')
    },
  },
  {
    name: 'reconcile orders answers found and missing per item',
    ops: ['reconcile.orders'],
    features: ['seed_orders'],
    body: async (p) => {
      const [id] = await seeded(p, 2)
      const { items } = need(await p.call('reconcile.orders', { externalOrderIds: [id as string, 'no-such-order-zz'] }), 'reconcile orders')
      must(items[0]?.outcome === 'found' && items[1]?.outcome === 'missing', 'found then missing')
    },
  },
  {
    name: 'reconcile orders reports an error for one item and answers the rest',
    ops: ['reconcile.orders'],
    features: ['seed_orders', 'reconcile_item_error'],
    body: async (p) => {
      const [a, b] = await seeded(p, 2)
      faultsOf(p.fixture).reconcileItemError?.('order', a as string)
      const { items } = need(await p.call('reconcile.orders', { externalOrderIds: [a as string, b as string] }), 'reconcile orders')
      must(items[0]?.outcome === 'error' && items[1]?.outcome === 'found', 'one error item, one found item')
    },
  },
  // ---- orders ------------------------------------------------------------------------------------------------------------------------
  {
    name: 'no orders is an empty page without a cursor',
    ops: ['orders.list'],
    body: async (p) => {
      const page = need(await p.call('orders.list', {}), 'orders.list')
      must(page.items.length === 0 && page.nextCursor === null, 'an empty provider has an empty last page')
    },
  },
  {
    name: 'order pagination covers every order once, in a stable order, within the page size',
    ops: ['orders.list'],
    features: ['seed_orders'],
    body: async (p) => {
      const ids = await seeded(p, 7)
      const first = await orderPages(p, 3)
      must(first.sizes.every((s) => s <= 3) && first.sizes.length >= 3, 'pages respect the limit')
      const got = first.items.map((o) => o.externalOrderId)
      must(new Set(got).size === got.length, 'an order appeared twice')
      must(canonicalJson([...got].sort()) === canonicalJson([...ids].sort()), 'every seeded order is delivered, nothing else')
      const again = (await orderPages(p, 3)).items.map((o) => o.externalOrderId)
      must(canonicalJson(again) === canonicalJson(got), 'a second traversal has the same order')
      const wide = (await orderPages(p, 100)).items.map((o) => o.externalOrderId)
      must(canonicalJson(wide) === canonicalJson(got), 'the order does not depend on the page size')
    },
  },
  {
    name: 'orders sharing one timestamp are paged without gaps or duplicates',
    ops: ['orders.list'],
    features: ['seed_orders'],
    body: async (p) => {
      const ids = await seeded(p, 5, 0)
      const got = (await orderPages(p, 2)).items.map((o) => o.externalOrderId)
      must(new Set(got).size === got.length && canonicalJson([...got].sort()) === canonicalJson([...ids].sort()), 'ties must not drop or repeat an order')
    },
  },
  {
    name: 'updatedSince returns only orders changed at or after it',
    ops: ['orders.list'],
    features: ['seed_orders'],
    body: async (p) => {
      await seeded(p, 5)
      const all = (await orderPages(p, 100)).items
      const pivot = all[3] as NormalizedOrder
      const since = (await orderPages(p, 100, pivot.updatedAt)).items
      must(since.length >= 1 && since.every((o) => o.updatedAt >= pivot.updatedAt), 'every order is at or after the pivot')
      must(since.some((o) => o.externalOrderId === pivot.externalOrderId), 'the pivot order itself is included')
      must(since.length < all.length, 'older orders are left out')
    },
  },
  {
    name: 'orders.get returns the same order as the list; an unknown order is not_found; buyer data is minimal',
    ops: ['orders.list', 'orders.get'],
    features: ['seed_orders'],
    body: async (p) => {
      await seeded(p, 3)
      for (const listed of (await orderPages(p, 2)).items) {
        const got = need(await p.call('orders.get', { externalOrderId: listed.externalOrderId }), 'orders.get')
        must(canonicalJson(got) === canonicalJson(listed), 'get and list agree')
        must(Object.keys(listed.buyer).sort().join() === 'countryCode,ref', 'buyer data is only a reference and a country')
      }
      expectError(needError(await p.call('orders.get', { externalOrderId: 'no-such-order-zz' }), 'unknown order'), { code: 'not_found', retryable: false, outcomeUnknown: false }, 'reread', 'unknown order')
    },
  },
  {
    name: 'a malformed cursor is a refusal, not a throw, and the list can be restarted',
    ops: ['orders.list'],
    features: ['seed_orders'],
    body: async (p) => {
      await seeded(p, 3)
      const error = needError(await p.call('orders.list', { page: { cursor: 'not-a-cursor' } }), 'garbage cursor')
      must(!error.retryable && !error.outcomeUnknown, 'a bad cursor is not retryable')
      must((await orderPages(p, 2)).items.length === 3, 'listing from the start still works')
    },
  },
  {
    name: 'an expired cursor is refused and a restart from the beginning delivers everything',
    ops: ['orders.list'],
    features: ['seed_orders', 'cursor_expired'],
    body: async (p) => {
      const ids = await seeded(p, 5)
      const first = need(await p.call('orders.list', { page: { limit: 2 } }), 'first page')
      must(first.nextCursor !== null, 'a second page exists')
      faultsOf(p.fixture).expireCursor?.()
      const error = needError(await p.call('orders.list', { page: { cursor: first.nextCursor, limit: 2 } }), 'expired cursor')
      expectError(error, { code: 'conflict', retryable: false, outcomeUnknown: false }, 'reread', 'expired cursor')
      const got = (await orderPages(p, 2)).items.map((o) => o.externalOrderId)
      must(canonicalJson([...got].sort()) === canonicalJson([...ids].sort()), 'a restart delivers every order')
    },
  },
  {
    name: 'short pages (fewer items than asked, cursor still set) lose nothing',
    ops: ['orders.list'],
    features: ['seed_orders', 'short_pages'],
    body: async (p) => {
      const ids = await seeded(p, 6)
      faultsOf(p.fixture).shortPages?.(2)
      const result = await orderPages(p, 5)
      must(result.sizes.every((s) => s <= 2), 'the provider honours its own smaller page')
      must(canonicalJson(result.items.map((o) => o.externalOrderId).sort()) === canonicalJson([...ids].sort()), 'no order is lost on short pages')
    },
  },
  {
    name: 'duplicate order delivery repeats an id with identical content, and consumers can dedupe by id',
    ops: ['orders.list', 'orders.get'],
    features: ['seed_orders', 'duplicate_order_delivery'],
    body: async (p) => {
      const ids = await seeded(p, 4)
      faultsOf(p.fixture).duplicateOrderDelivery?.()
      const delivered = (await orderPages(p, 2)).items
      const byId = new Map<string, string>()
      let repeats = 0
      for (const o of delivered) {
        const body = canonicalJson(o)
        const known = byId.get(o.externalOrderId)
        if (known !== undefined) {
          repeats += 1
          must(known === body, 'a repeated order must have the same content')
        }
        byId.set(o.externalOrderId, body)
      }
      must(repeats >= 1, 'the fixture promised a duplicate delivery')
      must(canonicalJson([...byId.keys()].sort()) === canonicalJson([...ids].sort()), 'after deduplication exactly the seeded orders remain')
      for (const [id, body] of byId) must(canonicalJson(need(await p.call('orders.get', { externalOrderId: id }), 'orders.get')) === body, 'orders.get agrees with the delivered content')
    },
  },
]

export function buildContractTests(harness: ContractHarness): ContractTest[] {
  const declared = new Set<AdapterOperation>(harness.manifest.operations)
  const features = new Set<ContractFeature>(harness.features)
  const context: Context = { harness, has: (op) => declared.has(op), feature: (f) => features.has(f) }
  return SPECS.filter((s) => (s.ops ?? []).every(context.has) && (s.features ?? []).every(context.feature) && (s.when?.(context) ?? true)).map((spec) => ({
    name: spec.name,
    async run() {
      const fixture = await harness.create()
      try {
        const probe = createProbe(fixture)
        try {
          await spec.body(probe, context)
        } catch (thrown) {
          // The root cause is often what the adapter returned (a raw payload, forged flags): report both.
          const message = thrown instanceof Error ? thrown.message : String(thrown)
          try {
            probe.verify()
          } catch (problem) {
            throw new ContractFailure(`${message}; ${problem instanceof Error ? problem.message : String(problem)}`)
          }
          throw thrown
        }
        probe.verify()
      } finally {
        await fixture.dispose?.()
      }
    },
  }))
}
