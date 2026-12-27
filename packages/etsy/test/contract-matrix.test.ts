// Contract matrix (task E05): one describe block per topic, named and explicit. Complements etsy.test.ts and the shared suite; it does not repeat them.
// FIXTURES: every fixture here is CONTRACT-DERIVED (the in-process fake, built from Etsy's official OpenAPI description and invented values).
// NONE is recorded from real Etsy traffic: no live Etsy run exists yet (docs/etsy-adapter.md, "Live check"). All secrets below are made up.
import { describe, expect, it, vi } from 'vitest'
import { ADAPTER_ERROR_FLAGS, callOperation, type AccountContext, type Result } from '@marketplace/integrations'
import { ETSY_SCOPES } from '../src/index.ts'
import { etsyManifest } from '../src/manifest.ts'
import { FAKE_BUYER_DECOYS, FAKE_PROCESSING_PROFILES, FAKE_PROPERTIES, FAKE_RETURN_POLICIES, FAKE_SHIPPING_PROFILES, FAKE_TAXONOMY } from '../src/fake/index.ts'
import { draftOf, makeRig, type Rig } from './support.ts'

const ok = <T>(r: Result<T>): T => {
  if (!r.ok) throw new Error(`expected success, got ${r.error.code}`)
  return r.value
}
const bad = <T>(r: Result<T>) => {
  if (r.ok) throw new Error('expected a failure')
  return r.error
}
let n = 0
const create = (rig: Rig, draft = draftOf(), k = `matrix-key-${(n += 1)}-abcdef`) => callOperation(rig.adapter, 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true })
const LISTINGS = /^\/shops\/\d+\/listings$/
const RECEIPTS = /^\/shops\/\d+\/receipts$/
const nowSec = (rig: Rig) => rig.fake.clock.now().getTime() / 1000

describe('matrix: rate limit', () => {
  it('429 with Retry-After in seconds maps to rate_limited with that delay; exactly one request, no self-retry', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'POST', path: LISTINGS, kind: 'status', status: 429, retryAfter: 42, times: 50 })
    const e = bad((await create(rig)))
    expect(e.code).toBe('rate_limited')
    expect(e.retryAfterSeconds).toBe(42)
    expect(ADAPTER_ERROR_FLAGS.rate_limited.retryable).toBe(true)
    expect(rig.fake.requests.filter((r) => r.method === 'POST' && LISTINGS.test(r.path))).toHaveLength(1)
    expect(rig.fake.listings()).toHaveLength(0)
  })

  it('429 without Retry-After falls back to the fixed 60 s delay; a read is not retried either', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'GET', path: RECEIPTS, kind: 'status', status: 429, times: 50 })
    const e = bad((await callOperation(rig.adapter, 'orders.list', rig.ctx, {})))
    expect(e.code).toBe('rate_limited')
    expect(e.retryAfterSeconds).toBe(60)
    expect(rig.fake.requests.filter((r) => RECEIPTS.test(r.path))).toHaveLength(1)
  })

  it('Retry-After of 0 is not trusted (60 s) and a huge value is capped at one day', async () => {
    for (const [given, expected] of [[0, 60], [10_000_000, 86_400]] as const) {
      const rig = makeRig()
      rig.fake.fault({ method: 'GET', path: RECEIPTS, kind: 'status', status: 429, retryAfter: given })
      expect(bad(await callOperation(rig.adapter, 'orders.list', rig.ctx, {})).retryAfterSeconds).toBe(expected)
    }
  })
})

describe('matrix: token expiry and refresh', () => {
  it('an expired access token is refused locally (auth_expired/token_expired) before any API request; the adapter never refreshes by itself', async () => {
    const rig = makeRig()
    rig.fake.clock.advance(2 * 3600)
    const e = bad((await callOperation(rig.adapter, 'orders.list', rig.ctx, {})))
    expect(e.code).toBe('auth_expired')
    expect(e.providerCode).toBe('token_expired')
    expect(rig.fake.requests).toHaveLength(0) // neither the call nor a token request went out
  })

  it('after an explicit auth.refresh the same call proceeds with the NEW token, which is stored and rotated', async () => {
    const rig = makeRig()
    const old = rig.vault.secrets()[0]!
    rig.fake.clock.advance(2 * 3600)
    expect(bad(await callOperation(rig.adapter, 'orders.list', rig.ctx, {})).code).toBe('auth_expired')
    const refreshed = ok(await callOperation(rig.adapter, 'auth.refresh', rig.ctx, {}))
    const stored = await rig.vault.read(refreshed.credentialRef)
    expect(stored.ok).toBe(true)
    if (stored.ok) {
      expect(stored.secrets.accessToken).not.toBe(old.accessToken)
      expect(stored.secrets.refreshToken).not.toBe(old.refreshToken) // rotation stored
    }
    expect(ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, {})).items).toEqual([])
  })

  it('a refresh Etsy refuses (revoked or already used refresh token) is the fixed auth_expired code with no token in the error', async () => {
    const rig = makeRig()
    const stale = rig.vault.secrets()[0]!
    ok(await callOperation(rig.adapter, 'auth.refresh', rig.ctx, {}))
    const oldCtx: AccountContext = { ...rig.ctx, scope: { ...rig.ctx.scope, credentialRef: rig.vault.refs()[0]! } }
    const e = bad((await callOperation(rig.adapter, 'auth.refresh', oldCtx, {})))
    expect(e.code).toBe('auth_expired')
    expect(ADAPTER_ERROR_FLAGS.auth_expired.retryable).toBe(false)
    expect(JSON.stringify(e)).not.toContain(stale.refreshToken ?? 'unreachable')
    expect(JSON.stringify(e)).not.toContain(stale.accessToken)
  })

  it('a revoked access token (401) is auth_expired and writes nothing', async () => {
    const rig = makeRig()
    rig.fake.revokeTokens()
    expect(bad((await create(rig))).code).toBe('auth_expired')
    expect(rig.fake.listings()).toHaveLength(0)
  })
})

describe('matrix: invalid scopes', () => {
  const ALL = 'shops_r listings_r listings_w transactions_r'
  it('the exact scope set is the manifest and the connect URL', () => {
    expect([...ETSY_SCOPES].join(' ')).toBe(ALL)
    expect(etsyManifest().auth.scopes.join(' ')).toBe(ALL)
  })

  it.each(['listings_w', 'transactions_r', 'listings_r'])('a token without %s is refused by Etsy as auth_expired; health lists it as missing', async (missing) => {
    const granted = ETSY_SCOPES.filter((s) => s !== missing)
    const rig = makeRig({ scopes: granted })
    const health = ok(await callOperation(rig.adapter, 'auth.health', rig.ctx, {}))
    expect(health.missingScopes).toEqual([missing])
    expect(health.status).toBe('degraded')
    expect(health.reason).toBe('scope_missing')
    const op = missing === 'transactions_r' ? callOperation(rig.adapter, 'orders.list', rig.ctx, {}) : missing === 'listings_w' ? create(rig) : callOperation(rig.adapter, 'listing.list', rig.ctx, {})
    const r: Result<unknown> = await op
    expect(bad(r).code).toBe('auth_expired')
    expect(rig.fake.listings()).toHaveLength(0)
  })

  it('a grant WIDER than the manifest is reported scope_unexpected by health (degraded)', async () => {
    const rig = makeRig({ scopes: [...ETSY_SCOPES, 'listings_d'] })
    const health = ok(await callOperation(rig.adapter, 'auth.health', rig.ctx, {}))
    expect(health.status).toBe('degraded')
    expect(health.reason).toBe('scope_unexpected')
  })

  it('auth.begin refuses any scope outside the manifest with scope_not_allowed and builds no URL', async () => {
    const rig = makeRig()
    const e = bad(await callOperation(rig.adapter, 'auth.begin', rig.ctx, { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789abcdef', codeChallenge: 'c'.repeat(43), scopes: [...ETSY_SCOPES, 'shops_w'] }))
    expect(e.code).toBe('validation_rejected')
    expect(e.issues?.map((i) => i.code)).toContain('scope_not_allowed')
  })
})

describe('matrix: page cursors', () => {
  const walkListings = async (rig: Rig, limit: number) => {
    const pages: string[][] = []
    const cursors: (string | null)[] = []
    let cursor: string | null = null
    do {
      const page: { items: { ref: { listingId: string } }[]; nextCursor: string | null } = ok(await callOperation(rig.adapter, 'listing.list', rig.ctx, { page: { cursor, limit } }))
      pages.push(page.items.map((i) => i.ref.listingId))
      cursors.push(page.nextCursor)
      cursor = page.nextCursor
      if (pages.length > 20) throw new Error('cursor never ended')
    } while (cursor !== null)
    return { pages, cursors }
  }

  it('listings across states and 3+ pages: every seeded listing exactly once, cursors never repeat, last cursor is null', async () => {
    const rig = makeRig()
    const states = ['active', 'inactive', 'draft'] as const
    const ids = Array.from({ length: 8 }, (_, i) => String(rig.fake.seedListing({ state: states[i % 3]! })))
    const { pages, cursors } = await walkListings(rig, 3)
    expect(pages.length).toBeGreaterThanOrEqual(3)
    const flat = pages.flat()
    expect(flat).toHaveLength(8)
    expect([...flat].sort()).toEqual([...ids].sort())
    const used = cursors.filter((c): c is string => c !== null)
    expect(new Set(used).size).toBe(used.length)
    expect(cursors.at(-1)).toBeNull()
  })

  it('an empty shop is one empty page with no cursor', async () => {
    const rig = makeRig()
    expect(ok(await callOperation(rig.adapter, 'listing.list', rig.ctx, {}))).toEqual({ items: [], nextCursor: null })
  })

  it('orders over 3 pages (offset cursor with a frozen upper bound): oldest first, no duplicate, none skipped, short last page ends it', async () => {
    const rig = makeRig()
    const base = nowSec(rig) - 10_000
    const ids = Array.from({ length: 7 }, (_, i) => rig.fake.seedReceipt({ updatedAt: base + i * 10, createdAt: base + i * 10 }))
    const seen: string[] = []
    const cursors: string[] = []
    let cursor: string | null = null
    let calls = 0
    do {
      const page: { items: { externalOrderId: string }[]; nextCursor: string | null } = ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, { page: { cursor, limit: 3 } }))
      seen.push(...page.items.map((o) => o.externalOrderId))
      cursor = page.nextCursor
      if (cursor !== null) cursors.push(cursor)
      calls += 1
      rig.fake.seedReceipt({ updatedAt: nowSec(rig) + 5 }) // changes during the scan are beyond the frozen bound and must not shift later pages
      if (calls > 10) throw new Error('cursor never ended')
    } while (cursor !== null)
    expect(calls).toBe(3)
    expect(seen).toEqual(ids.map(String))
    expect(new Set(cursors).size).toBe(cursors.length)
  })

  it('the cursor is stateless: replaying the same cursor returns the same page, and a malformed cursor is validation_rejected (cursor_invalid)', async () => {
    const rig = makeRig()
    const base = nowSec(rig) - 1000
    for (let i = 0; i < 5; i += 1) rig.fake.seedReceipt({ updatedAt: base + i })
    const first = ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, { page: { limit: 2 } }))
    const a = ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, { page: { cursor: first.nextCursor, limit: 2 } }))
    const b = ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, { page: { cursor: first.nextCursor, limit: 2 } }))
    expect(b).toEqual(a)
    expect(a.items.map((o) => o.externalOrderId)).not.toEqual(first.items.map((o) => o.externalOrderId))
    for (const op of ['orders.list', 'listing.list'] as const) {
      const e = bad((await callOperation(rig.adapter, op, rig.ctx, { page: { cursor: 'garbage' } })))
      expect(e.code).toBe('validation_rejected')
      expect(e.issues?.map((i) => i.code)).toContain('cursor_invalid')
    }
  })

  it('a cursor past the end gives an empty page with no cursor (no endless loop)', async () => {
    const rig = makeRig()
    rig.fake.seedReceipt({ updatedAt: nowSec(rig) - 100 })
    const page = ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, { page: { cursor: `r50.${Math.floor(nowSec(rig))}` } }))
    expect(page).toEqual({ items: [], nextCursor: null })
  })

  it('a provider that serves short pages still lets a full walk finish with every order once', async () => {
    const rig = makeRig()
    const base = nowSec(rig) - 1000
    const ids = Array.from({ length: 5 }, (_, i) => String(rig.fake.seedReceipt({ updatedAt: base + i })))
    rig.fake.shortPages(2)
    const seen: string[] = []
    let cursor: string | null = null
    for (let guard = 0; guard < 10; guard += 1) {
      const page: { items: { externalOrderId: string }[]; nextCursor: string | null } = ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, { page: { cursor, limit: 5 } }))
      seen.push(...page.items.map((o) => o.externalOrderId))
      cursor = page.nextCursor
      if (cursor === null) break
    }
    expect(cursor).toBeNull()
    expect(seen).toEqual(ids)
  })
})

describe('matrix: ambiguous create recovery', () => {
  const POST = (r: { method: string; path: string }) => r.method === 'POST' && LISTINGS.test(r.path)

  it('the draft POST applied but its answer was lost: the retry adopts it by marker, finishes it, and POSTs only once in total', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = 'matrix-lost-draft-key-1'
    rig.fake.fault({ method: 'POST', path: LISTINGS, kind: 'timeout_after_write' })
    expect(bad((await create(rig, draft, k))).code).toBe('timeout_after_write')
    expect(rig.fake.listings()).toHaveLength(1)
    expect(rig.fake.listings()[0]?.state).toBe('draft')
    const done = ok(await create(rig, draft, k))
    expect(done.listing.state).toBe('active')
    expect(rig.fake.listings()).toHaveLength(1)
    expect(rig.fake.requests.filter(POST)).toHaveLength(1)
  })

  it('a 5xx on a write is an UNKNOWN outcome (internal, outcomeUnknown) and a lost-answer write is never retried inside the call', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'POST', path: LISTINGS, kind: 'status', status: 502, times: 20 })
    const e = bad((await create(rig)))
    expect(e.code).toBe('internal')
    expect(e.outcomeUnknown).toBe(true)
    expect(rig.fake.requests.filter(POST)).toHaveLength(1)
  })

  it.each(['active', 'inactive'] as const)('a listing already on Etsy with the SKU (%s) makes a create duplicate with its id and writes nothing', async (state) => {
    const rig = makeRig()
    const draft = draftOf()
    const id = rig.fake.seedListing({ state, sku: draft.sku })
    const writes = () => rig.fake.requests.filter((r) => r.method !== 'GET').length
    const e = bad((await create(rig, draft, 'matrix-dup-key-' + state)))
    expect(e.code).toBe('duplicate')
    expect(e.existingRemoteId).toBe(String(id))
    expect(writes()).toBe(0)
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('a draft with the SKU is adopted, not duplicated', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const id = rig.fake.seedListing({ state: 'draft', sku: draft.sku, taxonomyId: 3 })
    const done = ok(await create(rig, draft))
    expect(done.listing.ref.listingId).toBe(String(id))
    expect(rig.fake.listings()).toHaveLength(1)
    expect(rig.fake.requests.filter(POST)).toHaveLength(0)
  })

  it('when the recovery READ fails (503) the create is unavailable (retryable), nothing is written, and a later retry succeeds', async () => {
    const rig = makeRig()
    const draft = draftOf()
    rig.fake.fault({ method: 'GET', path: LISTINGS, kind: 'status', status: 503, retryAfter: 9, times: 100 })
    const e = bad((await create(rig, draft, 'matrix-read-fail-key')))
    expect(e.code).toBe('unavailable')
    expect(e.retryAfterSeconds).toBe(9)
    expect(ADAPTER_ERROR_FLAGS.unavailable.retryable).toBe(true)
    expect(rig.fake.requests.filter((r) => r.method !== 'GET')).toHaveLength(0)
    expect(rig.fake.listings()).toHaveLength(0)
    rig.fake.clearFaults()
    expect(ok(await create(rig, draft, 'matrix-read-fail-key')).listing.state).toBe('active')
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('a network failure of the recovery read is unavailable, not a crash and not an assumption that nothing exists', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'GET', path: LISTINGS, kind: 'network', times: 100 })
    const e = bad((await create(rig)))
    expect(e.code).toBe('unavailable')
    expect(rig.fake.requests.filter((r) => r.method !== 'GET')).toHaveLength(0)
  })
})

describe('matrix: webhooks (not applicable)', () => {
  // Neither Etsy nor eBay adapter has a webhook: the contract has no verifyEvent and the eBay deletion endpoint was dropped (#170).
  // There is therefore no signature, replay or authorisation behaviour to test; this guards that nobody adds one without tests.
  it('the manifest declares no webhook topic and the adapter exposes no event verification', () => {
    const rig = makeRig()
    expect(rig.adapter.manifest.orders.webhookTopics).toEqual([])
    expect(rig.adapter.manifest.orders.polling).toBe(true)
    expect(Object.keys(rig.adapter).filter((k) => /verifyEvent|webhook|handleEvent/i.test(k))).toEqual([])
    expect((rig.adapter as unknown as Record<string, unknown>).verifyEvent).toBeUndefined()
  })
})

describe('matrix: leak scan over fixtures, errors and request logs', () => {
  // made-up canaries, planted in provider text and in the draft to see whether they come out anywhere
  const TOKEN_LIKE = /Bearer\s+[A-Za-z0-9._-]{12,}|\b\d{6,}\.(fakeaccess|fakerefresh)[A-Za-z0-9]+/
  const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/
  const secretsOf = (rig: Rig) => [rig.fake.key.keystring, rig.fake.key.sharedSecret, ...rig.vault.secrets().flatMap((s) => [s.accessToken, s.refreshToken ?? ''])].filter((s) => s.length > 0)
  const expectClean = (label: string, text: string, rig: Rig) => {
    for (const s of secretsOf(rig)) expect(text, `${label} holds a secret`).not.toContain(s)
    expect(text, `${label} holds a token`).not.toMatch(TOKEN_LIKE)
    expect(text, `${label} holds an email`).not.toMatch(EMAIL)
    for (const d of FAKE_BUYER_DECOYS) expect(text, `${label} holds buyer data`).not.toContain(d)
  }

  it('static fixtures (taxonomy, properties, profiles, policies) hold no secret-, email- or buyer-shaped text', () => {
    const rig = makeRig()
    expectClean('static fixtures', JSON.stringify([FAKE_TAXONOMY, FAKE_PROPERTIES, FAKE_SHIPPING_PROFILES, FAKE_PROCESSING_PROFILES, FAKE_RETURN_POLICIES]), rig)
  })

  it('the only personal data in a raw receipt fixture is the declared decoy set; seeded listings hold none', () => {
    const rig = makeRig()
    const id = rig.fake.seedReceipt({ country: 'DE' })
    rig.fake.seedListing({ state: 'active', sku: 'SKU-LEAK-1' })
    expectClean('listings', JSON.stringify(rig.fake.listings()), rig)
    const raw = JSON.stringify(rig.fake.receipt(id))
    const emails = raw.match(new RegExp(EMAIL, 'g')) ?? []
    for (const e of emails) expect(FAKE_BUYER_DECOYS as readonly string[]).toContain(e)
  })

  it('errors from the rate, expiry, scope, cursor and recovery scenarios, and the results and request log around them, contain no secret, email or buyer data', async () => {
    // Free-text names and addresses cannot be recognised by the redactor (only token, email and key shapes), so provider text is poisoned with those only.
    const poison = 'Bearer abcdef0123456789abcdef0123456789 leak@example.com'
    const rig = makeRig()
    rig.fake.seedReceipt({ country: 'FR', updatedAt: nowSec(rig) - 50 })
    const errors: unknown[] = []
    const keep = async <T>(p: Promise<Result<T>>) => {
      const r = await p
      if (!r.ok) errors.push(r.error)
      return r
    }
    // each provider failure echoes secrets, the key and buyer data in its text
    const echo = `${poison} ${rig.fake.key.keystring} ${rig.fake.key.sharedSecret} ${rig.vault.secrets()[0]!.accessToken} ${rig.vault.secrets()[0]!.refreshToken}`
    for (const status of [429, 503, 500, 401, 403, 400, 404, 409]) {
      rig.fake.fault({ method: 'GET', path: RECEIPTS, kind: 'status', status, text: echo })
      if ((await keep(callOperation(rig.adapter, 'orders.list', rig.ctx, {}))).ok) throw new Error(`status ${status} did not fail`)
    }
    rig.fake.fault({ method: 'POST', path: LISTINGS, kind: 'status', status: 502, text: echo })
    await keep(create(rig))
    rig.fake.fault({ method: 'POST', path: LISTINGS, kind: 'timeout_after_write' })
    await keep(create(rig))
    await keep(callOperation(rig.adapter, 'orders.list', rig.ctx, { page: { cursor: echo } }))
    const orders = ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, {}))
    const lists = ok(await callOperation(rig.adapter, 'listing.list', rig.ctx, {}))
    rig.fake.clock.advance(2 * 3600)
    await keep(callOperation(rig.adapter, 'orders.list', rig.ctx, {}))
    const narrow = makeRig({ scopes: ['shops_r'] })
    await keep(create(narrow))
    // 8 statuses + 502 + lost answer + bad cursor + expired token + narrow-scope create
    expect(errors).toHaveLength(13)
    for (const e of errors) expectClean('AdapterError', JSON.stringify(e), rig)
    expectClean('orders result', JSON.stringify(orders), rig)
    expectClean('listings result', JSON.stringify(lists), rig)
    // the request log the fake keeps (method, path, query, bodies) must not carry the shared secret
    expect(JSON.stringify(rig.fake.requests)).not.toContain(rig.fake.key.sharedSecret)
    expect(JSON.stringify(narrow.fake.requests)).not.toContain(narrow.fake.key.sharedSecret)
  })

  it('the adapter writes no log line of its own (no console output across a create and a failure)', async () => {
    const rig = makeRig()
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}))
    try {
      ok(await create(rig))
      rig.fake.fault({ method: 'POST', path: LISTINGS, kind: 'status', status: 500, text: 'x@example.com' })
      await create(rig)
      expect(spies.flatMap((s) => s.mock.calls)).toEqual([])
    } finally {
      for (const s of spies) s.mockRestore()
    }
  })
})

// ---- review additions ------------------------------------------------------------------------------------------------------------------
type Seen = { url: string; headers: Record<string, string> }
/** A rig whose fetch records every request's headers and can rewrite the answer (to send raw Retry-After forms the fake cannot). */
function spyRig(rewrite?: (r: Response) => Response): Rig & { seen: Seen[] } {
  const seen: Seen[] = []
  let inner: (u: string, i: RequestInit) => Promise<Response> = async () => { throw new Error('not ready') }
  const rig = makeRig({ adapter: { fetch: async (u, i) => { seen.push({ url: u, headers: Object.fromEntries(new Headers(i.headers).entries()) }); const r = await inner(u, i); return rewrite ? rewrite(r) : r } } })
  inner = rig.fake.fetch
  return Object.assign(rig, { seen })
}
const withRetryAfter = (value: string) => (r: Response): Response => {
  const h = new Headers(r.headers)
  h.set('retry-after', value)
  return new Response(r.body, { status: r.status, headers: h })
}

describe('matrix: rate limit (Retry-After forms, 429 and 503, token endpoint)', () => {
  // Only whole seconds >= 1 are honoured; everything else (empty, text, an HTTP date, 0) is the fixed 60 s; the cap is one day.
  const CASES: [string, number][] = [['', 60], ['abc', 60], ['Wed, 21 Oct 2026 07:28:00 GMT', 60], ['0', 60], ['7', 7], ['2.2', 3], ['99999999', 86_400]]
  it.each([[429, 'rate_limited'], [503, 'unavailable']] as const)('status %i: Retry-After forms map to a delay each time and the call is made once', async (status, code) => {
    for (const [raw, expected] of CASES) {
      const rig = spyRig(withRetryAfter(raw))
      rig.fake.fault({ method: 'GET', path: RECEIPTS, kind: 'status', status, times: 20 })
      const e = bad(await callOperation(rig.adapter, 'orders.list', rig.ctx, {}))
      expect([raw, e.code, e.retryAfterSeconds]).toEqual([raw, code, expected])
      expect(rig.fake.requests.filter((r) => RECEIPTS.test(r.path))).toHaveLength(1)
    }
  })

  it('429 on the token endpoint (auth.refresh) is rate_limited with its delay; one token request, the stored credential is untouched', async () => {
    const rig = makeRig()
    const refsBefore = rig.vault.refs().length
    rig.fake.fault({ method: 'POST', path: /^\/token$/, kind: 'status', status: 429, retryAfter: 30, times: 20 })
    const e = bad(await callOperation(rig.adapter, 'auth.refresh', rig.ctx, {}))
    expect(e.code).toBe('rate_limited')
    expect(e.retryAfterSeconds).toBe(30)
    expect(rig.fake.requests.filter((r) => r.path === '/token')).toHaveLength(1)
    expect(rig.vault.refs()).toHaveLength(refsBefore)
    // the old refresh token was NOT spent: a later refresh works
    rig.fake.clearFaults()
    ok(await callOperation(rig.adapter, 'auth.refresh', rig.ctx, {}))
  })
})

describe('matrix: create recovery (marker versus SKU)', () => {
  const markerOfKey = async (k: string) => (await import('../src/mapping.ts')).markerOf(k)
  const POSTS = (rig: Rig) => rig.fake.requests.filter((r) => r.method === 'POST' && LISTINGS.test(r.path))

  it('a listing with OUR marker is adopted (replayed) even when its SKU differs and it is already active', async () => {
    const rig = makeRig()
    const k = 'matrix-marker-key-001'
    const id = rig.fake.seedListing({ state: 'active', sku: 'SKU-OTHER', materials: [await markerOfKey(k)] })
    const done = ok(await create(rig, draftOf(), k))
    expect(done.replayed).toBe(true)
    expect(done.listing.ref.listingId).toBe(String(id))
    expect(POSTS(rig)).toHaveLength(0)
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('the same active SKU WITHOUT our marker is not adopted: duplicate (told apart from the marker case)', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const id = rig.fake.seedListing({ state: 'active', sku: draft.sku, materials: ['mmforeignmarker00000000'] })
    const e = bad(await create(rig, draft, 'matrix-marker-key-002'))
    expect(e.code).toBe('duplicate')
    expect(e.existingRemoteId).toBe(String(id))
    expect(POSTS(rig)).toHaveLength(0)
  })

  it('a FOREIGN marker plus the same SKU as a draft is adopted (documented: a draft with the SKU is adopted, docs/etsy-adapter.md)', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const id = rig.fake.seedListing({ state: 'draft', sku: draft.sku, taxonomyId: 3, materials: ['mmforeignmarker00000000'] })
    const done = ok(await create(rig, draft, 'matrix-marker-key-003'))
    expect(done.listing.ref.listingId).toBe(String(id))
    expect(POSTS(rig)).toHaveLength(0)
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('a draft with a DIFFERENT SKU and no marker is not adopted: a new listing is created beside it', async () => {
    const rig = makeRig()
    const other = rig.fake.seedListing({ state: 'draft', sku: 'SKU-UNRELATED', taxonomyId: 3 })
    const done = ok(await create(rig, draftOf(), 'matrix-marker-key-004'))
    expect(done.listing.ref.listingId).not.toBe(String(other))
    expect(POSTS(rig)).toHaveLength(1)
    expect(rig.fake.listings()).toHaveLength(2)
    expect(rig.fake.listing(other)?.state).toBe('draft')
  })

  it('a lost draft answer, then a foreign active listing with the same SKU appears: the retry still finds OUR marked draft and finishes it (no new POST, no duplicate)', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = 'matrix-marker-key-005'
    rig.fake.fault({ method: 'POST', path: LISTINGS, kind: 'timeout_after_write' })
    expect(bad(await create(rig, draft, k)).code).toBe('timeout_after_write')
    const ours = rig.fake.listings()[0]!.id
    rig.fake.seedListing({ state: 'active', sku: draft.sku })
    const done = ok(await create(rig, draft, k))
    expect(done.listing.ref.listingId).toBe(String(ours))
    expect(done.listing.state).toBe('active')
    expect(POSTS(rig)).toHaveLength(1)
  })
})

describe('matrix: leak scan (known limit of provider text, request log)', () => {
  it('KNOWN LIMIT, not a guarantee: provider text on 400, 403 and 409 reaches message and issues[].message; only email shapes are redacted, names and addresses pass through', async () => {
    const text = `Cannot ship to ${FAKE_BUYER_DECOYS.join(' ')}`
    const through = 'Cannot ship to Decoy Buyer [email] 1 Decoy Street Decoyville 99999-DECOY'
    for (const [status, code, issueCode] of [[400, 'validation_rejected', 'provider_rejected'], [403, 'validation_rejected', 'provider_forbidden'], [409, 'conflict', undefined]] as const) {
      const rig = makeRig()
      rig.fake.fault({ method: 'POST', path: LISTINGS, kind: 'status', status, text })
      const e = bad(await create(rig))
      expect(e.code).toBe(code)
      expect(e.message).toBe(through)
      expect(e.message).not.toContain('decoy.buyer@example.com')
      expect(e.issues?.map((i) => [i.code, i.message])).toEqual(issueCode === undefined ? undefined : [[issueCode, through]])
    }
  })

  it('across a full scenario no request path, query or body holds an access token, refresh token or the client secret (only the token endpoint carries the refresh token it must), and no Basic credential or Bearer to the token host is sent', async () => {
    const rig = spyRig()
    ok(await create(rig))
    ok(await callOperation(rig.adapter, 'listing.list', rig.ctx, {}))
    ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, {}))
    const before = rig.vault.secrets()[0]!
    ok(await callOperation(rig.adapter, 'auth.refresh', rig.ctx, {}))
    rig.fake.fault({ method: 'POST', path: LISTINGS, kind: 'status', status: 500, text: 'boom' })
    bad(await create(rig))
    const after = rig.vault.secrets().at(-1)!
    const tokens = [before.accessToken, before.refreshToken!, after.accessToken, after.refreshToken!]
    for (const r of rig.fake.requests) {
      const text = JSON.stringify([r.path, r.query, r.form, r.json, r.multipart])
      expect(text, `${r.method} ${r.path}`).not.toContain(rig.fake.key.sharedSecret)
      for (const t of r.path === '/token' ? [before.accessToken, after.accessToken, after.refreshToken!] : tokens) expect(text, `${r.method} ${r.path}`).not.toContain(t)
      if (r.path === '/token') expect(r.bearer).toBe(false)
    }
    expect(rig.fake.requests.filter((r) => r.path === '/token')).toHaveLength(1)
    expect(rig.seen.length).toBe(rig.fake.requests.length)
    for (const s of rig.seen) {
      const auth = s.headers.authorization
      expect(auth === undefined || auth.startsWith('Bearer ')).toBe(true)
      if (s.url.includes('/oauth/token')) expect(auth).toBeUndefined()
      else expect(s.headers['x-api-key']).toBe(`${rig.fake.key.keystring}:${rig.fake.key.sharedSecret}`)
    }
  })
})
