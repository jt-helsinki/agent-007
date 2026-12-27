// Contract matrix for the eBay adapter (task E05): one describe per cross-cutting topic, with explicit, named assertions on error codes, call counts and request paths.
// Much of this is also touched in ebay.test.ts and review.test.ts; here each topic is pinned in one place.
// FIXTURES: contract-derived, NOT recorded from real traffic. Every answer comes from the in-process fake (`src/fake`), built from eBay's official OpenAPI contracts;
// no live eBay call was ever made (docs/ebay-adapter.md, "Live check"). All secrets below are made up.
import { callOperation, type AccountContext, type AdapterOperation, type RemoteListing, type Result } from '@marketplace/integrations'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EBAY_SCOPES } from '../src/index.ts'
import { EBAY_TOKEN_PATH, errorForStatus } from '../src/http.ts'
import { ebayManifest } from '../src/manifest.ts'
import { FAKE_ASPECTS, FAKE_BUYER_DECOYS, FAKE_CATEGORIES, FAKE_FULFILLMENT_POLICIES, FAKE_LOCATIONS, FAKE_PAYMENT_POLICIES, FAKE_RETURN_POLICIES } from '../src/fake/data.ts'
import { draftOf, makeRig, type Rig } from './support.ts'

let n = 0
const key = () => `matrix-${(n += 1)}-abcdefgh`
const call = (rig: Rig, op: AdapterOperation, input: unknown, ctx: AccountContext = rig.ctx) => callOperation(rig.adapter, op, ctx, input as never) as Promise<Result<any>>
function value<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code} ${r.error.providerCode ?? ''}`)
  return r.value
}
function errorOf(r: Result<unknown>) {
  if (r.ok) throw new Error('expected an error, got ok')
  return r.error
}
const day = 24 * 3600 * 1000
const iso = (ms: number) => new Date(ms).toISOString()
const only = (rig: Rig, re: RegExp, method = 'GET') => rig.fake.requests.filter((r) => r.method === method && re.test(r.path))
const sellerWrites = (rig: Rig) => rig.fake.requests.filter((r) => r.method !== 'GET' && /^\/(sell|commerce)\//.test(r.path))
const ORDERS = /\/sell\/fulfillment\/v1\/order$/
const ITEMS = /\/sell\/inventory\/v1\/inventory_item$/
const tokenRequests = (rig: Rig) => rig.fake.requests.filter((r) => r.path === EBAY_TOKEN_PATH)

/** A rig whose token endpoint traffic is recorded (grant type and scope of each request). */
function recordingRig(opts: Parameters<typeof makeRig>[0] = {}) {
  const grants: { grant: string | null; scope: string | null }[] = []
  /** Everything on the wire: url, Authorization header and string body of each request, and every token the token endpoint minted. */
  const wire: { url: string; auth: string | null; body: string }[] = []
  const minted: { access: string[]; refresh: string[] } = { access: [], refresh: [] }
  const holder: { rig?: Rig } = {}
  const rig: Rig = makeRig({
    ...opts,
    adapter: {
      ...opts.adapter,
      fetch: async (url, init) => {
        wire.push({ url, auth: new Headers(init.headers).get('authorization'), body: typeof init.body === 'string' ? init.body : '' })
        const isToken = url.endsWith(EBAY_TOKEN_PATH)
        if (isToken) {
          const form = new URLSearchParams(String(init.body))
          grants.push({ grant: form.get('grant_type'), scope: form.get('scope') })
        }
        const res = await holder.rig!.fake.fetch(url, init)
        if (isToken && res.status === 200) {
          const t = (await res.clone().json()) as { access_token?: string; refresh_token?: string }
          if (t.access_token) minted.access.push(t.access_token)
          if (t.refresh_token) minted.refresh.push(t.refresh_token)
        }
        return res
      },
    },
  })
  holder.rig = rig
  return { rig, grants, wire, minted }
}

afterEach(() => vi.restoreAllMocks())

describe('rate limit', () => {
  it('429 with Retry-After carries that delay, is retryable, and is never retried by the adapter (one request, nothing applied)', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'GET', path: ORDERS, kind: 'status', status: 429, retryAfter: 9 })
    expect(errorOf(await call(rig, 'orders.list', {}))).toMatchObject({ code: 'rate_limited', retryable: true, outcomeUnknown: false, retryAfterSeconds: 9, providerCode: 'http_429' })
    expect(only(rig, ORDERS)).toHaveLength(1) // a retry inside the adapter would show two
    // the fault was one-shot: the next call is the caller's own retry and goes through
    value(await call(rig, 'orders.list', {}))
    expect(only(rig, ORDERS)).toHaveLength(2)
  })

  it("eBay's rate-limit error body without Retry-After falls back to 60 s, and a 429 on a write applies nothing and sends one request", async () => {
    const rig = makeRig()
    // errorId 2001 is eBay's "system limit reached" id; only the numeric id is ever read from the body
    rig.fake.fault({ method: 'PUT', path: /\/inventory_item\//, kind: 'status', status: 429, errorId: 2001, text: 'Too many requests for SKU-SECRET-TITLE' })
    const error = errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))
    expect(error).toMatchObject({ code: 'rate_limited', retryable: true, outcomeUnknown: false, retryAfterSeconds: 60 })
    expect(JSON.stringify(error)).not.toContain('SKU-SECRET-TITLE')
    expect(only(rig, /\/inventory_item\//, 'PUT')).toHaveLength(1)
    expect(rig.fake.items()).toHaveLength(0)
    expect(rig.fake.offers()).toHaveLength(0)
    expect(rig.fake.deleteCalls()).toEqual([])
  })

  it('the delay is clamped to a day, and a 429 on the token endpoints is rate_limited, never a reason to reconnect', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'GET', path: ORDERS, kind: 'status', status: 429, retryAfter: 10 * 86_400 })
    expect(errorOf(await call(rig, 'orders.list', {})).retryAfterSeconds).toBe(86_400)

    const refresh = makeRig()
    refresh.fake.fault({ method: 'POST', path: new RegExp(`^${EBAY_TOKEN_PATH}$`), kind: 'status', status: 429, retryAfter: 30 })
    const refs = refresh.vault.refs().length
    expect(errorOf(await call(refresh, 'auth.refresh', {}))).toMatchObject({ code: 'rate_limited', retryable: true, retryAfterSeconds: 30 })
    expect(refresh.vault.refs()).toHaveLength(refs) // nothing stored

    const app = makeRig()
    app.fake.fault({ method: 'POST', path: new RegExp(`^${EBAY_TOKEN_PATH}$`), kind: 'status', status: 429, retryAfter: 5 })
    expect(errorOf(await call(app, 'taxonomy.search_categories', { query: 'mug' }))).toMatchObject({ code: 'rate_limited', retryAfterSeconds: 5 })
    expect(tokenRequests(app)).toHaveLength(1)
  })
})

describe('Retry-After parsing', () => {
  const delay = (status: number, header?: string) => errorForStatus(status, {}, new Headers(header === undefined ? {} : { 'retry-after': header }), false).retryAfterSeconds
  it.each([429, 503])('%i: seconds, junk, zero, an oversized value, an HTTP date, a past date and no header', (status) => {
    expect(delay(status, '7')).toBe(7)
    expect(delay(status, '')).toBe(60)
    expect(delay(status, 'abc')).toBe(60)
    expect(delay(status, '0')).toBe(60)
    expect(delay(status, String(10 * 86_400))).toBe(86_400)
    expect(delay(status, new Date(Date.now() + 120_000).toUTCString())).toBeGreaterThanOrEqual(118)
    expect(delay(status, new Date(Date.now() + 120_000).toUTCString())).toBeLessThanOrEqual(121)
    expect(delay(status, new Date(Date.now() - 3_600_000).toUTCString())).toBe(60)
    expect(delay(status)).toBe(60)
  })

  it('a 503 through the fake carries the delay, clamped, retryable, and the adapter never retries it itself (one request per call)', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'GET', path: ORDERS, kind: 'status', status: 503, retryAfter: 7 })
    expect(errorOf(await call(rig, 'orders.list', {}))).toMatchObject({ code: 'unavailable', retryable: true, retryAfterSeconds: 7, providerCode: 'http_503' })
    expect(only(rig, ORDERS)).toHaveLength(1)
    rig.fake.fault({ method: 'GET', path: ORDERS, kind: 'status', status: 503, retryAfter: 10 * 86_400 })
    expect(errorOf(await call(rig, 'orders.list', {})).retryAfterSeconds).toBe(86_400)
    expect(only(rig, ORDERS)).toHaveLength(2)
  })
})

describe('token expiry and refresh', () => {
  it('an expired seller token is refused locally with no request; one auth.refresh (refresh_token grant) lets the call proceed, and the token endpoint is hit once', async () => {
    const { rig, grants, wire } = recordingRig()
    const oldToken = rig.vault.secrets()[0]!.accessToken
    rig.fake.clock.advance(7300) // past the 7200 s token
    const before = rig.fake.requests.length
    expect(errorOf(await call(rig, 'orders.list', {}))).toMatchObject({ code: 'auth_expired', retryable: false, providerCode: 'token_expired' })
    expect(rig.fake.requests.length).toBe(before) // never sent with a dead token

    const refreshed = value(await call(rig, 'auth.refresh', {})) as { credentialRef: string; grantedScopes: string[] }
    expect(refreshed.credentialRef).not.toBe('ebay/initial')
    expect(refreshed.grantedScopes).toEqual([...EBAY_SCOPES])
    value(await call(rig, 'orders.list', {})) // ctx follows the newest credential reference
    value(await call(rig, 'orders.list', {}))
    expect(grants).toEqual([{ grant: 'refresh_token', scope: EBAY_SCOPES.join(' ') }])
    expect(tokenRequests(rig)).toHaveLength(1)
    expect(only(rig, ORDERS).every((r) => r.bearer && r.status === 200)).toBe(true)
    // the header really carries the NEWEST vault token, not the old one
    const newest = rig.vault.secrets().at(-1)!.accessToken
    expect(newest).not.toBe(oldToken)
    const sent = wire.filter((w) => ORDERS.test(new URL(w.url).pathname)).map((w) => w.auth)
    expect(sent).toEqual([`Bearer ${newest}`, `Bearer ${newest}`])
  })

  it('wire scan: no token, client secret or Basic payload is ever in a path, query, body or the fake request log; Basic goes only to the token endpoint, Bearer only elsewhere', async () => {
    const { rig, wire, minted } = recordingRig()
    value(await call(rig, 'taxonomy.search_categories', { query: 'mug' })) // application token
    value(await call(rig, 'orders.list', {}))
    value(await call(rig, 'auth.refresh', {}))
    value(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))
    value(await call(rig, 'orders.list', {}))
    const { clientId, clientSecret } = rig.fake.keysets.production!
    const basic = btoa(`${clientId}:${clientSecret}`)
    const accessTokens = [...minted.access, ...rig.vault.secrets().map((s) => s.accessToken)]
    expect(minted.access).toHaveLength(2) // the application token and the refreshed seller token
    const noWhere = [...accessTokens, clientSecret, basic]
    for (const w of wire) {
      const isToken = new URL(w.url).pathname === EBAY_TOKEN_PATH
      expect(w.auth?.startsWith('Basic ') ?? false, w.url).toBe(isToken)
      expect(w.auth?.startsWith('Bearer ') ?? false, w.url).toBe(!isToken)
      for (const s of noWhere) expect(w.url).not.toContain(s)
      for (const s of [...accessTokens, clientSecret]) expect(w.body).not.toContain(s)
      if (!isToken) for (const s of minted.refresh) expect(w.body).not.toContain(s) // a refresh token travels only in the token request body
    }
    for (const r of rig.fake.requests) {
      const text = JSON.stringify([r.path, r.query, r.json, r.multipart])
      for (const s of [...noWhere, ...minted.refresh]) expect(text).not.toContain(s)
    }
  })

  it('the application token (client credentials, base scope) is renewed on its own and never through the refresh token', async () => {
    const { rig, grants } = recordingRig()
    value(await call(rig, 'taxonomy.search_categories', { query: 'mug' }))
    rig.fake.clock.advance(7300) // both the cached application token and the seller token are now dead
    value(await call(rig, 'taxonomy.search_categories', { query: 'plate' })) // taxonomy never needs the seller token
    expect(grants.map((g) => g.grant)).toEqual(['client_credentials', 'client_credentials'])
    expect(grants.every((g) => g.scope === 'https://api.ebay.com/oauth/api_scope')).toBe(true)
    expect(rig.fake.requests.filter((r) => r.path.startsWith('/sell/'))).toHaveLength(0)
    // refreshing the seller grant afterwards does not touch the cached application token
    value(await call(rig, 'auth.refresh', {}))
    value(await call(rig, 'taxonomy.search_categories', { query: 'paint' }))
    expect(grants.map((g) => g.grant)).toEqual(['client_credentials', 'client_credentials', 'refresh_token'])
  })

  it('an application token that eBay refuses is dropped and fetched again on the next call (retryable unavailable, not auth_expired)', async () => {
    const { rig, grants } = recordingRig()
    rig.fake.fault({ method: 'GET', path: /\/commerce\/taxonomy\//, kind: 'status', status: 401 })
    expect(errorOf(await call(rig, 'taxonomy.search_categories', { query: 'mug' }))).toMatchObject({ code: 'unavailable', retryable: true, providerCode: 'app_token_rejected' })
    value(await call(rig, 'taxonomy.search_categories', { query: 'mug' }))
    expect(grants.map((g) => g.grant)).toEqual(['client_credentials', 'client_credentials'])
  })

  it('a failed refresh (400 invalid_grant, 401, or no refresh token) is the fixed reauth code, stores nothing, and leaks no token', async () => {
    for (const status of [400, 401]) {
      const rig = makeRig()
      rig.fake.fault({ method: 'POST', path: new RegExp(`^${EBAY_TOKEN_PATH}$`), kind: 'status', status, text: 'refresh token abc is revoked' })
      const refs = rig.vault.refs().length
      const error = errorOf(await call(rig, 'auth.refresh', {}))
      expect(error).toMatchObject({ code: 'auth_expired', retryable: false, outcomeUnknown: false, providerCode: `http_${status}` })
      expect(rig.vault.refs()).toHaveLength(refs)
      const text = JSON.stringify(error)
      for (const s of rig.vault.secrets()) {
        expect(text).not.toContain(s.accessToken)
        expect(text).not.toContain(s.refreshToken ?? 'no-refresh-token')
      }
      expect(text).not.toContain(rig.fake.keysets.production!.clientSecret)
      expect(text).not.toContain('abc is revoked')
    }
    const none = makeRig()
    const stored = none.vault.secrets()[0]!
    await none.vault.write('ebay/initial', { ...stored, refreshToken: null })
    expect(errorOf(await call(none, 'auth.refresh', {}))).toMatchObject({ code: 'auth_expired', providerCode: 'refresh_token_missing' })
    expect(tokenRequests(none)).toHaveLength(0)
  })

  it('a revoked seller token (401 from eBay) is auth_expired and the error never carries the token or the client secret', async () => {
    const rig = makeRig()
    const secrets = rig.vault.secrets()[0]!
    rig.fake.revokeTokens()
    const error = errorOf(await call(rig, 'orders.list', {}))
    expect(error).toMatchObject({ code: 'auth_expired', retryable: false })
    expect(JSON.stringify(error)).not.toContain(secrets.accessToken)
    expect(JSON.stringify(error)).not.toContain(secrets.refreshToken!)
    expect(JSON.stringify(error)).not.toContain(rig.fake.keysets.production!.clientSecret)
  })
})

describe('invalid scopes and identity', () => {
  const [INV, ACC, FUL, IDN] = EBAY_SCOPES
  it('the manifest lists exactly the four scopes', () => {
    expect([...EBAY_SCOPES]).toEqual([
      'https://api.ebay.com/oauth/api_scope/sell.inventory',
      'https://api.ebay.com/oauth/api_scope/sell.account.readonly',
      'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly',
      'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
    ])
    expect(ebayManifest(['sandbox']).auth.scopes).toEqual([...EBAY_SCOPES])
  })

  // The adapter reports a grant with FEWER scopes as degraded/scope_missing (naming the missing ones) and one with MORE as degraded/scope_unexpected.
  // The provider enforces scopes and the adapter does not pre-check them (eBay answers 403 on a missing one); the health result is the gate the worker reads.
  it.each([INV, ACC, FUL, IDN].map((s) => [s!]))('a grant without %s is degraded with that scope reported missing', async (dropped) => {
    const rig = makeRig({ scopes: EBAY_SCOPES.filter((s) => s !== dropped) })
    expect(value(await call(rig, 'auth.health', {}))).toMatchObject({ status: 'degraded', reason: 'scope_missing', missingScopes: [dropped] })
  })

  it('an operation without its scope is not pre-checked: eBay answers 403, which is auth_expired/http_403, and nothing is created', async () => {
    const noInventory = makeRig({ scopes: EBAY_SCOPES.filter((s) => s !== INV) })
    expect(errorOf(await call(noInventory, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))).toMatchObject({ code: 'auth_expired', retryable: false, providerCode: 'http_403' })
    expect(noInventory.fake.items()).toHaveLength(0)
    expect(noInventory.fake.offers()).toHaveLength(0)
    expect(sellerWrites(noInventory).every((r) => r.status === 403)).toBe(true)

    const noFulfilment = makeRig({ scopes: EBAY_SCOPES.filter((s) => s !== FUL) })
    expect(errorOf(await call(noFulfilment, 'orders.list', {}))).toMatchObject({ code: 'auth_expired', providerCode: 'http_403' })
    expect(only(noFulfilment, ORDERS)).toHaveLength(1)
  })

  it('a grant with an extra scope is degraded/scope_unexpected, also when the extra scope arrives through auth.complete', async () => {
    const extra = 'https://api.ebay.com/oauth/api_scope/sell.finances'
    const wide = makeRig({ scopes: [...EBAY_SCOPES, extra] })
    expect(value(await call(wide, 'auth.health', {}))).toMatchObject({ status: 'degraded', reason: 'scope_unexpected', missingScopes: [] })

    // eBay answers the code exchange with a wider scope than asked: the stored grant records it and health flags it
    const holder: { rig?: Rig } = {}
    const rig: Rig = makeRig({
      adapter: {
        fetch: async (url, init) => {
          const res = await holder.rig!.fake.fetch(url, init)
          if (!url.endsWith(EBAY_TOKEN_PATH) || res.status !== 200) return res
          const body = (await res.json()) as { scope?: string }
          return new Response(JSON.stringify({ ...body, scope: `${EBAY_SCOPES.join(' ')} ${extra}` }), { status: 200, headers: { 'content-type': 'application/json' } })
        },
      },
    })
    holder.rig = rig
    const begin = value(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789' })) as { authorizationUrl: string }
    const grant = value(await call(rig, 'auth.complete', { code: rig.fake.authorize(begin.authorizationUrl), state: 'state-0123456789', redirectUri: 'https://app.example.test/cb' })) as { grantedScopes: string[] }
    expect(grant.grantedScopes).toContain(extra)
    expect(value(await call(rig, 'auth.health', {}))).toMatchObject({ status: 'degraded', reason: 'scope_unexpected' })
  })

  it('a connect cannot ask for a wider scope set: validation_rejected with no request; a narrower one connects nothing (identity scope missing)', async () => {
    const rig = makeRig()
    const wide = errorOf(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789', scopes: [...EBAY_SCOPES, 'https://api.ebay.com/oauth/api_scope/sell.finances'] }))
    expect(wide).toMatchObject({ code: 'validation_rejected' })
    expect(wide.issues?.[0]).toMatchObject({ path: 'scopes', code: 'scope_not_allowed' })
    expect(rig.fake.requests).toEqual([])

    const narrow = value(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789', scopes: [INV, ACC, FUL] })) as { authorizationUrl: string }
    const refs = rig.vault.refs().length
    expect(errorOf(await call(rig, 'auth.complete', { code: rig.fake.authorize(narrow.authorizationUrl), state: 'state-0123456789', redirectUri: 'https://app.example.test/cb' })).code).toBe('auth_expired')
    expect(rig.vault.refs()).toHaveLength(refs) // nothing stored
  })

  it('a token that belongs to another seller is degraded/identity_mismatch, and the id of the other seller is never in the result', async () => {
    const rig = makeRig()
    rig.fake.setUser('someoneelse99')
    const health = value(await call(rig, 'auth.health', {}))
    expect(health).toMatchObject({ status: 'degraded', reason: 'identity_mismatch' })
    expect(JSON.stringify(health)).not.toContain('someoneelse99')
  })
})

describe('page cursors', () => {
  const seed = (rig: Rig, count: number) => Array.from({ length: count }, (_, i) => rig.fake.seedOrder({ updatedAt: rig.fake.clock.now().getTime() - (count + 5 - i) * 60_000 }))
  async function walkOrders(rig: Rig, limit: number, max = 12) {
    const ids: string[] = []
    const cursors: string[] = []
    let cursor: string | null = null
    for (let i = 0; i < max; i += 1) {
      const page = value(await call(rig, 'orders.list', { page: { cursor, limit } })) as { items: { externalOrderId: string }[]; nextCursor: string | null }
      ids.push(...page.items.map((o) => o.externalOrderId))
      if (page.nextCursor === null) return { ids, cursors, done: true }
      cursors.push(page.nextCursor)
      cursor = page.nextCursor
    }
    return { ids, cursors, done: false }
  }

  it('orders: 3 pages follow to the end in order with no duplicate and no skipped order; a full last page costs one empty page, then stops', async () => {
    const rig = makeRig()
    const ids = seed(rig, 6)
    const walked = await walkOrders(rig, 3)
    expect(walked).toMatchObject({ done: true, ids })
    expect(only(rig, ORDERS).map((r) => [r.query.limit, r.query.offset])).toEqual([['3', '0'], ['3', '3'], ['3', '6']])
    expect(walked.cursors.map((c) => Number(/^o(\d+)\./.exec(c)![1]))).toEqual([3, 6]) // strictly advancing offsets
  })

  it('orders: a short page ends the walk when the total is reached, and eBay answering fewer than asked (but not the total) is followed on', async () => {
    const rig = makeRig()
    const ids = seed(rig, 5)
    const walked = await walkOrders(rig, 6)
    expect(walked).toMatchObject({ done: true, ids })
    expect(only(rig, ORDERS)).toHaveLength(1) // 5 answered for 6 asked: a short page is the last

    const short = makeRig()
    const shortIds = seed(short, 5)
    short.fake.shortPages(2) // eBay answers 2 at a time though 5 were asked for
    const w = await walkOrders(short, 5)
    expect(w).toMatchObject({ done: true, ids: shortIds })
    expect(only(short, ORDERS).map((r) => r.query.offset)).toEqual(['0', '2', '4'])
  })

  it('orders: a duplicate delivery from eBay skips no order (the caller dedups by externalOrderId)', async () => {
    const rig = makeRig()
    const ids = seed(rig, 4)
    rig.fake.duplicateOrders(true)
    const walked = await walkOrders(rig, 200)
    expect(new Set(walked.ids)).toEqual(new Set(ids))
    expect(walked.ids.length).toBeGreaterThan(ids.length)
  })

  it('orders: a source that never ends yields strictly advancing cursors (no cursor is ever repeated), and a malformed cursor is refused with no request', async () => {
    const holder: { rig?: Rig } = {}
    const rig: Rig = makeRig({
      adapter: {
        // every /order request is answered with the same full page of 3, whatever the offset
        fetch: async (url, init) => {
          if (!ORDERS.test(new URL(url).pathname)) return holder.rig!.fake.fetch(url, init)
          const base = await holder.rig!.fake.fetch(url.replace(/offset=\d+/, 'offset=0'), init)
          return base
        },
      },
    })
    holder.rig = rig
    seed(rig, 3)
    const walked = await walkOrders(rig, 3, 5)
    expect(walked.done).toBe(false) // the caller must bound a walk: the adapter reports what eBay says
    expect(new Set(walked.cursors).size).toBe(walked.cursors.length)
    const offsets = walked.cursors.map((c) => Number(/^o(\d+)\./.exec(c)![1]))
    expect(offsets).toEqual([3, 6, 9, 12, 15])

    const clean = makeRig()
    for (const cursor of ['abc', 'o-1.100', 'o1', '3', 'o3.', 'o1.2.3', '']) {
      expect(errorOf(await call(clean, 'orders.list', { page: { cursor } })), cursor).toMatchObject({ code: 'validation_rejected' })
    }
    expect(clean.fake.requests).toEqual([])
  })

  it('orders: the 700-day clamp is exact at the boundary and the window upper bound stays frozen across pages', async () => {
    const rig = makeRig()
    const until = Math.floor(rig.fake.clock.now().getTime() / 1000) * 1000
    value(await call(rig, 'orders.list', { updatedSince: iso(until - 700 * day) })) // exactly the horizon: not clamped further
    value(await call(rig, 'orders.list', { updatedSince: iso(until - 700 * day - 1000) })) // one second past it: clamped to the horizon
    value(await call(rig, 'orders.list', { updatedSince: iso(until - 700 * day + 1000) })) // inside: kept
    const from = (r: { query: Record<string, string> }) => /\[(.+?)\.\./.exec(r.query.filter!)![1]
    const [exact, past, inside] = only(rig, ORDERS).map(from)
    expect(exact).toBe(iso(until - 700 * day))
    expect(past).toBe(iso(until - 700 * day))
    expect(inside).toBe(iso(until - 700 * day + 1000))

    seed(rig, 4)
    const first = value(await call(rig, 'orders.list', { page: { limit: 2 }, updatedSince: iso(until - 800 * day) })) as { nextCursor: string }
    rig.fake.clock.advance(3600)
    value(await call(rig, 'orders.list', { page: { cursor: first.nextCursor, limit: 2 }, updatedSince: iso(until - 800 * day) }))
    const [a, b] = only(rig, ORDERS).slice(-2).map((r) => r.query.filter)
    expect(a).toBe(b) // same window on page 2 although an hour passed
  })

  it('listings: 3 pages (items with an offer) follow to the end with no duplicate and no skip, then the walk stops on the empty page', async () => {
    const rig = makeRig()
    const made: string[] = []
    for (let i = 0; i < 6; i += 1) {
      const draft = draftOf()
      value(await call(rig, 'listing.create', { idempotencyKey: key(), draft, publish: true }))
      made.push(draft.sku)
    }
    const seen: string[] = []
    const cursors: (string | null)[] = []
    let cursor: string | null = null
    for (let i = 0; i < 8; i += 1) {
      const page = value(await call(rig, 'listing.list', { page: { cursor, limit: 2 } })) as { items: RemoteListing[]; nextCursor: string | null }
      seen.push(...page.items.map((l) => l.ref.listingId))
      cursors.push(page.nextCursor)
      if (page.nextCursor === null) break
      cursor = page.nextCursor
    }
    expect(seen.sort()).toEqual([...made].sort())
    expect(new Set(seen).size).toBe(seen.length)
    expect(cursors).toEqual(['1', '2', '3', null]) // page numbers, strictly advancing; the 4th page was empty
    expect(only(rig, ITEMS).map((r) => r.query.offset)).toEqual(['0', '1', '2', '3'])
  })

  it('listings: a malformed cursor is refused with no request', async () => {
    const rig = makeRig()
    for (const cursor of ['x', '-1', '1.5', '1234567']) {
      expect(errorOf(await call(rig, 'listing.list', { page: { cursor } })), cursor).toMatchObject({ code: 'validation_rejected' })
    }
    expect(rig.fake.requests).toEqual([])
  })
})

describe('ambiguous create recovery', () => {
  const offerPosts = (rig: Rig) => only(rig, /^\/sell\/inventory\/v1\/offer$/, 'POST')

  it('a lost answer to the LAST write (publish) is recovered by reading the offers of the SKU: nothing is created twice, nothing is deleted', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /\/offer\/\d+\/publish$/, kind: 'timeout_after_write' })
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true }))).toMatchObject({ code: 'timeout_after_write', outcomeUnknown: true, retryable: false })
    expect(rig.fake.offer(draft.sku)!.status).toBe('PUBLISHED') // the write applied
    const retry = value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })) as { listing: RemoteListing; replayed: boolean }
    expect(retry.replayed).toBe(true)
    expect(retry.listing.state).toBe('active')
    expect(offerPosts(rig)).toHaveLength(1) // one createOffer over both calls
    expect(only(rig, /\/publish$/, 'POST')).toHaveLength(1) // only the lost one: the retry finds the offer already published and replays
    expect(rig.fake.items()).toHaveLength(1)
    expect(rig.fake.offers()).toHaveLength(1)
    expect(rig.fake.deleteCalls()).toEqual([])
  })

  it('a lost answer to the offer write is recovered: the retry reads GET /offer?sku= and publishes the offer it finds instead of creating a second', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /^\/sell\/inventory\/v1\/offer$/, kind: 'timeout_after_write' })
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })).code).toBe('timeout_after_write')
    const from = rig.fake.requests.length
    value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true }))
    const retried = rig.fake.requests.slice(from)
    expect(retried.some((r) => r.method === 'GET' && r.path === '/sell/inventory/v1/offer' && r.query.sku === draft.sku)).toBe(true)
    expect(retried.filter((r) => r.method === 'POST' && r.path === '/sell/inventory/v1/offer')).toHaveLength(0)
    expect(offerPosts(rig)).toHaveLength(1)
    expect(rig.fake.offers()).toHaveLength(1)
    expect(rig.fake.deleteCalls()).toEqual([])
  })

  it('a 502 after nothing was applied has an unknown outcome and the same-key retry still ends with one item and one offer', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /^\/sell\/inventory\/v1\/offer$/, kind: 'status', status: 502 })
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true }))).toMatchObject({ code: 'internal', outcomeUnknown: true, retryable: false })
    value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true }))
    expect(rig.fake.items()).toHaveLength(1)
    expect(rig.fake.offers()).toHaveLength(1)
    expect(rig.fake.offer(draft.sku)!.status).toBe('PUBLISHED')
    expect(rig.fake.deleteCalls()).toEqual([])
  })

  it('an offer that is not provably ours is a duplicate carrying the existing id and is never adopted, on a first attempt and after a lost answer', async () => {
    const first = makeRig()
    const sku = `FOREIGN-${(n += 1)}`
    first.fake.seedOffer({ sku, title: 'Made on eBay itself' })
    expect(errorOf(await call(first, 'listing.create', { idempotencyKey: key(), draft: draftOf({ sku }), publish: true }))).toMatchObject({ code: 'duplicate', existingRemoteId: sku, retryable: false, outcomeUnknown: false })
    expect(sellerWrites(first)).toEqual([])
    expect(first.fake.item(sku)!.product.title).toBe('Made on eBay itself')

    // the answer to our item write is lost; before the retry the owner lists the same SKU on eBay
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'PUT', path: /\/inventory_item\//, kind: 'timeout_after_write' })
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })).code).toBe('timeout_after_write')
    rig.fake.seedOffer({ sku: draft.sku, title: 'Owner listed this meanwhile' })
    const from = rig.fake.requests.length
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true }))).toMatchObject({ code: 'duplicate', existingRemoteId: draft.sku })
    expect(rig.fake.requests.slice(from).filter((r) => r.method !== 'GET' && /^\/sell\//.test(r.path))).toEqual([])
    expect(rig.fake.offers()).toHaveLength(1)
    expect(rig.fake.offers()[0]!.listing?.listingStatus).toBe('ACTIVE')
    expect(rig.fake.deleteCalls()).toEqual([])
  })

  it('a failed read of the offers during recovery is a retryable unavailable with a known outcome and writes nothing; the next retry then succeeds', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /\/offer\/\d+\/publish$/, kind: 'timeout_after_write' })
    value(await call(rig, 'auth.health', {}))
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })).code).toBe('timeout_after_write')
    for (const status of [503, 500]) {
      rig.fake.fault({ method: 'GET', path: /^\/sell\/inventory\/v1\/(offer|inventory_item\/[^/]+)$/, kind: 'status', status })
      const from = rig.fake.requests.length
      expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })), String(status)).toMatchObject({ code: 'unavailable', retryable: true, outcomeUnknown: false })
      expect(rig.fake.requests.slice(from).filter((r) => r.method !== 'GET' && /^\/sell\//.test(r.path))).toEqual([])
    }
    const done = value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })) as { listing: RemoteListing }
    expect(done.listing.state).toBe('active')
    expect(rig.fake.offers()).toHaveLength(1)
    expect(rig.fake.deleteCalls()).toEqual([])
  })

  it('no DELETE is ever sent across a whole create, update, end and relist lifecycle, including the recovery paths above', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const created = value(await call(rig, 'listing.create', { idempotencyKey: key(), draft, publish: true })) as { listing: RemoteListing }
    const ended = value(await call(rig, 'listing.end', { idempotencyKey: key(), ref: created.listing.ref, expectedRemoteRevision: created.listing.remoteRevision, reason: 'owner_request' })) as { listing: RemoteListing }
    value(await call(rig, 'listing.relist', { idempotencyKey: key(), ref: ended.listing.ref, expectedRemoteRevision: ended.listing.remoteRevision }))
    expect(rig.fake.requests.filter((r) => r.method === 'DELETE')).toEqual([])
    expect(rig.fake.deleteCalls()).toEqual([])
    expect(rig.fake.offers()).toHaveLength(1)
  })
})

describe('leak scan (fixtures are contract-derived, not recorded)', () => {
  const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/
  // Made-up secrets only: the fake's own keysets and the tokens it mints.
  async function battery() {
    const out: unknown[] = []
    const keep = <T>(r: Result<T>): Result<T> => (out.push(r), r)
    const secrets: string[] = []
    const logged: string[] = []
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(' ')))

    const rig = makeRig()
    secrets.push(...rig.vault.secrets().flatMap((s) => [s.accessToken, s.refreshToken ?? '']), rig.fake.keysets.production!.clientSecret, btoa(`${rig.fake.keysets.production!.clientId}:${rig.fake.keysets.production!.clientSecret}`))
    // orders with every decoy the real payload would carry
    rig.fake.seedOrder({ username: 'decoy_username', country: 'FI' })
    keep(await call(rig, 'orders.list', {}))
    keep(await call(rig, 'orders.list', { page: { cursor: 'bad' } }))
    // listings, recovery, duplicate
    const draft = draftOf()
    keep(await call(rig, 'listing.create', { idempotencyKey: key(), draft, publish: true }))
    rig.fake.seedOffer({ sku: 'LEAKFOREIGN1', title: 'Foreign item' })
    keep(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf({ sku: 'LEAKFOREIGN1' }), publish: true }))
    keep(await call(rig, 'listing.list', {}))
    keep(await call(rig, 'taxonomy.search_categories', { query: 'mug' }))
    keep(await call(rig, 'auth.health', {}))
    // rate limit with provider text, refusal with provider text, lost answer, token failure
    rig.fake.fault({ method: 'GET', path: ORDERS, kind: 'status', status: 429, retryAfter: 3, text: 'decoy.buyer@example.com 1 Decoy Street' })
    keep(await call(rig, 'orders.list', {}))
    rig.fake.fault({ method: 'PUT', path: /\/inventory_item\//, kind: 'status', status: 400, text: 'Decoyville 99999-DECOY +358 40 0000000' })
    keep(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))
    rig.fake.fault({ method: 'PUT', path: /\/inventory_item\//, kind: 'timeout_after_write' })
    keep(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))
    rig.fake.fault({ method: 'POST', path: new RegExp(`^${EBAY_TOKEN_PATH}$`), kind: 'status', status: 400, text: `refresh ${secrets[1]} revoked` })
    keep(await call(rig, 'auth.refresh', {}))
    rig.fake.revokeTokens()
    keep(await call(rig, 'orders.list', {}))
    return { out, secrets: secrets.filter((s) => s.length > 0), logged }
  }

  it('no result, error message/detail or log line holds a token, the client secret, an e-mail or a buyer name, username or address', async () => {
    const { out, secrets, logged } = await battery()
    const text = JSON.stringify(out)
    expect(out).toHaveLength(12)
    expect(secrets.length).toBeGreaterThanOrEqual(4)
    for (const s of secrets) expect(text, 'a secret reached a result').not.toContain(s)
    for (const d of [...FAKE_BUYER_DECOYS, 'decoy_username', 'decoy.buyer@example.com']) expect(text, `decoy ${d}`).not.toContain(d)
    expect(text).not.toMatch(EMAIL)
    // every error carries only the fixed vocabulary: a short fixed message and a provider code of the form http_NNN / a snake_case word
    for (const r of out as Result<unknown>[]) {
      if (r.ok) continue
      expect(r.error.message.length).toBeLessThanOrEqual(200)
      expect(r.error.providerCode ?? 'x').toMatch(/^[a-z][a-z0-9_]*$/)
      for (const issue of r.error.issues ?? []) expect(issue.message).not.toMatch(EMAIL)
    }
    // the adapter has no logger: nothing was written to the console either
    expect(logged).toEqual([])
    // the buyer is only ever the hash
    const orders = out.find((r) => (r as Result<any>).ok && Array.isArray((r as any).value?.items) && (r as any).value.items[0]?.buyer) as Result<any>
    expect(orders.ok && orders.value.items[0].buyer).toMatchObject({ countryCode: 'FI', ref: expect.stringMatching(/^b[0-9a-f]{16}$/) })
  })

  it('the static fixtures the fake serves (categories, aspects, policies, locations) hold no e-mail, no buyer data and no secret', () => {
    const text = JSON.stringify([FAKE_CATEGORIES, FAKE_ASPECTS, FAKE_PAYMENT_POLICIES, FAKE_FULFILLMENT_POLICIES, FAKE_RETURN_POLICIES, FAKE_LOCATIONS])
    expect(text).not.toMatch(EMAIL)
    for (const d of FAKE_BUYER_DECOYS) expect(text).not.toContain(d)
    expect(text).not.toMatch(/secret|token|password/i)
  })

  it('the buyer decoys the fake puts in its raw orders never reach reconcile.orders or an order read by id either', async () => {
    const rig = makeRig()
    const id = rig.fake.seedOrder({ username: 'decoy_username' })
    const text = JSON.stringify([await call(rig, 'orders.get', { externalOrderId: id }), await call(rig, 'reconcile.orders', { externalOrderIds: [id] })])
    expect(text).toContain(id)
    for (const d of [...FAKE_BUYER_DECOYS, 'decoy_username']) expect(text).not.toContain(d)
    expect(text).not.toMatch(EMAIL)
  })
})

describe('webhook replay and authenticity', () => {
  // Not applicable: neither polling nor the contract has a push path. The eBay account-deletion endpoint was dropped by owner decision #170, so there is no
  // inbound request to authenticate or replay-protect. If a webhook is ever added, this test must fail and be replaced by real replay/signature tests.
  it('declares no webhook topic and exposes no verifyEvent', () => {
    const rig = makeRig()
    for (const env of [['sandbox'], ['production'], ['sandbox', 'production']] as const) expect(ebayManifest(env).orders.webhookTopics).toEqual([])
    expect(ebayManifest(['sandbox']).orders.polling).toBe(true)
    const names = new Set<string>()
    for (let o: object | null = rig.adapter; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) names.add(k)
    for (const k of ['verifyEvent', 'handleEvent']) {
      expect(k in rig.adapter).toBe(false)
      expect(names.has(k)).toBe(false)
    }
    expect([...names].filter((k) => /webhook|event|notification/i.test(k))).toEqual([])
  })
})
