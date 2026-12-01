import { describe, expect, it } from 'vitest'
import { ADAPTER_OPERATIONS, callOperation, isWriteOperation, OPERATION_METHODS, OPERATION_SPECS, WRITE_OPERATIONS, err, ok, type AdapterOperation } from '../src/index.ts'
import { adapterFor, ctx, draft, exampleAdapter, manifest, minimalManifest, NOW, remoteListing } from './fixtures.ts'

const ref = { listingId: 'L-1', offerId: null }
const key = 'op-key-0001'
const inputs: Record<AdapterOperation, unknown> = {
  'auth.begin': { redirectUri: 'https://app.example/cb', state: 'a'.repeat(32) },
  'auth.complete': { code: 'c', state: 'a'.repeat(32), redirectUri: 'https://app.example/cb' },
  'auth.refresh': {},
  'auth.health': {},
  'listing.validate': draft(),
  'taxonomy.search_categories': { query: 'lamp' },
  'taxonomy.get_category': { categoryId: 'cat-1' },
  'taxonomy.get_attributes': { categoryId: 'cat-1' },
  'taxonomy.get_conditions': {},
  'taxonomy.get_policies': { kind: 'shipping' },
  'listing.create': { idempotencyKey: key, draft: draft(), publish: true },
  'listing.update': { idempotencyKey: key, ref, expectedRemoteRevision: 'r1', patch: { title: 'New' } },
  'listing.end': { idempotencyKey: key, ref, expectedRemoteRevision: 'r1', reason: 'sold_elsewhere' },
  'listing.relist': { idempotencyKey: key, ref, expectedRemoteRevision: 'r1' },
  'listing.get': { ref },
  'listing.list': {},
  'listing.set_price': { idempotencyKey: key, ref, expectedRemoteRevision: 'r1', price: { minor: '100', currency: 'EUR' } },
  'listing.set_quantity': { idempotencyKey: key, ref, expectedRemoteRevision: 'r1', quantity: 3 },
  'orders.list': {},
  'orders.get': { externalOrderId: 'O-1' },
  'reconcile.listings': { refs: [ref] },
  'reconcile.orders': { externalOrderIds: ['O-1'] },
}
const call = (adapter: ReturnType<typeof exampleAdapter>, op: AdapterOperation, input: unknown = inputs[op], c = ctx()) => callOperation(adapter, op, c, input as never)

describe('operation tables', () => {
  it('cover the same closed set', () => {
    expect(Object.keys(OPERATION_METHODS).sort()).toEqual([...ADAPTER_OPERATIONS].sort())
    expect(Object.keys(OPERATION_SPECS).sort()).toEqual([...ADAPTER_OPERATIONS].sort())
    expect(new Set(Object.values(OPERATION_METHODS)).size).toBe(ADAPTER_OPERATIONS.length)
    expect(WRITE_OPERATIONS.every((o) => isWriteOperation(o))).toBe(true)
    expect(ADAPTER_OPERATIONS.filter(isWriteOperation).length).toBe(6)
    expect(isWriteOperation('listing.get')).toBe(false)
  })
})

describe('callOperation: every declared operation succeeds with a contract-valid result', () => {
  for (const op of ADAPTER_OPERATIONS) {
    it(op, async () => {
      const r = await call(exampleAdapter(), op)
      expect(r.ok, JSON.stringify(r)).toBe(true)
    })
  }
})

describe('callOperation: capability gating', () => {
  const only = minimalManifest()
  for (const op of ADAPTER_OPERATIONS.filter((o) => o !== 'auth.health')) {
    it(`${op} is refused as unsupported_capability, without a throw and without calling the adapter`, async () => {
      let called = 0
      const spies = Object.fromEntries(Object.values(OPERATION_METHODS).filter((m) => m !== 'checkHealth').map((m) => [m, async () => { called++; return ok({}) }]))
      const adapter = { ...adapterFor(only), ...spies }
      const r = await call(adapter as never, op)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toMatchObject({ code: 'unsupported_capability', retryable: false, outcomeUnknown: false })
      expect(called).toBe(0)
    })
  }

  it('a method that exists but is not declared is not callable either', async () => {
    const adapter = { ...adapterFor(only), createListing: async () => ok({ listing: remoteListing(), replayed: false }) }
    const r = await call(adapter as never, 'listing.create')
    expect(!r.ok && r.error.code).toBe('unsupported_capability')
  })

  it('a declared operation without a method is refused too', async () => {
    const r = await call(exampleAdapter({ getOrder: undefined }), 'orders.get')
    expect(!r.ok && r.error.code).toBe('unsupported_capability')
  })

  it('a provider declaring a subset only exposes that subset', async () => {
    const m = manifest({ operations: ['auth.health', 'listing.create', 'listing.get'], requiresRegion: false, regions: [], accountFields: [], auth: { methods: ['none'], scopes: [], refreshableTokens: false }, listing: { ...manifest().listing, inventoryUpdate: false, requiresCategory: false }, taxonomy: { lookup: 'none', requiredAttributes: false, conditions: false, policyKinds: [] }, orders: { polling: false, webhookTopics: [], maxPageSize: 1, buyerData: 'none' } })
    const adapter = adapterFor(m)
    expect((await call(adapter, 'listing.create')).ok).toBe(true)
    expect((await call(adapter, 'listing.set_price')).ok).toBe(false)
    expect((await call(adapter, 'orders.list')).ok).toBe(false)
  })
})

describe('callOperation: input and context checks', () => {
  it('a malformed input is validation_rejected with field issues, never a throw', async () => {
    const r = await call(exampleAdapter(), 'listing.set_price', { idempotencyKey: 'short', ref, expectedRemoteRevision: 'r1', price: { minor: '1.5', currency: 'EUR' } })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.code).toBe('validation_rejected')
      expect(r.error.issues?.map((i) => i.path)).toEqual(expect.arrayContaining(['idempotencyKey', 'price.minor']))
      expect(JSON.stringify(r.error)).not.toContain('1.5')
    }
  })
  it('a write without an idempotency key or expected revision is refused', async () => {
    for (const op of ['listing.update', 'listing.end', 'listing.relist', 'listing.set_price', 'listing.set_quantity'] as const) {
      const { expectedRemoteRevision: _e, ...noRevision } = inputs[op] as Record<string, unknown>
      expect((await call(exampleAdapter(), op, noRevision))).toMatchObject({ ok: false, error: { code: 'validation_rejected' } })
      const { idempotencyKey: _k, ...noKey } = inputs[op] as Record<string, unknown>
      expect((await call(exampleAdapter(), op, noKey))).toMatchObject({ ok: false, error: { code: 'validation_rejected' } })
    }
    const { idempotencyKey: _k, ...noKey } = inputs['listing.create'] as Record<string, unknown>
    expect(await call(exampleAdapter(), 'listing.create', noKey)).toMatchObject({ ok: false })
  })
  it('refuses an extra input field (strict)', async () => {
    expect(await call(exampleAdapter(), 'listing.get', { ref, extra: 1 })).toMatchObject({ ok: false, error: { code: 'validation_rejected' } })
  })
  it('refuses an account of another provider and an unsupported environment', async () => {
    const other = await call(exampleAdapter(), 'listing.get', inputs['listing.get'], ctx({ providerKey: 'someone_else' }))
    expect(other).toMatchObject({ ok: false, error: { code: 'validation_rejected' } })
    const m = manifest({ environments: ['mock'] })
    const env = await call(exampleAdapter({}, m), 'listing.get', inputs['listing.get'], ctx({ environment: 'production' }))
    expect(env).toMatchObject({ ok: false, error: { code: 'validation_rejected' } })
  })
  it('refuses a context whose credential reference looks like a secret', async () => {
    const r = await call(exampleAdapter(), 'auth.health', {}, ctx({ credentialRef: 'sk live token with spaces' }))
    expect(r).toMatchObject({ ok: false, error: { code: 'validation_rejected' } })
  })
  it('listing.validate turns a malformed draft into issues in a normal report', async () => {
    const r = await call(exampleAdapter(), 'listing.validate', { title: 5, price: 'free' })
    expect(r.ok).toBe(true)
    if (r.ok) {
      const report = r.value as { valid: boolean; issues: { path: string; code: string; severity: string }[]; checkedAt: string }
      expect(report.valid).toBe(false)
      expect(report.checkedAt).toBe(NOW)
      expect(report.issues.length).toBeGreaterThan(0)
      expect(report.issues.every((i) => i.code === 'invalid_shape' && i.severity === 'error')).toBe(true)
    }
    expect((await call(exampleAdapter(), 'listing.validate', null)).ok).toBe(true)
  })
})

describe('callOperation: adapter behaviour', () => {
  it('passes provider errors through as normalised errors', async () => {
    const adapter = exampleAdapter({ getListing: async () => err('not_found') })
    expect(await call(adapter, 'listing.get')).toMatchObject({ ok: false, error: { code: 'not_found' } })
    const limited = exampleAdapter({ setPrice: async () => err('rate_limited', { retryAfterSeconds: 7 }) })
    expect(await call(limited, 'listing.set_price')).toMatchObject({ ok: false, error: { code: 'rate_limited', retryAfterSeconds: 7, retryable: true } })
    const unknown = exampleAdapter({ createListing: async () => err('timeout_after_write') })
    expect(await call(unknown, 'listing.create')).toMatchObject({ ok: false, error: { code: 'timeout_after_write', outcomeUnknown: true, retryable: false } })
  })
  it('a thrown exception becomes internal; on a write the outcome is unknown; the message is redacted', async () => {
    const boom = () => { throw new Error('db down Bearer abc123def456ghi jane@x.example') }
    const read = await call(exampleAdapter({ getListing: boom }), 'listing.get')
    expect(read).toMatchObject({ ok: false, error: { code: 'internal', outcomeUnknown: false } })
    const write = await call(exampleAdapter({ createListing: async () => boom() }), 'listing.create')
    expect(write).toMatchObject({ ok: false, error: { code: 'internal', outcomeUnknown: true } })
    expect(JSON.stringify(write)).not.toMatch(/abc123def456|jane@/)
  })
  it('a malformed result (wrong shape, raw payload, forged error flags) becomes internal', async () => {
    const wrongShape = await call(exampleAdapter({ getListing: async () => ({ ok: true, value: { raw: 'provider payload' } }) }), 'listing.get')
    expect(wrongShape).toMatchObject({ ok: false, error: { code: 'internal' } })
    expect(JSON.stringify(wrongShape)).not.toContain('provider payload')
    const notAResult = await call(exampleAdapter({ getListing: async () => 'nope' }), 'listing.get')
    expect(notAResult).toMatchObject({ ok: false, error: { code: 'internal' } })
    const forged = await call(exampleAdapter({ createListing: async () => ({ ok: false, error: { code: 'timeout_after_write', message: 'x', retryable: true, outcomeUnknown: false } }) }), 'listing.create')
    expect(forged).toMatchObject({ ok: false, error: { code: 'internal', outcomeUnknown: true } })
    const extraField = await call(exampleAdapter({ getListing: async () => ({ ok: true, value: { ...remoteListing(), accessToken: 'secret-token' } }) }), 'listing.get')
    expect(extraField.ok).toBe(false)
    expect(JSON.stringify(extraField)).not.toContain('secret-token')
  })
  it('refuses buyer PII in an order result', async () => {
    const leaky = exampleAdapter({ getOrder: async () => ok({ ...(await exampleAdapter().getOrder!(ctx(), { externalOrderId: 'O-1' }) as { value: object }).value, buyer: { ref: 'b', countryCode: 'DE', email: 'jane@buyer.example', name: 'Jane' } }) })
    const r = await call(leaky, 'orders.get')
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toMatch(/jane|Jane/)
  })
  it('an async rejection is handled like a throw', async () => {
    const r = await call(exampleAdapter({ getListing: () => Promise.reject(new Error('nope')) }), 'listing.get')
    expect(r).toMatchObject({ ok: false, error: { code: 'internal' } })
  })
})
