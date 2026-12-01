import { describe, expect, it } from 'vitest'
import { callOperation, createAdapterRegistry, parseManifest, type RemoteListing } from '../src/index.ts'
import { createLedgerProvider, createManualClock, createMockProvider, ledgerContractHarness, ledgerFixture, ledgerManifest, LEDGER_OPERATIONS, LEDGER_PROVIDER_KEY } from '../src/mock/index.ts'

const setup = () => {
  const ledger = createLedgerProvider({ clock: createManualClock() })
  const ctx = ledger.context()
  const create = async (draft = ledger.draft(), key = 'ledger-key-0001') => {
    const r = await callOperation(ledger.adapter, 'listing.create', ctx, { idempotencyKey: key, draft, publish: true })
    if (!r.ok) throw new Error(`create failed: ${r.error.code}`)
    return r.value.listing
  }
  const write = (op: 'listing.set_price' | 'listing.set_quantity' | 'listing.end', listing: RemoteListing, key: string) => {
    const base = { idempotencyKey: key, ref: listing.ref, expectedRemoteRevision: listing.remoteRevision }
    if (op === 'listing.set_price') return callOperation(ledger.adapter, op, ctx, { ...base, price: { minor: '2500', currency: 'SEK' } })
    if (op === 'listing.set_quantity') return callOperation(ledger.adapter, op, ctx, { ...base, quantity: 7 })
    return callOperation(ledger.adapter, op, ctx, { ...base, reason: 'owner_request' })
  }
  return { ledger, ctx, create, write }
}

describe('mock ledger provider (M06)', () => {
  it('has a valid manifest that differs from the full mock', () => {
    const m = ledgerManifest()
    expect(parseManifest(m).ok).toBe(true)
    expect(m.key).toBe(LEDGER_PROVIDER_KEY)
    expect(m.operations).toEqual([...LEDGER_OPERATIONS])
    for (const op of ['listing.update', 'listing.relist', 'orders.list', 'taxonomy.get_conditions', 'auth.begin']) expect(m.operations).not.toContain(op)
  })

  it('uses its own revision scheme and records the first outcome per key', async () => {
    const { create, write, ledger } = setup()
    const listing = await create()
    expect(listing.remoteRevision).toBe('ledger-0001')
    expect(listing.ref.offerId).toBeNull()
    expect(listing.state).toBe('active')
    const moved = await write('listing.set_quantity', listing, 'ledger-key-0002')
    expect(moved.ok && moved.value.listing.remoteRevision).toBe('ledger-0002')
    expect(moved.ok && moved.value.listing.quantity).toBe(7)
    const priced = await write('listing.set_price', (moved as { ok: true; value: { listing: RemoteListing } }).value.listing, 'ledger-key-0003')
    expect(priced.ok && priced.value.listing.price).toEqual({ minor: '2500', currency: 'SEK' })
    expect(ledger.remote.idempotencyKeys()).toEqual(['ledger-key-0001', 'ledger-key-0002', 'ledger-key-0003'])
  })

  it('answers a reused key with duplicate (the full mock says conflict) and a replay with replayed', async () => {
    const { ctx, ledger, create } = setup()
    const draft = ledger.draft()
    await create(draft)
    const replay = await callOperation(ledger.adapter, 'listing.create', ctx, { idempotencyKey: 'ledger-key-0001', draft, publish: true })
    expect(replay.ok && replay.value.replayed).toBe(true)
    const other = await callOperation(ledger.adapter, 'listing.create', ctx, { idempotencyKey: 'ledger-key-0001', draft: { ...draft, title: 'Other' }, publish: true })
    expect(!other.ok && other.error.code).toBe('duplicate')
    expect(!other.ok && other.error.providerCode).toBe('key_reused')
  })

  it('refuses drafts outside its limits (GBP and SEK, 1 to 50, 60 characters, JPEG only)', async () => {
    const { ledger, ctx } = setup()
    const paths = async (patch: object) => {
      const r = await callOperation(ledger.adapter, 'listing.validate', ctx, ledger.draft(patch))
      return r.ok ? r.value.issues.filter((i) => i.severity === 'error').map((i) => i.code) : ['call failed']
    }
    expect(await paths({ price: { minor: '100', currency: 'EUR' } })).toEqual(['currency_unsupported'])
    expect(await paths({ quantity: 0 })).toEqual(['quantity_out_of_range'])
    expect(await paths({ quantity: 51 })).toEqual(['quantity_out_of_range'])
    expect(await paths({ title: 'x'.repeat(61) })).toEqual(['title_too_long'])
    expect(await paths({ quantity: 50, title: 'x'.repeat(60) })).toEqual([])
    const image = { imageId: '00000000-0000-4000-8000-0000000000f1', mimeType: 'image/png', bytes: 10 }
    expect(await paths({ images: [image] })).toEqual(['images_type_unsupported'])
  })

  it('treats an ended listing as not_found for writes, but still readable', async () => {
    const { create, write, ledger, ctx } = setup()
    const listing = await create()
    const ended = await write('listing.end', listing, 'ledger-key-0002')
    expect(ended.ok && ended.value.listing.state).toBe('inactive')
    expect(ended.ok && ended.value.listing.endedAt).not.toBeNull()
    const again = await write('listing.set_quantity', (ended as { ok: true; value: { listing: RemoteListing } }).value.listing, 'ledger-key-0003')
    expect(!again.ok && again.error.code).toBe('not_found')
    const read = await callOperation(ledger.adapter, 'listing.get', ctx, { ref: listing.ref })
    expect(read.ok && read.value.state).toBe('inactive')
  })

  it('checks the revision, refuses an invalid change and reports the current revision', async () => {
    const { create, write, ledger } = setup()
    const listing = await create()
    const stale = await write('listing.set_price', { ...listing, remoteRevision: 'ledger-0009' }, 'ledger-key-0002')
    expect(!stale.ok && stale.error.code).toBe('stale_revision')
    expect(!stale.ok && stale.error.currentRemoteRevision).toBe('ledger-0001')
    const bad = await write('listing.set_price', { ...listing, remoteRevision: 'ledger-0001' }, 'ledger-key-0003')
    expect(bad.ok).toBe(true)
    const zero = await callOperation(ledger.adapter, 'listing.set_quantity', ledger.context(), { idempotencyKey: 'ledger-key-0004', ref: listing.ref, expectedRemoteRevision: 'ledger-0002', quantity: 0 })
    expect(!zero.ok && zero.error.code).toBe('validation_rejected')
    const missing = await callOperation(ledger.adapter, 'listing.set_quantity', ledger.context(), { idempotencyKey: 'ledger-key-0005', ref: { listingId: 'nope-nope', offerId: null }, expectedRemoteRevision: 'ledger-0001', quantity: 2 })
    expect(!missing.ok && missing.error.code).toBe('not_found')
  })

  it('shows drift, deletion and per-item reconcile errors', async () => {
    const { create, ledger, ctx } = setup()
    const a = await create(ledger.draft(), 'ledger-key-000a')
    const b = await create(ledger.draft(), 'ledger-key-000b')
    ledger.remote.drift(a.ref.listingId, 9)
    ledger.remote.failReconcileItem(b.ref.listingId)
    const gone = { listingId: 'gone-gone', offerId: null }
    const r = await callOperation(ledger.adapter, 'reconcile.listings', ctx, { refs: [a.ref, b.ref, gone] })
    if (!r.ok) throw new Error('reconcile')
    const [x, y, z] = r.value.items
    expect(x?.outcome === 'found' && x.listing.quantity).toBe(9)
    expect(x?.outcome === 'found' && x.listing.remoteRevision).toBe('ledger-0002')
    expect(y?.outcome === 'error' && y.error.code).toBe('unavailable')
    expect(z?.outcome).toBe('missing')
    ledger.remote.deleteListing(a.ref.listingId)
    expect(ledger.remote.listings().map((l) => l.ref.listingId)).toEqual([b.ref.listingId])
    expect(() => ledger.remote.drift('nope', 1)).toThrow(RangeError)
  })

  it('faults hit one call only: rate limit (no stickiness), unavailable with a retry hint, internal, timeout, rejection', async () => {
    const { ledger, ctx } = setup()
    const run = (key: string) => callOperation(ledger.adapter, 'listing.create', ctx, { idempotencyKey: key, draft: ledger.draft(), publish: true })
    ledger.inject('listing.create', { kind: 'rate_limited' })
    const limited = await run('ledger-key-0001')
    expect(!limited.ok && limited.error.code === 'rate_limited' && limited.error.retryAfterSeconds).toBe(10)
    expect((await run('ledger-key-0001')).ok).toBe(true) // not sticky, and the limited write applied nothing
    ledger.inject('listing.create', { kind: 'unavailable' })
    const down = await run('ledger-key-0002')
    expect(!down.ok && down.error.retryAfterSeconds).toBe(15)
    ledger.inject('listing.create', { kind: 'internal' })
    const broken = await run('ledger-key-0003')
    expect(!broken.ok && broken.error.outcomeUnknown).toBe(true)
    ledger.inject('listing.get', { kind: 'internal' })
    const read = await callOperation(ledger.adapter, 'listing.get', ctx, { ref: { listingId: 'x-x-x-x', offerId: null } })
    expect(!read.ok && read.error.outcomeUnknown).toBe(false)
    ledger.inject('listing.create', { kind: 'reject_fields' })
    const rejected = await run('ledger-key-0004')
    expect(!rejected.ok && rejected.error.code).toBe('validation_rejected')
    ledger.inject('listing.create', { kind: 'timeout_after_write' })
    const timeout = await run('ledger-key-0005')
    expect(!timeout.ok && timeout.error.code).toBe('timeout_after_write')
    expect(ledger.remote.listings()).toHaveLength(2) // first successful retry plus the applied timeout write
    ledger.inject('listing.get', { kind: 'timeout_after_write' }) // a read has nothing to apply: the answer is normal
    const harmless = await callOperation(ledger.adapter, 'listing.get', ctx, { ref: { listingId: 'x-x-x-x', offerId: null } })
    expect(!harmless.ok && harmless.error.code).toBe('not_found')
  })

  it('checks health, resets completely and gives drafts distinct skus', async () => {
    const { ledger, ctx, create } = setup()
    const health = await callOperation(ledger.adapter, 'auth.health', ctx, {})
    expect(health.ok && health.value).toMatchObject({ status: 'healthy', accessExpiresAt: null, missingScopes: [], reason: null })
    const d1 = ledger.draft()
    const d2 = ledger.draft()
    expect(d1.sku).not.toBe(d2.sku)
    expect(d1.productId).not.toBe(d2.productId)
    const firstId = (await create()).ref.listingId
    ledger.inject('listing.get', { kind: 'unavailable' })
    ledger.remote.failReconcileItem('x')
    ledger.reset()
    expect(ledger.remote.listings()).toEqual([])
    expect(ledger.remote.idempotencyKeys()).toEqual([])
    expect(ledger.draft().sku).toBe(d1.sku)
    const read = await callOperation(ledger.adapter, 'listing.get', ctx, { ref: { listingId: 'x-x-x-x', offerId: null } })
    expect(!read.ok && read.error.code).toBe('not_found') // the queued fault is gone
    expect((await create()).ref.listingId).toBe(firstId) // ids restart too
  })

  it('does not publish a draft and uses the injected clock', async () => {
    const { ledger, ctx } = setup()
    const r = await callOperation(ledger.adapter, 'listing.create', ctx, { idempotencyKey: 'ledger-key-0001', draft: ledger.draft(), publish: false })
    expect(r.ok && r.value.listing.state).toBe('draft')
    expect(r.ok && r.value.listing.publishedAt).toBeNull()
    const p = await callOperation(ledger.adapter, 'listing.create', ctx, { idempotencyKey: 'ledger-key-0002', draft: ledger.draft(), publish: true })
    expect(p.ok && p.value.listing.publishedAt).toBe('2026-01-15T10:00:00.000Z')
  })

  it('differs from the full mock for the same call (not just by name)', async () => {
    const full = createMockProvider()
    const ledger = createLedgerProvider()
    const a = await callOperation(full.adapter, 'listing.create', full.context(), { idempotencyKey: 'shared-key-0001', draft: full.draft(), publish: true })
    const b = await callOperation(ledger.adapter, 'listing.create', ledger.context(), { idempotencyKey: 'shared-key-0001', draft: ledger.draft(), publish: true })
    expect(a.ok && a.value.listing.remoteRevision).toBe('r1')
    expect(b.ok && b.value.listing.remoteRevision).toBe('ledger-0001')
  })

  it('fixture wires the faults of the suite and a wait that does nothing', async () => {
    const fx = ledgerFixture()
    expect(await fx.faults?.waitOut?.(5)).toBeUndefined()
    fx.faults?.rateLimited?.('listing.validate', 4, 'slow down')
    const r = await callOperation(fx.adapter, 'listing.validate', fx.ctx, fx.validDraft())
    expect(!r.ok && r.error.retryAfterSeconds).toBe(4)
    expect(createAdapterRegistry([fx.adapter]).keys()).toEqual([LEDGER_PROVIDER_KEY])
  })

  it('applies a queued fault to the operation it names, for every operation, and flags only writes as unknown', async () => {
    const { ledger, ctx, create } = setup()
    const listing = await create()
    const base = { idempotencyKey: 'ledger-key-00ff', ref: listing.ref, expectedRemoteRevision: listing.remoteRevision }
    const calls: Record<string, () => Promise<{ ok: boolean; error?: { code: string; outcomeUnknown: boolean; message?: string } }>> = {
      'auth.health': () => callOperation(ledger.adapter, 'auth.health', ctx, {}),
      'listing.validate': () => callOperation(ledger.adapter, 'listing.validate', ctx, ledger.draft()),
      'listing.create': () => callOperation(ledger.adapter, 'listing.create', ctx, { idempotencyKey: 'ledger-key-00fe', draft: ledger.draft(), publish: true }),
      'listing.get': () => callOperation(ledger.adapter, 'listing.get', ctx, { ref: listing.ref }),
      'listing.end': () => callOperation(ledger.adapter, 'listing.end', ctx, { ...base, reason: 'other' }),
      'listing.set_price': () => callOperation(ledger.adapter, 'listing.set_price', ctx, { ...base, price: { minor: '100', currency: 'GBP' } }),
      'listing.set_quantity': () => callOperation(ledger.adapter, 'listing.set_quantity', ctx, { ...base, quantity: 3 }),
      'reconcile.listings': () => callOperation(ledger.adapter, 'reconcile.listings', ctx, { refs: [listing.ref] }),
    }
    const writes = new Set(['listing.create', 'listing.end', 'listing.set_price', 'listing.set_quantity'])
    for (const [op, call] of Object.entries(calls)) {
      ledger.inject(op as never, { kind: 'internal', providerMessage: 'upstream hiccup' })
      const failed = await call()
      expect(failed.ok, op).toBe(false)
      expect(failed.error?.code, op).toBe('internal')
      expect(failed.error?.outcomeUnknown, op).toBe(writes.has(op))
      expect(failed.error?.message, op).toContain('upstream hiccup')
      ledger.inject(op as never, { kind: 'unavailable', providerMessage: 'down for repairs' })
      expect((await call()).error?.message, op).toContain('down for repairs')
      ledger.inject(op as never, { kind: 'rate_limited', providerMessage: 'slow down please' })
      expect((await call()).error?.message, op).toContain('slow down please')
      expect((await call()).error?.code, `${op} not limited any more`).not.toBe('rate_limited')
    }
  })

  it('names what it refused in the messages (provider rejection, reused key, ended or unknown listing)', async () => {
    const { ledger, ctx, create, write } = setup()
    const listing = await create()
    ledger.inject('listing.validate', { kind: 'reject_fields' })
    const rejected = await callOperation(ledger.adapter, 'listing.validate', ctx, ledger.draft())
    expect(!rejected.ok && rejected.error.issues).toEqual([{ path: 'title', code: 'rejected_by_provider', severity: 'error', message: 'The marketplace rejected this field.' }])
    const reused = await callOperation(ledger.adapter, 'listing.create', ctx, { idempotencyKey: 'ledger-key-0001', draft: ledger.draft(), publish: true })
    expect(!reused.ok && reused.error.message).toContain('different request')
    const unknown = await callOperation(ledger.adapter, 'listing.get', ctx, { ref: { listingId: 'nope-nope', offerId: null } })
    expect(!unknown.ok && unknown.error.message).toBe('The listing does not exist.')
    await write('listing.end', listing, 'ledger-key-0002')
    const ended = await write('listing.set_price', listing, 'ledger-key-0003')
    expect(!ended.ok && ended.error.message).toBe('The listing does not exist or has ended.')
  })

  it('rejects a change that the manifest limits refuse (price and quantity writes validate the merged draft)', async () => {
    const { ledger, ctx, create } = setup()
    const listing = await create()
    const price = await callOperation(ledger.adapter, 'listing.set_price', ctx, { idempotencyKey: 'ledger-key-0002', ref: listing.ref, expectedRemoteRevision: 'ledger-0001', price: { minor: '100', currency: 'EUR' } })
    expect(!price.ok && price.error.code).toBe('validation_rejected')
    expect(ledger.remote.listings()[0]?.remoteRevision).toBe('ledger-0001') // nothing applied
    const bad = await callOperation(ledger.adapter, 'listing.create', ctx, { idempotencyKey: 'ledger-key-0003', draft: ledger.draft({ quantity: 99 }), publish: true })
    expect(!bad.ok && bad.error.code).toBe('validation_rejected')
    expect(ledger.remote.listings()).toHaveLength(1)
  })

  it('uses its seed for ids, rewinds the clock on reset and describes itself through its manifest', async () => {
    const a = createLedgerProvider({ seed: 'alpha' })
    const b = createLedgerProvider({ seed: 'beta' })
    const idOf = async (p: typeof a) => {
      const r = await callOperation(p.adapter, 'listing.create', p.context(), { idempotencyKey: 'ledger-key-0001', draft: p.draft(), publish: true })
      return r.ok ? r.value.listing.ref.listingId : ''
    }
    expect(await idOf(a)).not.toBe(await idOf(b))
    const clock = createManualClock()
    const c = createLedgerProvider({ clock })
    clock.advance(5000)
    c.reset()
    expect(clock.now().toISOString()).toBe('2026-01-15T10:00:00.000Z')
    const m = ledgerManifest()
    expect(m.auth.refreshableTokens).toBe(false)
    expect(m.listing.nativeIdempotency).toBe(false)
    expect(m.accountFields).toEqual([{ key: 'store_tier', label: 'Store tier', kind: 'select', required: true, options: ['basic', 'plus'] }])
    expect(m.rateLimits).toEqual({ requestsPerSecond: 2 })
    expect(ledgerContractHarness().name).toBe('mock_ledger')
    expect(ledgerContractHarness().features).toContain('internal_error')
    const fx = ledgerFixture({ seed: 'gamma' })
    fx.faults?.internalError?.('listing.get', 'oops fault')
    const r = await callOperation(fx.adapter, 'listing.get', fx.ctx, { ref: { listingId: 'x-x-x-x', offerId: null } })
    expect(!r.ok && r.error.code).toBe('internal')
  })
})
