// Review-fix tests (task E02): literals are pinned on purpose (the fake and the adapter share one reading of the contract, so a constant compared to itself proves nothing).
import { randomUUID } from 'node:crypto'
import { callOperation, type AccountContext, type AdapterOperation, type RemoteListing, type Result } from '@marketplace/integrations'
import { describe, expect, it } from 'vitest'
import { createEbayAdapter, createEbayShared, EBAY_APP_SCOPE, EBAY_SCOPES, type PendingCreate, type RecordedOutcome } from '../src/index.ts'
import { errorForStatus, NOT_FOUND_IDS } from '../src/http.ts'
import { decimalOf, moneyFromAmount } from '../src/mapping.ts'
import { draftOf, makeRig, type Rig } from './support.ts'

let n = 0
const key = () => `rkey-${(n += 1)}-abcdefgh`
const call = (rig: Rig, op: AdapterOperation, input: unknown, ctx: AccountContext = rig.ctx) => callOperation(rig.adapter, op, ctx, input as never) as Promise<Result<any>>
function value<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code} ${r.error.providerCode ?? ''} ${JSON.stringify(r.error.issues ?? [])}`)
  return r.value
}
function errorOf(r: Result<unknown>) {
  if (r.ok) throw new Error('expected an error, got ok')
  return r.error
}
const writesOf = (rig: Rig, from = 0) => rig.fake.requests.slice(from).filter((r) => r.method !== 'GET' && /^\/(sell|commerce)\//.test(r.path))
const create = async (rig: Rig, over: Parameters<typeof draftOf>[0] = {}) => {
  const draft = draftOf(over)
  return { draft, listing: (value(await call(rig, 'listing.create', { idempotencyKey: key(), draft, publish: true })) as { listing: RemoteListing }).listing }
}
const FOUR = [
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.account.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly',
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
]
const asAdapter = (rig: Rig, extra: Partial<Parameters<typeof createEbayAdapter>[0]>) => createEbayAdapter({ fetch: rig.fake.fetch, keysets: rig.fake.keysets, vault: rig.vault, media: rig.media, now: rig.fake.clock.now, ...extra })

describe('scopes and requests, pinned as literals (item 7)', () => {
  it('the four scopes and the application scope', () => {
    expect([...EBAY_SCOPES]).toEqual(FOUR)
    expect(EBAY_APP_SCOPE).toBe('https://api.ebay.com/oauth/api_scope')
  })
  it('the consent URL and the refresh request carry exactly those scopes', async () => {
    const seen: { url: string; body: string }[] = []
    const rig: Rig = makeRig({ adapter: { fetch: (url, init) => { if (url.endsWith('/identity/v1/oauth2/token')) seen.push({ url, body: String(init.body) }); return rig.fake.fetch(url, init) } } })
    const start = value(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789' })) as { authorizationUrl: string }
    expect(start.authorizationUrl.split('&').find((p) => p.startsWith('scope='))).toBe(`scope=${FOUR.map(encodeURIComponent).join('%20')}`)
    value(await call(rig, 'auth.refresh', {}))
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe('https://api.ebay.com/identity/v1/oauth2/token')
    const form = new URLSearchParams(seen[0]!.body)
    expect(form.get('grant_type')).toBe('refresh_token')
    expect(form.get('scope')).toBe(FOUR.join(' '))
    expect([...form.keys()].sort()).toEqual(['grant_type', 'refresh_token', 'scope'])
  })
})

describe('host families (item 8)', () => {
  it.each([['production', 'apiz.ebay.com', 'api.ebay.com'], ['sandbox', 'apiz.sandbox.ebay.com', 'api.sandbox.ebay.com']] as const)('%s: identity only on %s, everything else only on %s', async (environment, identity, api) => {
    const rig = makeRig({ environment })
    const start = value(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789' })) as { authorizationUrl: string }
    value(await call(rig, 'auth.complete', { code: rig.fake.authorize(start.authorizationUrl), state: 'state-0123456789', redirectUri: 'https://app.example.test/cb' }))
    value(await call(rig, 'auth.health', {}))
    value(await call(rig, 'orders.list', {}))
    const hosts = (identityPath: boolean) => [...new Set(rig.fake.requests.filter((r) => r.path.startsWith('/commerce/identity/') === identityPath).map((r) => r.host))]
    expect(rig.fake.requests.filter((r) => r.path.startsWith('/commerce/identity/'))).toHaveLength(2) // complete and health
    expect(hosts(true)).toEqual([identity])
    expect(hosts(false)).toEqual([api])
    const other = environment === 'sandbox' ? ['api.ebay.com', 'apiz.ebay.com'] : ['api.sandbox.ebay.com', 'apiz.sandbox.ebay.com']
    for (const r of rig.fake.requests) expect(other).not.toContain(r.host)
  })
  it('the fake refuses a call on the wrong family', async () => {
    const rig = makeRig()
    const g = rig.vault.secrets()[0]!
    const wrong = await rig.fake.fetch('https://api.ebay.com/commerce/identity/v1/user/', { headers: { authorization: `Bearer ${g.accessToken}` } })
    expect(wrong.status).toBe(404)
  })
})

describe('provider text is never carried (item 2) and ids are constrained (item 3)', () => {
  it('a refusal whose text holds a title, SKU or address leaves none of it in the error or the issues', async () => {
    const rig = makeRig()
    const text = 'Item "Blue mug SKU99" shipped to 1 Decoy Street, Decoyville user@example.com'
    for (const status of [400, 500, 403, 429, 503]) {
      rig.fake.fault({ method: 'PUT', path: /inventory_item/, kind: 'status', status, text, retryAfter: 3 })
      const error = errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))
      const json = JSON.stringify(error)
      for (const piece of ['Blue mug', 'SKU99', 'Decoy Street', 'Decoyville', 'user@example.com']) expect(json, `${status}`).not.toContain(piece)
      if (status === 400) expect(error.issues).toEqual([{ path: 'listing', code: 'ebay_2004', severity: 'error', message: 'eBay rejected the data.' }])
    }
  })
  it('an error id that is not a plain number is not used as a code', () => {
    for (const id of ['25709; DROP', -1, 1.5, 1e12, null, { a: 1 }]) {
      const e = errorForStatus(400, { errors: [{ errorId: id, message: 'x' }] }, new Headers(), true)
      expect(e.issues).toEqual([{ path: 'listing', code: 'provider_rejected', severity: 'error', message: 'eBay rejected the data.' }])
    }
  })
  it('a hostile offer id or category tree id in an answer is a mapped failure and no request leaves for another path', async () => {
    const rig = makeRig()
    const rewrite = (match: (u: string, i: RequestInit) => boolean, body: unknown) => async (u: string, i: RequestInit) => (match(u, i) ? new Response(JSON.stringify(body), { status: 201 }) : rig.fake.fetch(u, i))
    for (const id of ['../admin', '12?x=1', '12#x', '1 2', 'a'.repeat(31)]) {
      const adapter = asAdapter(rig, { fetch: rewrite((u, i) => i.method === 'POST' && u.endsWith('/offer'), { offerId: id }) })
      const from = rig.fake.requests.length
      const error = errorOf(await callOperation(adapter, 'listing.create', rig.ctx, { idempotencyKey: key(), draft: draftOf(), publish: true }))
      expect(error).toMatchObject({ code: 'internal', providerCode: 'response_shape', outcomeUnknown: true })
      expect(rig.fake.requests.slice(from).filter((r) => /\.\.|[?#]/.test(r.path))).toEqual([])
    }
    const tree = asAdapter(rig, { fetch: async (u, i) => (u.includes('get_default_category_tree_id') ? new Response(JSON.stringify({ categoryTreeId: '../../sell' }), { status: 200 }) : rig.fake.fetch(u, i)) })
    const from = rig.fake.requests.length
    expect(errorOf(await callOperation(tree, 'taxonomy.search_categories', rig.ctx, { query: 'mug' }))).toMatchObject({ code: 'internal', providerCode: 'response_shape', outcomeUnknown: false })
    expect(rig.fake.requests.slice(from).some((r) => r.path.includes('category_tree'))).toBe(false)
  })
  it('a malformed offer id from a record store is ignored, never put in a path', async () => {
    const rig = makeRig()
    const store = { get: () => ({ fingerprint: 'x', id: '../x' }) as PendingCreate, set: () => undefined }
    const adapter = asAdapter(rig, { shared: createEbayShared({ pendingCreates: store }) })
    value(await callOperation(adapter, 'listing.create', rig.ctx, { idempotencyKey: key(), draft: draftOf(), publish: true }))
    expect(rig.fake.requests.some((r) => r.path.includes('..'))).toBe(false)
  })
})

describe('orders.list window (item 4)', () => {
  const iso = (ms: number) => new Date(ms).toISOString()
  const day = 24 * 3600 * 1000
  it('an unparseable updatedSince is a validation failure with no request; a future one and an old one clamp exactly', async () => {
    const rig = makeRig()
    // The shared schema refuses it first; the adapter's own check is the second line (a direct call).
    expect(errorOf(await call(rig, 'orders.list', { updatedSince: 'yesterday-ish' })).code).toBe('validation_rejected')
    expect(errorOf((await rig.adapter.listOrders!(rig.ctx, { updatedSince: 'yesterday-ish' })) as Result<unknown>).issues?.[0]).toMatchObject({ path: 'updatedSince', code: 'since_invalid' })
    expect(rig.fake.requests).toEqual([])
    const until = Math.floor(rig.fake.clock.now().getTime() / 1000) * 1000
    value(await call(rig, 'orders.list', { updatedSince: iso(until + 400 * day) }))
    value(await call(rig, 'orders.list', { updatedSince: iso(until - 5 * 365 * day) }))
    const filters = rig.fake.requests.filter((r) => r.path.endsWith('/order')).map((r) => r.query.filter)
    expect(filters).toEqual([`lastmodifieddate:[${iso(until)}..${iso(until)}]`, `lastmodifieddate:[2024-02-15T12:00:00.000Z..${iso(until)}]`])
    expect(iso(until - 700 * day)).toBe('2024-02-15T12:00:00.000Z') // the pinned literal for the fake's start (2026-01-15T12:00Z)
  })
})

describe('order mapping (item 5)', () => {
  const payment = [['PAID', 'paid'], ['PENDING', 'pending'], ['FAILED', 'failed'], ['FULLY_REFUNDED', 'refunded'], ['PARTIALLY_REFUNDED', 'partially_refunded']] as const
  const cancel = [['NONE_REQUESTED', 'none'], ['CANCEL_REQUESTED', 'requested'], ['CANCEL_PENDING', 'requested'], ['IN_PROGRESS', 'requested'], ['CANCEL_REJECTED', 'none'], ['CANCELED', 'cancelled']] as const
  const fulfilment = [['NOT_STARTED', 'unfulfilled'], ['IN_PROGRESS', 'unfulfilled'], ['FULFILLED', 'shipped']] as const
  const get = async (rig: Rig, init: Parameters<Rig['fake']['seedOrder']>[0]) => call(rig, 'orders.get', { externalOrderId: rig.fake.seedOrder(init) })
  it.each(payment)('payment %s -> %s', async (word, want) => { expect(value(await get(makeRig(), { paymentStatus: word }))).toMatchObject({ payment: want }) })
  it.each(cancel)('cancel state %s -> %s', async (word, want) => { expect(value(await get(makeRig(), { cancelState: word }))).toMatchObject({ cancellation: want }) })
  it.each(fulfilment)('fulfilment %s -> %s', async (word, want) => { expect(value(await get(makeRig(), { fulfilmentStatus: word }))).toMatchObject({ fulfilment: want }) })
  it('an unknown word fails closed, names the field and never carries the word; the whole page fails', async () => {
    const cases = [[{ paymentStatus: 'BRAND_NEW_WORD' }, 'order_unmappable_payment'], [{ cancelState: 'BRAND_NEW_WORD' }, 'order_unmappable_cancel'], [{ fulfilmentStatus: 'BRAND_NEW_WORD' }, 'order_unmappable_fulfilment']] as const
    for (const [init, code] of cases) {
      const rig = makeRig()
      rig.fake.seedOrder() // a good order next to the bad one: nothing is skipped silently
      const bad = rig.fake.seedOrder(init)
      const error = errorOf(await call(rig, 'orders.get', { externalOrderId: bad }))
      expect(error).toMatchObject({ code: 'internal', providerCode: code, outcomeUnknown: false })
      expect(JSON.stringify(error)).not.toContain('BRAND_NEW_WORD')
      expect(errorOf(await call(rig, 'orders.list', {})).providerCode).toBe(code)
    }
  })
  it('paidAt is the latest payment date, or the creation time when a paid order has none; a pending or failed order has none', async () => {
    const rig = makeRig()
    const base = rig.fake.clock.now().getTime() - 3600_000
    const latest = value(await get(rig, { createdAt: base, updatedAt: base, paymentDates: [base + 5000, base + 9000, base + 1000] }))
    expect(latest.paidAt).toBe(new Date(base + 9000).toISOString())
    expect(value(await get(rig, { createdAt: base, updatedAt: base, paymentDates: [] })).paidAt).toBe(new Date(base).toISOString())
    expect(value(await get(rig, { paymentStatus: 'PENDING' })).paidAt).toBeNull()
    expect(value(await get(rig, { paymentStatus: 'FAILED' })).paidAt).toBeNull()
  })
  it('country: ship-to first, the buyer registration country when there is no ship-to', async () => {
    const rig = makeRig()
    expect(value(await get(rig, { country: 'FI' })).buyer.countryCode).toBe('FI')
    expect(value(await get(rig, { country: null })).buyer.countryCode).toBe('DE')
  })
  it('an unusable order is refused: quantity below 1, no line cost, no lines, a cost that does not divide by the quantity', async () => {
    const rig = makeRig()
    const unusable: [Parameters<Rig['fake']['seedOrder']>[0], string][] = [
      [{ lines: [{ quantity: 0 }] }, 'order_unmappable'], [{ lines: [{ noCost: true }] }, 'order_unmappable'], [{ lines: [] }, 'order_unmappable'],
      [{ lines: [{ quantity: 3, cost: '10.00' }] }, 'money_precision'],
    ]
    for (const [init, code] of unusable) expect(errorOf(await get(rig, init)), JSON.stringify(init)).toMatchObject({ code: 'internal', providerCode: code, outcomeUnknown: false })
  })
})

describe('money (item 9)', () => {
  it('decimalOf', () => {
    for (const [minor, currency, want] of [['5', 'EUR', '0.05'], ['0', 'EUR', '0.00'], ['500', 'JPY', '500'], ['-550', 'EUR', '-5.50'], ['1999', 'EUR', '19.99'], ['100000', 'EUR', '1000.00']] as const) expect(decimalOf({ minor, currency }), `${minor} ${currency}`).toBe(want)
  })
  it('moneyFromAmount', () => {
    for (const [amount, currency, minor] of [['10', 'EUR', '1000'], ['-5.50', 'EUR', '-550'], ['0.05', 'EUR', '5'], ['19.990', 'EUR', '1999'], ['500', 'JPY', '500'], ['0', 'EUR', '0']] as const) expect(moneyFromAmount({ currency, value: amount }), amount).toEqual({ minor, currency })
    expect(() => moneyFromAmount({ currency: 'EUR', value: '19.999' })).toThrowError(expect.objectContaining({ code: 'money_precision' }))
    expect(() => moneyFromAmount({ currency: 'JPY', value: '500.5' })).toThrowError(expect.objectContaining({ code: 'money_precision' }))
    expect(() => moneyFromAmount({ currency: 'ZZZ', value: '1.00' })).toThrowError(expect.objectContaining({ code: 'currency_unsupported' }))
  })
  it('round trips through the wire form', () => {
    for (const minor of ['0', '5', '99', '100', '1999', '-5', '-550', '123456789']) expect(moneyFromAmount({ currency: 'EUR', value: decimalOf({ minor, currency: 'EUR' }) })).toEqual({ minor, currency: 'EUR' })
  })
})

describe('store keys (item 10)', () => {
  const spyStore = <V>() => {
    const map = new Map<string, V>()
    const sets: string[] = []
    return { map, sets, get: (a: string, k: string) => map.get(`${a}|${k}`), set: (a: string, k: string, v: V) => { sets.push(k); map.set(`${a}|${k}`, v) } }
  }
  it('one key reused for two operations does not replay across them, and the key strings are exact', async () => {
    const rig = makeRig()
    const idem = spyStore<RecordedOutcome>()
    const pend = spyStore<PendingCreate>()
    const adapter = asAdapter(rig, { shared: createEbayShared({ idempotency: idem, pendingCreates: pend }) })
    const k = 'shared-key-0001'
    const draft = draftOf()
    const created = (value(await callOperation(adapter, 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true })) as { listing: RemoteListing }).listing
    const counted = value(await callOperation(adapter, 'listing.set_quantity', rig.ctx, { idempotencyKey: k, ref: created.ref, expectedRemoteRevision: created.remoteRevision, quantity: 3 })) as { listing: RemoteListing; replayed: boolean }
    const priced = value(await callOperation(adapter, 'listing.set_price', rig.ctx, { idempotencyKey: k, ref: created.ref, expectedRemoteRevision: counted.listing.remoteRevision, price: { minor: '2500', currency: 'EUR' } })) as { replayed: boolean; listing: RemoteListing }
    expect(counted.replayed).toBe(false)
    expect(priced.replayed).toBe(false)
    expect(priced.listing.price).toEqual({ minor: '2500', currency: 'EUR' })
    expect(idem.sets).toEqual([`create ${k}`, `set_quantity ${k}`, `set_price ${k}`])
    expect(pend.sets).toEqual([`create ${k}`])
  })
  it('two accounts sharing one store never replay or adopt across accounts, for outcomes and pending records', async () => {
    const rig = makeRig()
    const idem = spyStore<RecordedOutcome>()
    const pend = spyStore<PendingCreate>()
    const adapter = asAdapter(rig, { shared: createEbayShared({ idempotency: idem, pendingCreates: pend }) })
    const second: AccountContext = { ...rig.ctx, accountId: randomUUID() }
    const k = 'shared-key-0002'
    const draft = draftOf()
    value(await callOperation(adapter, 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true }))
    // The second account has no record under this key: it gets no replay (and finds a published offer of the SKU, which is a duplicate for it).
    expect(errorOf(await callOperation(adapter, 'listing.create', second, { idempotencyKey: k, draft, publish: true }))).toMatchObject({ code: 'duplicate', existingRemoteId: draft.sku })
    // A pending record of the first account is not read by the second either.
    const d2 = draftOf()
    rig.fake.fault({ method: 'POST', path: /\/publish$/, kind: 'timeout_after_write' })
    await callOperation(adapter, 'listing.create', rig.ctx, { idempotencyKey: 'shared-key-0003', draft: d2, publish: true })
    const reads: string[] = []
    const spied = asAdapter(rig, { shared: createEbayShared({ idempotency: { get: (a, kk) => { reads.push(`${a}|${kk}`); return idem.get(a, kk) }, set: idem.set }, pendingCreates: { get: (a, kk) => { reads.push(`${a}|${kk}`); return pend.get(a, kk) }, set: pend.set } }) })
    expect(errorOf(await callOperation(spied, 'listing.create', second, { idempotencyKey: 'shared-key-0003', draft: d2, publish: true })).code).toBe('duplicate')
    expect(reads.length).toBeGreaterThan(0)
    expect(reads.every((r) => r.startsWith(`${second.accountId}|`))).toBe(true)
  })
})

describe('recovery legs (item 11)', () => {
  it('a lost answer to the item PUT then the same key: one item, one offer, a first run, no delete', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'PUT', path: /inventory_item/, kind: 'timeout_after_write' })
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })).code).toBe('timeout_after_write')
    const retry = value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })) as { replayed: boolean; listing: RemoteListing }
    expect(retry.replayed).toBe(false)
    expect(retry.listing.state).toBe('active')
    expect([rig.fake.items().length, rig.fake.offers().length]).toEqual([1, 1])
    expect(rig.fake.deleteCalls()).toEqual([])
  })
  it('a lost answer to the image upload then the same key', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /create_image_from_file/, kind: 'timeout_after_write' })
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true }))).toMatchObject({ code: 'unavailable', outcomeUnknown: false })
    const retry = value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })) as { replayed: boolean }
    expect(retry.replayed).toBe(false)
    expect([rig.fake.items().length, rig.fake.offers().length]).toEqual([1, 1])
  })
  it('a lost answer to withdraw or to publish (relist) is replayed through the gate on the same key', async () => {
    const rig = makeRig()
    const { listing } = await create(rig)
    const end = { idempotencyKey: key(), ref: listing.ref, expectedRemoteRevision: listing.remoteRevision, reason: 'owner_request' }
    rig.fake.fault({ method: 'POST', path: /withdraw$/, kind: 'timeout_after_write' })
    expect(errorOf(await call(rig, 'listing.end', end)).code).toBe('timeout_after_write')
    const ended = value(await call(rig, 'listing.end', end)) as { replayed: boolean; listing: RemoteListing }
    expect(ended.replayed).toBe(true)
    expect(ended.listing.state).toBe('inactive')
    const relist = { idempotencyKey: key(), ref: listing.ref, expectedRemoteRevision: ended.listing.remoteRevision }
    rig.fake.fault({ method: 'POST', path: /\/publish$/, kind: 'timeout_after_write' })
    expect(errorOf(await call(rig, 'listing.relist', relist)).code).toBe('timeout_after_write')
    const relisted = value(await call(rig, 'listing.relist', relist)) as { replayed: boolean; listing: RemoteListing }
    expect(relisted.replayed).toBe(true)
    expect(relisted.listing.state).toBe('active')
    expect(rig.fake.deleteCalls()).toEqual([])
  })
})

describe('errors and timeouts (item 12)', () => {
  // status, write, code, retryable, outcomeUnknown
  const rows: [number, boolean, string, boolean, boolean][] = [
    [400, false, 'validation_rejected', false, false], [400, true, 'validation_rejected', false, false],
    [401, false, 'auth_expired', false, false], [401, true, 'auth_expired', false, false], [403, true, 'auth_expired', false, false],
    [404, false, 'not_found', false, false], [404, true, 'not_found', false, false],
    [409, true, 'conflict', false, false],
    [429, false, 'rate_limited', true, false], [429, true, 'rate_limited', true, false],
    [500, false, 'unavailable', true, false], [500, true, 'internal', false, true],
    [502, false, 'unavailable', true, false], [502, true, 'internal', false, true],
    [503, false, 'unavailable', true, false], [503, true, 'unavailable', true, false],
  ]
  it.each(rows)('status %i, write %s -> %s', (status, write, code, retryable, outcomeUnknown) => {
    const e = errorForStatus(status, {}, new Headers({ 'retry-after': '7' }), write)
    expect({ code: e.code, retryable: e.retryable, outcomeUnknown: e.outcomeUnknown }).toEqual({ code, retryable, outcomeUnknown })
    if (code === 'rate_limited') expect(e.retryAfterSeconds).toBe(7)
  })
  it('Retry-After as seconds, as an HTTP date, and unusable', () => {
    const at = (h: string) => errorForStatus(429, {}, new Headers({ 'retry-after': h }), false).retryAfterSeconds as number
    expect(at('12')).toBe(12)
    expect(at(new Date(Date.now() + 120_000).toUTCString())).toBeGreaterThanOrEqual(118)
    expect(at(new Date(Date.now() + 120_000).toUTCString())).toBeLessThanOrEqual(121)
    expect(at('soon')).toBe(60)
    expect(at('0')).toBe(60)
    expect(errorForStatus(429, {}, new Headers(), false).retryAfterSeconds).toBe(60)
  })
  it('a 400 carrying a not-found id is not_found, for every listed id', () => {
    expect([...NOT_FOUND_IDS].sort()).toEqual([25701, 25702, 25710, 25713, 32100, 62005, 62006])
    for (const id of NOT_FOUND_IDS) expect(errorForStatus(400, { errors: [{ errorId: id }] }, new Headers(), true).code).toBe('not_found')
    expect(errorForStatus(400, { errors: [{ errorId: 25709 }] }, new Headers(), true).code).toBe('validation_rejected')
  })
  it('a request that never answers times out: unknown outcome for a write, unavailable for a read; a caller abort too', async () => {
    const rig = makeRig()
    const { listing } = await create(rig)
    const hang = (match: (i: RequestInit) => boolean) => (u: string, i: RequestInit) => (match(i) ? new Promise<Response>((_, reject) => i.signal!.addEventListener('abort', () => reject(new Error('aborted')))) : rig.fake.fetch(u, i))
    const slow = asAdapter(rig, { timeoutMs: 5, fetch: hang((i) => i.method === 'PUT') })
    const write = errorOf(await callOperation(slow, 'listing.set_price', rig.ctx, { idempotencyKey: key(), ref: listing.ref, expectedRemoteRevision: listing.remoteRevision, price: { minor: '2500', currency: 'EUR' } }))
    expect(write).toMatchObject({ code: 'timeout_after_write', outcomeUnknown: true, retryable: false })
    const readHang = asAdapter(rig, { timeoutMs: 5, fetch: hang(() => true) })
    expect(errorOf(await callOperation(readHang, 'orders.list', rig.ctx, {}))).toMatchObject({ code: 'unavailable', outcomeUnknown: false, retryable: true })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 5)
    const aborted = asAdapter(rig, { timeoutMs: 60_000, fetch: hang(() => true) })
    expect(errorOf(await callOperation(aborted, 'orders.list', { ...rig.ctx, signal: controller.signal } as AccountContext, {}))).toMatchObject({ code: 'unavailable' })
  })
})

describe('photo bytes (item 13)', () => {
  it('uploads exactly the bytes and type the reader returned', async () => {
    const rig = makeRig()
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5])
    rig.media.read = async () => ({ ok: true as const, bytes: png, mimeType: 'image/png' })
    await create(rig)
    expect(rig.fake.uploads).toHaveLength(1)
    expect(rig.fake.uploads[0]).toMatchObject({ field: 'image', type: 'image/png' })
    expect([...rig.fake.uploads[0]!.bytes]).toEqual([...png])
  })
  it('a reader refusal is the mapped failure and nothing is written', async () => {
    for (const [code, want] of [['not_found', 'validation_rejected'], ['unavailable', 'unavailable']] as const) {
      const rig = makeRig()
      rig.media.failWith = { code }
      expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true })).code).toBe(want)
      expect(writesOf(rig)).toEqual([])
      expect(rig.fake.uploads).toEqual([])
    }
  })
})

describe('hostile values never travel (item 14)', () => {
  it('a Content-Language, marketplace id, category or SKU that does not match is refused before any request', async () => {
    const rig = makeRig()
    for (const over of [
      { providerFields: { contentLanguage: 'en-US\r\nX-Evil: 1' } }, { providerFields: { contentLanguage: 'english' } }, { categoryId: '11/../x' }, { sku: 'a/../b' },
    ]) {
      expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(over), publish: true })).code, JSON.stringify(over)).toBe('validation_rejected')
    }
    for (const region of ['EBAY_DE/../x', 'EBAY_DE\r\nX: 1', 'ebay_de', '']) {
      const bad = makeRig({ region })
      expect(errorOf(await call(bad, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true })).code, region).toBe('validation_rejected')
      expect(errorOf(await call(bad, 'taxonomy.get_policies', { kind: 'payment' })).code).toBe('validation_rejected')
      expect(bad.fake.requests).toEqual([])
    }
    expect(rig.fake.requests).toEqual([])
    const { listing } = await create(rig)
    const from = rig.fake.requests.length
    const update = errorOf(await call(rig, 'listing.update', { idempotencyKey: key(), ref: listing.ref, expectedRemoteRevision: listing.remoteRevision, patch: { providerFields: { contentLanguage: 'de-DE\nX: 1' } } }))
    expect(update.code).toBe('validation_rejected')
    expect(writesOf(rig, from)).toEqual([])
  })
})
