// Boundary and wiring tests for the mock provider, its scenarios, clock and harness (task M02, mutation baseline).
import { describe, expect, it } from 'vitest'
import { callOperation, type AdapterOperation, type RemoteListing } from '../src/index.ts'
import { createManualClock, createMockProvider, createSeededIds, mockContractHarness, mockFixture, MOCK_AUTH_CODE } from '../src/mock/index.ts'
import { checkAdapterBehaviour, type ContractFixture, type ContractHarness } from '../src/suite/index.ts'

const KEY = (n: number) => `boundary-key-${n}`
function setup(options: Parameters<typeof createMockProvider>[0] = {}) {
  const mock = createMockProvider(options)
  const ctx = mock.context()
  const call = <O extends AdapterOperation>(op: O, input: Parameters<typeof callOperation<O>>[3]) => callOperation(mock.adapter, op, ctx, input)
  const clock = mock.clock as ReturnType<typeof createManualClock>
  return { mock, ctx, call, clock }
}
type Setup = ReturnType<typeof setup>
const created = async (s: Setup, key = KEY(1), publish = true, overrides: Parameters<Setup['mock']['draft']>[0] = {}): Promise<RemoteListing> => {
  const r = await s.call('listing.create', { idempotencyKey: key, draft: s.mock.draft(overrides), publish })
  if (!r.ok) throw new Error(r.error.code)
  return r.value.listing
}
const at = (l: RemoteListing, key: string) => ({ idempotencyKey: key, ref: l.ref, expectedRemoteRevision: l.remoteRevision })
const failed = (r: { ok: boolean; error?: unknown }) => {
  if (r.ok) throw new Error('expected an error')
  return r.error as { code: string; message: string; retryAfterSeconds?: number }
}

describe('ids and clock', () => {
  it('produce exact, stable ids for a seed', () => {
    const a = createSeededIds(1)
    expect([a.next('L'), a.next('L'), a.next('OF')]).toEqual(['L-1txwl', 'L-24ff3', 'OF-3tqtu'])
  })
  it('advance(0) is allowed', () => {
    const clock = createManualClock()
    clock.advance(0)
    expect(clock.now().toISOString()).toBe('2026-01-15T10:00:00.000Z')
  })
})

describe('harness wiring', () => {
  it('passes provider text through the redactor but keeps the plain part', async () => {
    const f = mockFixture()
    const call = <O extends AdapterOperation>(op: O, input: Parameters<typeof callOperation<O>>[3]) => callOperation(f.adapter, op, f.ctx, input)
    const create = (n: number) => call('listing.create', { idempotencyKey: KEY(n), draft: f.validDraft(), publish: true })
    f.faults?.rateLimited?.('listing.create', 9, 'Slow down please')
    expect(failed(await create(1)).message).toBe('Slow down please')
    await f.faults?.waitOut?.(9)
    f.faults?.unavailable?.('listing.create', 'Maintenance window')
    expect(failed(await create(2)).message).toBe('Maintenance window')
    f.faults?.internalError?.('listing.create', 'Disk exploded')
    expect(failed(await create(3)).message).toBe('Disk exploded')
    f.faults?.rejectFields?.('listing.create')
    expect(failed(await create(4)).code).toBe('validation_rejected')
    f.faults?.rateLimited?.('listing.create', 9)
    expect(failed(await create(5)).message).toBe('The marketplace is rate limiting requests.')
    await f.faults?.waitOut?.(9)
    f.faults?.unavailable?.('listing.create')
    expect(failed(await create(6)).message).toBe('The marketplace is temporarily unavailable.')
    f.faults?.internalError?.('listing.create')
    expect(failed(await create(7)).message).toBe('The adapter failed unexpectedly.')
    expect(f.secrets).toEqual([])
    expect(f.searchQuery).toBe('a')
  })
  it('waiting out needs a manual clock', () => {
    const real = mockFixture({ clock: { now: () => new Date('2026-03-01T00:00:00.000Z') } })
    expect(() => real.faults?.waitOut?.(1)).toThrow(TypeError)
  })
  it('options reach the provider and the harness reports the manifest', () => {
    const fixture = mockFixture({ seed: 'zz' })
    expect(fixture.mock.draft().sku).toBe('P-1')
    expect(mockContractHarness().features).toHaveLength(12)
    expect(mockContractHarness().manifest.key).toBe('mock')
  })
})

describe('scenario engine', () => {
  it('a rule applies to its operation only, clear stops it, pending counts what is left', async () => {
    const { call, mock } = setup()
    mock.scenarios.add({ operation: 'listing.get', fault: { kind: 'unavailable' }, times: 3 })
    mock.scenarios.add({ operation: 'auth.health', fault: { kind: 'unavailable' } })
    expect(mock.scenarios.pending()).toBe(2)
    expect((await call('orders.list', {})).ok).toBe(true)
    expect((await call('auth.health', {})).ok).toBe(false)
    expect(mock.scenarios.pending()).toBe(1)
    mock.scenarios.clear()
    expect(mock.scenarios.pending()).toBe(0)
    expect(failed(await call('listing.get', { ref: { listingId: 'x', offerId: null } })).code).toBe('not_found')
  })
  it('a wildcard rule with call numbers counts every call', async () => {
    const { call, mock } = setup()
    mock.scenarios.add({ operation: '*', fault: { kind: 'unavailable' }, calls: [2] })
    expect((await call('orders.list', {})).ok).toBe(true)
    expect((await call('auth.health', {})).ok).toBe(false)
    expect((await call('auth.health', {})).ok).toBe(true)
  })
  it('call numbers are per operation: other calls do not move them', async () => {
    const { call, mock } = setup()
    mock.scenarios.add({ operation: 'orders.list', fault: { kind: 'unavailable' }, calls: [2] })
    await call('auth.health', {})
    await call('auth.health', {})
    expect((await call('orders.list', {})).ok).toBe(true)
    expect((await call('orders.list', {})).ok).toBe(false)
  })
  it('a keyed rule matches only its key, for every write', async () => {
    const s = setup()
    const l = await created(s)
    const runs: Record<string, (key: string) => ReturnType<Setup['call']>> = {
      'listing.update': (key) => s.call('listing.update', { ...at(l, key), patch: { title: 'x' } }),
      'listing.set_price': (key) => s.call('listing.set_price', { ...at(l, key), price: { minor: '5', currency: 'EUR' } }),
      'listing.set_quantity': (key) => s.call('listing.set_quantity', { ...at(l, key), quantity: 2 }),
      'listing.end': (key) => s.call('listing.end', { ...at(l, key), reason: 'other' }),
      'listing.relist': (key) => s.call('listing.relist', at(l, key)),
    }
    for (const [op, run] of Object.entries(runs)) {
      s.mock.scenarios.clear()
      s.mock.scenarios.add({ operation: op as AdapterOperation, idempotencyKey: `${op}-wanted`, fault: { kind: 'unavailable' } })
      expect(s.mock.scenarios.pending()).toBe(1)
      await run(`${op}-other`)
      expect(s.mock.scenarios.pending(), `${op} fired for the wrong key`).toBe(1)
      expect(failed(await run(`${op}-wanted`)).code, op).toBe('unavailable')
      expect(s.mock.scenarios.pending()).toBe(0)
    }
  })
})

describe('auth edges', () => {
  it('auth operations work while the account is revoked; other operations do not', async () => {
    const { call, mock } = setup()
    mock.remote.revokeAuth()
    expect((await call('auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789abcdef' })).ok).toBe(true)
    expect((await call('auth.health', {})).ok).toBe(true)
    expect(failed(await call('taxonomy.get_conditions', {})).code).toBe('auth_expired')
    expect((await call('auth.complete', { code: MOCK_AUTH_CODE, state: 'state-0123456789abcdef', redirectUri: 'https://app.example.test/cb' })).ok).toBe(true)
    expect((await call('taxonomy.get_conditions', {})).ok).toBe(true)
  })
  it('refresh lifts a revocation and stays valid for an hour, not longer', async () => {
    const { call, mock, clock } = setup()
    mock.remote.revokeAuth()
    const r = await call('auth.refresh', {})
    expect(r.ok && [r.value.accessExpiresAt, r.value.grantedScopes]).toEqual(['2026-01-15T11:00:00.000Z', ['listings.write', 'orders.read']])
    clock.advance(3599_000)
    expect((await call('orders.list', {})).ok).toBe(true)
    clock.advance(1000)
    expect((await call('orders.list', {})).ok).toBe(false)
  })
  it('complete: region falls back to the manifest, scopes come from the manifest, codes are anchored', async () => {
    const mock = createMockProvider()
    const input = (code: string) => ({ code, state: 'state-0123456789abcdef', redirectUri: 'https://app.example.test/cb' })
    const noRegion = mock.context({ region: null })
    const grant = await callOperation(mock.adapter, 'auth.complete', noRegion, input(MOCK_AUTH_CODE))
    expect(grant.ok && [grant.value.region, grant.value.grantedScopes, grant.value.accessExpiresAt]).toEqual(['EU', ['listings.write', 'orders.read'], '2026-01-15T11:00:00.000Z'])
    const us = await callOperation(mock.adapter, 'auth.complete', mock.context({ region: 'US' }), input('mock-code-2'))
    expect(us.ok && us.value.region).toBe('US')
    for (const code of ['xmock-code-1', 'mock-code-1!', 'mock-code-', 'Mock-code-1']) {
      expect(failed(await callOperation(mock.adapter, 'auth.complete', noRegion, input(code))).code).toBe('validation_rejected')
    }
  })
  it('health: expiry value, degraded reason, expiry wins over missing scopes', async () => {
    const mock = createMockProvider()
    const clock = mock.clock as ReturnType<typeof createManualClock>
    const ctx = mock.context({ grantedScopes: [] })
    const first = await callOperation(mock.adapter, 'auth.health', ctx, {})
    expect(first.ok && [first.value.status, first.value.reason, first.value.accessExpiresAt, first.value.missingScopes.length]).toEqual(['degraded', 'scope_missing', null, 2])
    await callOperation(mock.adapter, 'auth.refresh', ctx, {})
    const later = await callOperation(mock.adapter, 'auth.health', mock.context(), {})
    expect(later.ok && [later.value.status, later.value.reason, later.value.accessExpiresAt]).toEqual(['healthy', null, '2026-01-15T11:00:00.000Z'])
    clock.advance(3600_000)
    const expired = await callOperation(mock.adapter, 'auth.health', ctx, {})
    expect(expired.ok && [expired.value.status, expired.value.reason]).toEqual(['reauth_required', 'token_expired'])
  })
  it('reset returns the auth state and the clock to the start; a non-manual clock is left alone', async () => {
    const { mock, call, clock } = setup()
    await call('auth.refresh', {})
    clock.advance(5000)
    mock.reset()
    expect(mock.remote.auth()).toEqual({ granted: false, revoked: false, expiresAt: null, credentialVersion: 0 })
    expect(clock.now().toISOString()).toBe('2026-01-15T10:00:00.000Z')
    const real = createMockProvider({ clock: { now: () => new Date('2026-03-01T00:00:00.000Z') } })
    expect(() => real.reset()).not.toThrow()
    expect(real.clock.now().toISOString()).toBe('2026-03-01T00:00:00.000Z')
  })
})

describe('listing edges', () => {
  it('not_found messages are specific', async () => {
    const s = setup()
    expect(failed(await s.call('listing.get', { ref: { listingId: 'x', offerId: null } })).message).toBe('The listing does not exist.')
    expect(failed(await s.call('orders.get', { externalOrderId: 'x' })).message).toBe('The order does not exist.')
    expect(failed(await s.call('taxonomy.get_category', { categoryId: 'x' })).message).toBe('The category does not exist.')
    expect(failed(await s.call('taxonomy.get_attributes', { categoryId: 'x' })).message).toBe('The category does not exist.')
    const l = await created(s)
    expect(failed(await s.call('listing.update', { ...at({ ...l, ref: { listingId: 'x', offerId: null } }, KEY(2)), patch: { title: 'x' } })).message).toBe('The listing does not exist.')
  })
  it('an offer id that does not belong to the listing is not found; null matches', async () => {
    const s = setup()
    const l = await created(s)
    expect((await s.call('listing.get', { ref: { listingId: l.ref.listingId, offerId: null } })).ok).toBe(true)
    expect((await s.call('listing.get', { ref: l.ref })).ok).toBe(true)
    expect(failed(await s.call('listing.get', { ref: { listingId: l.ref.listingId, offerId: 'wrong' } })).code).toBe('not_found')
  })
  it('warnings do not block: an empty description is reported, the listing is created and edited', async () => {
    const s = setup()
    const report = await s.call('listing.validate', s.mock.draft({ description: '  ' }))
    expect(report.ok && [report.value.valid, report.value.issues.map((i) => `${i.severity}:${i.code}`)]).toEqual([true, ['warning:description_empty']])
    expect((await s.call('listing.create', { idempotencyKey: KEY(1), draft: s.mock.draft({ description: '' }), publish: true })).ok).toBe(true)
    const l = await created(s, KEY(2))
    expect((await s.call('listing.update', { ...at(l, KEY(3)), patch: { description: '' } })).ok).toBe(true)
  })
  it('categories: one is required, text attributes are typed, enum values are checked', async () => {
    const s = setup()
    const codes = async (o: Parameters<Setup['mock']['draft']>[0]) => {
      const r = await s.call('listing.validate', s.mock.draft(o))
      return r.ok ? r.value.issues.map((i) => `${i.path}:${i.code}`) : ['error']
    }
    expect(await codes({ categoryId: null })).toEqual(['categoryId:category_required'])
    expect(await codes({ attributes: { colour: 'red', brand: 5 } })).toEqual(['attributes.brand:attribute_value_invalid'])
    expect(await codes({ attributes: { colour: 'red', brand: 'x'.repeat(40) } })).toEqual([])
    expect(await codes({ attributes: { colour: ['red'] } })).toEqual(['attributes.colour:attribute_value_invalid'])
    expect(await codes({ attributes: { brand: 'acme' } })).toEqual(['attributes.colour:attribute_required'])
    expect(await codes({ condition: null })).toEqual(['condition:condition_required'])
    expect(await codes({ policies: { shipping: 'ship-express', returns: 'returns-30' } })).toEqual([])
    expect(await codes({ policies: { shipping: 'nope' } })).toEqual(['policies.shipping:policy_unknown'])
  })
  it('a draft listing can be edited and ended; its SKU is taken', async () => {
    const s = setup()
    const draft = await created(s, KEY(1), false)
    expect(draft.state).toBe('draft')
    const sku = s.mock.remote.listingDraft(draft.ref.listingId)?.sku as string
    expect(failed(await s.call('listing.create', { idempotencyKey: KEY(2), draft: s.mock.draft({ sku }), publish: true })).code).toBe('duplicate')
    const edited = await s.call('listing.update', { ...at(draft, KEY(3)), patch: { title: 'Edited' } })
    expect(edited.ok && edited.value.listing.state).toBe('draft')
    const ended = await s.call('listing.end', { ...at(edited.ok ? edited.value.listing : draft, KEY(4)), reason: 'other' })
    expect(ended.ok && ended.value.listing.state).toBe('inactive')
  })
  it('a rejected update changes nothing and is not recorded', async () => {
    const s = setup()
    const l = await created(s)
    expect(failed(await s.call('listing.update', { ...at(l, KEY(2)), patch: { title: '' } })).code).toBe('validation_rejected')
    expect(s.mock.remote.idempotencyKeys()).toEqual([KEY(1)])
    expect(s.mock.remote.listings()[0]?.title).not.toBe('')
    expect(s.mock.remote.listings()[0]?.remoteRevision).toBe('r1')
  })
  it('drift changes only what it names', async () => {
    const s = setup()
    const l = await created(s)
    s.mock.remote.driftListing(l.ref.listingId, { quantity: 7 })
    const a = s.mock.remote.listings()[0] as RemoteListing
    expect([a.quantity, a.price?.minor, a.state, a.remoteRevision]).toEqual([7, '1999', 'active', 'r2'])
    s.mock.remote.driftListing(l.ref.listingId, { state: 'inactive' })
    s.mock.remote.driftListing(l.ref.listingId, { price: { minor: '5', currency: 'USD' } })
    const b = s.mock.remote.listings()[0] as RemoteListing
    expect([b.quantity, b.price, b.state, b.remoteRevision]).toEqual([7, { minor: '5', currency: 'USD' }, 'inactive', 'r4'])
  })
  it('a deleted listing is missing in reconcile', async () => {
    const s = setup()
    const l = await created(s)
    s.mock.remote.deleteListing(l.ref.listingId)
    const r = await s.call('reconcile.listings', { refs: [l.ref] })
    expect(r.ok && r.value.items[0]?.outcome).toBe('missing')
    expect(s.mock.remote.listings()).toEqual([])
  })
})

describe('taxonomy and paging edges', () => {
  it('a page that ends exactly at the limit has no cursor; one match more has one', async () => {
    const { call } = setup()
    const all = await call('taxonomy.search_categories', { query: 'a', page: { limit: 100 } })
    const n = all.ok ? all.value.items.length : 0
    expect(n).toBeGreaterThan(3)
    const exact = await call('taxonomy.search_categories', { query: 'a', page: { limit: n } })
    expect(exact.ok && exact.value.nextCursor).toBeNull()
    const less = await call('taxonomy.search_categories', { query: 'a', page: { limit: n - 1 } })
    expect(less.ok && less.value.nextCursor).not.toBeNull()
  })
  it('category cursors are anchored', async () => {
    const { call } = setup()
    for (const cursor of ['xt1|cat-a', 't1|cat-a trailing', 't1|']) {
      expect(failed(await call('taxonomy.search_categories', { query: 'a', page: { cursor } })).code, cursor).toBe('validation_rejected')
    }
    const next = await call('taxonomy.search_categories', { query: 'a', page: { cursor: 't1|cat-audio' } })
    expect(next.ok && next.value.items[0]?.id).toBe('cat-cameras')
  })
  it('order cursors are anchored and exact', async () => {
    const { call, mock } = setup()
    mock.remote.seedOrders(4)
    const page = await call('orders.list', { page: { limit: 2 } })
    const cursor = page.ok && page.value.nextCursor ? page.value.nextCursor : ''
    expect(cursor).toMatch(/^c1\|\d+\|20/)
    expect((await call('orders.list', { page: { cursor } })).ok).toBe(true)
    for (const bad of [`x${cursor}`, `${cursor}\u007f`, cursor.replace('c1|', 'c2|'), cursor.replace(/\|\d+\|/, '||')]) {
      expect(failed(await call('orders.list', { page: { cursor: bad } })).code).toBe('validation_rejected')
    }
  })
  it('seedOrders bounds are exact', () => {
    const { mock } = setup()
    expect(mock.remote.seedOrders(0)).toEqual([])
    expect(() => mock.remote.seedOrders(-1)).toThrow(RangeError)
    expect(() => mock.remote.seedOrders(1.5)).toThrow(RangeError)
    expect(mock.remote.seedOrders(1000)).toHaveLength(1000)
  })
  it('orders at one timestamp are sorted by id and older ones come first', () => {
    const { mock } = setup()
    for (const id of ['O-3', 'O-1', 'O-2']) mock.remote.seedOrder({ externalOrderId: id })
    expect(mock.remote.orders().map((o) => o.externalOrderId)).toEqual(['O-1', 'O-2', 'O-3'])
    mock.remote.seedOrder({ externalOrderId: 'O-0', updatedAt: '2025-01-01T00:00:00.000Z' })
    expect(mock.remote.orders()[0]?.externalOrderId).toBe('O-0')
  })
  it('the rate limit fault carries its message; the default retry hint is 30', async () => {
    const { call, mock } = setup()
    mock.scenarios.next('orders.list', { kind: 'rate_limited', providerMessage: 'Too many requests', sticky: false })
    const r = failed(await call('orders.list', {}))
    expect([r.message, r.retryAfterSeconds]).toEqual(['Too many requests', 30])
  })
  it('updatedSince is inclusive', async () => {
    const { call, mock } = setup()
    mock.remote.seedOrders(3)
    const all = mock.remote.orders()
    const since = all[1]?.updatedAt as string
    const r = await call('orders.list', { updatedSince: since })
    expect(r.ok && r.value.items.map((o) => o.externalOrderId)).toEqual(all.slice(1).map((o) => o.externalOrderId))
  })
})

describe('the suite probe', () => {
  const harnessWith = (patch: (f: ContractFixture) => ContractFixture): ContractHarness => ({ ...mockContractHarness(), create: () => patch(mockFixture()) })
  it('fails when a fixture secret appears in a result, ignores empty and absent secrets', async () => {
    expect((await checkAdapterBehaviour(harnessWith((f) => ({ ...f, secrets: ['Mock lamp'] })))).join('\n')).toMatch(/a secret from the fixture appears/)
    expect(await checkAdapterBehaviour(harnessWith((f) => ({ ...f, secrets: ['', 'never-present-zzz'] })))).toEqual([])
    const withoutSecrets = (): ContractFixture => {
      const { secrets: _ignored, ...rest } = mockFixture()
      return rest
    }
    expect(await checkAdapterBehaviour({ ...mockContractHarness(), create: withoutSecrets })).toEqual([])
  })
  it('names an unexpected error and an unexpected success', async () => {
    const down = harnessWith((f) => ({ ...f, adapter: { ...f.adapter, createListing: async () => ({ ok: false as const, error: { code: 'unavailable' as const, message: 'x', retryable: true, outcomeUnknown: false } }) } }))
    expect((await checkAdapterBehaviour(down)).join('\n')).toMatch(/listing\.create: expected success, got unavailable/)
    const lenient = harnessWith((f) => ({
      ...f,
      adapter: {
        ...f.adapter,
        getListing: async (ctx, input) => {
          const real = await (f.adapter.getListing as NonNullable<typeof f.adapter.getListing>)(ctx, input)
          return real.ok ? real : { ok: true as const, value: { ref: input.ref, state: 'active' as const, remoteRevision: 'r1', url: null, title: null, price: null, quantity: null, categoryId: null, publishedAt: null, endedAt: null, observedAt: '2026-01-15T10:00:00.000Z' } }
        },
      },
    }))
    expect((await checkAdapterBehaviour(lenient)).join('\n')).toMatch(/unknown listing: expected an error, got success/)
  })
  it('keeps going after a failing test and reports each by name', async () => {
    const failures = await checkAdapterBehaviour(harnessWith((f) => ({ ...f, adapter: { ...f.adapter, getConditions: async () => { throw new Error('nope') } } })))
    expect(failures.some((x) => /^category, attributes, conditions and policies are consistent: /.test(x))).toBe(true)
    expect(failures.length).toBeLessThan(8)
  })
})
