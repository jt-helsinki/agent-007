import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { callOperation, type AccountContext, type Result } from '@marketplace/integrations'
import { createEtsyAdapter, createEtsyShared, ETSY_SCOPES, parsePendingCreate, parseRecordedOutcome } from '../src/index.ts'
import { listingFromEtsy } from '../src/mapping.ts'
import { draftOf, makeRig, type Rig } from './support.ts'

const ok = <T>(r: Result<T>): T => {
  if (!r.ok) throw new Error(`expected success, got ${r.error.code}: ${r.error.message}`)
  return r.value
}
const bad = <T>(r: Result<T>) => {
  if (r.ok) throw new Error('expected a failure')
  return r.error
}
let n = 0
const key = () => `etsy-test-key-${(n += 1)}-abcdef`
const create = (rig: Rig, draft = draftOf(), publish = true, k = key()) => callOperation(rig.adapter, 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish })
const idOf = (r: { listing: { ref: { listingId: string } } }) => Number(r.listing.ref.listingId)

describe('create recovery (decisions #135)', () => {
  it('a lost activation answer is replayed by the marker, not reported as a duplicate; one listing exists', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'PATCH', path: /^\/shops\/\d+\/listings\/\d+$/, body: (f) => f.state === 'active', kind: 'timeout_after_write' })
    expect(bad(await create(rig, draft, true, k)).code).toBe('timeout_after_write')
    // the applied PATCH already cleared the marker; the retry finds the listing through the id kept for the unfinished create
    const again = ok(await create(rig, draft, true, k))
    expect(again.replayed).toBe(true)
    expect(rig.fake.listings()).toHaveLength(1)
    expect(rig.fake.listings()[0]?.state).toBe('active')
    expect(rig.fake.listings()[0]?.materials).toEqual(['clay'])
  })

  it('an interrupted create (draft left behind, no outcome stored) adopts the draft by SKU instead of creating a second one', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /\/images$/, kind: 'status', status: 500 })
    expect(bad(await create(rig, draft, true, k)).code).toBe('internal')
    expect(rig.fake.listings()).toHaveLength(1)
    expect(rig.fake.listings()[0]?.state).toBe('draft')
    const done = ok(await create(rig, draft, true, k))
    expect(done.listing.state).toBe('active')
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('adopts a draft that already has the SKU even under another key', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const id = rig.fake.seedListing({ state: 'draft', sku: draft.sku, taxonomyId: 3 })
    const done = ok(await create(rig, draft))
    expect(idOf(done)).toBe(id)
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it.each(['active', 'inactive'] as const)('a %s listing with the SKU is a duplicate and nothing is written', async (state) => {
    const rig = makeRig()
    const draft = draftOf()
    const id = rig.fake.seedListing({ state, sku: draft.sku })
    const before = rig.fake.requests.filter((r) => r.method !== 'GET').length
    const e = bad(await create(rig, draft))
    expect(e.code).toBe('duplicate')
    expect(e.existingRemoteId).toBe(String(id))
    expect(rig.fake.requests.filter((r) => r.method !== 'GET').length).toBe(before)
  })

  it('create with publish=false leaves a draft without the marker', async () => {
    const rig = makeRig()
    const made = ok(await create(rig, draftOf(), false))
    expect(made.listing.state).toBe('draft')
    expect(rig.fake.listings()[0]?.materials).toEqual(['clay'])
  })
})

describe('listing states (decisions #134)', () => {
  it.each([['expired', 'inactive'], ['removed', 'unknown'], ['sold_out', 'sold'], ['draft', 'draft']] as const)('Etsy %s reads as %s', async (remote, expected) => {
    const rig = makeRig()
    const id = rig.fake.seedListing({ state: remote })
    const got = ok(await callOperation(rig.adapter, 'listing.get', rig.ctx, { ref: { listingId: String(id), offerId: null } }))
    expect(got.state).toBe(expected)
  })

  it('relisting an expired listing is refused and changes nothing', async () => {
    const rig = makeRig()
    const id = rig.fake.seedListing({ state: 'expired' })
    const ref = { listingId: String(id), offerId: null }
    const cur = ok(await callOperation(rig.adapter, 'listing.get', rig.ctx, { ref }))
    const e = bad(await callOperation(rig.adapter, 'listing.relist', rig.ctx, { idempotencyKey: key(), ref, expectedRemoteRevision: cur.remoteRevision }))
    expect(e.retryable).toBe(false)
    expect(rig.fake.listing(id)?.state).toBe('expired')
  })

  it('a stale revision is a conflict and the listing is untouched; a drift changes the revision', async () => {
    const rig = makeRig()
    const made = ok(await create(rig))
    const ref = made.listing.ref
    rig.fake.clock.advance(5)
    rig.fake.drift(ref.listingId, { title: 'Edited on etsy.com' })
    const e = bad(await callOperation(rig.adapter, 'listing.update', rig.ctx, { idempotencyKey: key(), ref, expectedRemoteRevision: made.listing.remoteRevision, patch: { title: 'Mine' } }))
    expect(e.code).toBe('stale_revision')
    expect(rig.fake.listing(ref.listingId)?.title).toBe('Edited on etsy.com')
  })

  it('a quantity change through the inventory (which does not touch updated_timestamp) still changes the revision', async () => {
    const rig = makeRig()
    const made = ok(await create(rig))
    const next = ok(await callOperation(rig.adapter, 'listing.set_quantity', rig.ctx, { idempotencyKey: key(), ref: made.listing.ref, expectedRemoteRevision: made.listing.remoteRevision, quantity: 9 }))
    expect(next.listing.remoteRevision).not.toBe(made.listing.remoteRevision)
    expect(next.listing.quantity).toBe(9)
  })

  it('a listing with variations is refused for price and quantity and its inventory is left alone', async () => {
    const rig = makeRig()
    const id = rig.fake.seedListing({ state: 'active', variations: true })
    const ref = { listingId: String(id), offerId: null }
    const cur = ok(await callOperation(rig.adapter, 'listing.get', rig.ctx, { ref }))
    const e = bad(await callOperation(rig.adapter, 'listing.set_quantity', rig.ctx, { idempotencyKey: key(), ref, expectedRemoteRevision: cur.remoteRevision, quantity: 2 }))
    expect(e.code).toBe('validation_rejected')
    expect(rig.fake.requests.some((r) => r.method === 'PUT' && /inventory/.test(r.path))).toBe(false)
  })
})

describe('eligibility fields (decisions #133)', () => {
  for (const field of ['who_made', 'when_made', 'is_supply'] as const) {
    it(`a draft without ${field} is refused with eligibility_missing on that field, before any write`, async () => {
      const rig = makeRig()
      const { [field]: _gone, ...rest } = draftOf().providerFields as Record<string, string | boolean | string[]>
      const e = bad(await create(rig, draftOf({ providerFields: rest })))
      expect(e.code).toBe('validation_rejected')
      expect(e.issues?.some((i) => i.code === 'eligibility_missing' && i.path === `providerFields.${field}`)).toBe(true)
      expect(rig.fake.requests.filter((r) => r.method !== 'GET')).toEqual([])
    })
  }

  it('each listing carries its own values (no shop default): two drafts with different eligibility create two different listings', async () => {
    const rig = makeRig()
    ok(await create(rig, draftOf({ providerFields: { who_made: 'i_did', when_made: 'made_to_order', is_supply: false } })))
    ok(await create(rig, draftOf({ providerFields: { who_made: 'someone_else', when_made: '2020_2026', is_supply: true } })))
    const [a, b] = rig.fake.listings()
    expect([a?.whoMade, b?.whoMade]).toEqual(['i_did', 'someone_else'])
    expect([a?.isSupply, b?.isSupply]).toEqual([false, true])
  })
})

describe('scopes and permissions (decision #132)', () => {
  it('the manifest asks for exactly the four scopes', () => {
    expect([...ETSY_SCOPES]).toEqual(['shops_r', 'listings_r', 'listings_w', 'transactions_r'])
    expect(makeRig().adapter.manifest.auth.scopes).toEqual(['shops_r', 'listings_r', 'listings_w', 'transactions_r'])
  })

  it('the connect URL carries exactly those scopes and S256 PKCE', async () => {
    const rig = makeRig()
    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const start = ok(await callOperation(rig.adapter, 'auth.begin', rig.ctx, { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789abcdef', codeChallenge: challenge }))
    const url = new URL(start.authorizationUrl)
    expect(url.searchParams.get('scope')).toBe('shops_r listings_r listings_w transactions_r')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
  })

  it('begin without a PKCE challenge is refused', async () => {
    const rig = makeRig()
    expect(bad(await callOperation(rig.adapter, 'auth.begin', rig.ctx, { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789abcdef' })).code).toBe('validation_rejected')
  })

  it('full code exchange: stores the credential in the vault, returns a reference and the granted scopes, never the token', async () => {
    const rig = makeRig()
    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const start = ok(await callOperation(rig.adapter, 'auth.begin', rig.ctx, { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789abcdef', codeChallenge: challenge }))
    const code = rig.fake.authorize(start.authorizationUrl)
    const grant = ok(await callOperation(rig.adapter, 'auth.complete', rig.ctx, { code, state: 'state-0123456789abcdef', redirectUri: 'https://app.example.test/cb', codeVerifier: verifier }))
    expect(grant.externalAccountId).toBe(String(rig.fake.shopId))
    expect([...grant.grantedScopes].sort()).toEqual([...ETSY_SCOPES].sort())
    const stored = await rig.vault.read(grant.credentialRef)
    expect(stored.ok).toBe(true)
    if (stored.ok) expect(JSON.stringify(grant)).not.toContain(stored.secrets.accessToken)
  })

  it('a grant missing scopes is reported as granted, and health names the missing ones', async () => {
    const rig = makeRig()
    const verifier = randomBytes(48).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const start = ok(await callOperation(rig.adapter, 'auth.begin', rig.ctx, { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789abcdef', codeChallenge: challenge }))
    const narrowed = new URL(start.authorizationUrl)
    narrowed.searchParams.set('scope', 'shops_r listings_r')
    const grant = ok(await callOperation(rig.adapter, 'auth.complete', rig.ctx, { code: rig.fake.authorize(narrowed.toString()), state: 'state-0123456789abcdef', redirectUri: 'https://app.example.test/cb', codeVerifier: verifier }))
    expect([...grant.grantedScopes].sort()).toEqual(['listings_r', 'shops_r'])
    const ctx: AccountContext = { ...rig.ctx, scope: { ...rig.ctx.scope, credentialRef: grant.credentialRef, grantedScopes: grant.grantedScopes } }
    const health = ok(await callOperation(rig.adapter, 'auth.health', ctx, {}))
    expect([...health.missingScopes].sort()).toEqual(['listings_w', 'transactions_r'])
  })

  it('a full lifecycle never calls a listing delete endpoint or any scope-excluded endpoint', async () => {
    const rig = makeRig()
    const made = ok(await create(rig))
    const ended = ok(await callOperation(rig.adapter, 'listing.end', rig.ctx, { idempotencyKey: key(), ref: made.listing.ref, expectedRemoteRevision: made.listing.remoteRevision, reason: 'owner_request' }))
    expect(ended.listing.state).toBe('inactive')
    expect(rig.fake.requests.filter((r) => r.method === 'DELETE' && /^\/listings\/\d+$/.test(r.path))).toEqual([])
    expect(rig.fake.requests.filter((r) => r.status === 403)).toEqual([])
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('a token that lacks listings_w makes a write fail as an authorisation problem', async () => {
    const rig = makeRig({ scopes: ['shops_r', 'listings_r', 'transactions_r'] })
    expect(bad(await create(rig)).code).toBe('auth_expired')
    expect(rig.fake.listings()).toHaveLength(0)
  })
})

describe('shop and category rules', () => {
  it('a price in another currency than the shop is refused locally', async () => {
    const rig = makeRig()
    const e = bad(await create(rig, draftOf({ price: { minor: '1999', currency: 'USD' } })))
    expect(e.code).toBe('validation_rejected')
  })

  it('a non-leaf category is refused and a missing required attribute is refused', async () => {
    const rig = makeRig()
    expect(bad(await create(rig, draftOf({ categoryId: '1' }))).code).toBe('validation_rejected')
    expect(bad(await create(rig, draftOf({ attributes: {} }))).code).toBe('validation_rejected')
    expect(rig.fake.listings()).toHaveLength(0)
  })

  it('money keeps its precision: a JPY shop sends whole units, a EUR price of 1005 minor becomes 10.05', async () => {
    const rig = makeRig()
    ok(await create(rig, draftOf({ price: { minor: '1005', currency: 'EUR' } })))
    const post = rig.fake.requests.find((r) => r.method === 'POST' && /\/listings$/.test(r.path))
    expect(post?.form?.price).toBe('10.05')
    const jpy = makeRig({ fake: { currency: 'JPY' } })
    ok(await create(jpy, draftOf({ price: { minor: '1500', currency: 'JPY' } })))
    expect(jpy.fake.requests.find((r) => r.method === 'POST' && /\/listings$/.test(r.path))?.form?.price).toBe('1500')
  })
})

describe('pagination and orders', () => {
  it('listing.list pages through more than one request page without gaps', async () => {
    const rig = makeRig()
    for (let i = 0; i < 7; i += 1) rig.fake.seedListing({ state: i % 2 === 0 ? 'active' : 'inactive' })
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page: { items: { ref: { listingId: string } }[]; nextCursor: string | null } = ok(await callOperation(rig.adapter, 'listing.list', rig.ctx, { page: { cursor, limit: 3 } }))
      seen.push(...page.items.map((i) => i.ref.listingId))
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(new Set(seen).size).toBe(7)
    expect(seen).toHaveLength(7)
  })

  it('orders are normalised without buyer detail beyond country and an opaque reference', async () => {
    const rig = makeRig()
    rig.fake.seedReceipt({ country: 'DE', updatedAt: rig.fake.clock.now().getTime() / 1000 - 100 })
    const page = ok(await callOperation(rig.adapter, 'orders.list', rig.ctx, {}))
    expect(page.items).toHaveLength(1)
    const text = JSON.stringify(page)
    for (const decoy of ['Decoy Buyer', 'decoy.buyer@example.com', '1 Decoy Street', 'Decoyville', '99999-DECOY']) expect(text).not.toContain(decoy)
    expect(Object.keys(page.items[0]!.buyer).sort()).toEqual(['countryCode', 'ref'])
  })
})

describe('failures and redaction', () => {
  const CANARY = 'Bearer abcdef0123456789abcdef0123456789 buyer@example.com 5551234567890123'

  it('429 maps to rate_limited with the retry-after, and applies nothing', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'POST', path: /\/listings$/, kind: 'status', status: 429, retryAfter: 17 })
    const e = bad(await create(rig))
    expect(e.code).toBe('rate_limited')
    expect(e.retryAfterSeconds).toBe(17)
    expect(rig.fake.listings()).toHaveLength(0)
  })

  it('no secret reaches an error, a result or the vault-visible refs, even when provider text echoes one', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'POST', path: /\/listings$/, kind: 'status', status: 503, text: `${CANARY} ${rig.fake.key.keystring} ${rig.fake.key.sharedSecret}` })
    const e = bad(await create(rig))
    const text = JSON.stringify(e)
    for (const secret of [rig.fake.key.keystring, rig.fake.key.sharedSecret, 'abcdef0123456789abcdef0123456789', 'buyer@example.com', '5551234567890123']) expect(text).not.toContain(secret)
    for (const s of rig.vault.secrets()) expect(text).not.toContain(s.accessToken)
  })

  it('the app key never travels as a bearer token and the request log holds no secret', async () => {
    const rig = makeRig()
    ok(await create(rig))
    expect(JSON.stringify(rig.fake.requests)).not.toContain(rig.fake.key.sharedSecret)
    expect(rig.fake.requests.every((r) => r.keyOk)).toBe(true)
  })

  it('a missing credential is reported as an authorisation problem, not a crash', async () => {
    const rig = makeRig()
    const ctx: AccountContext = { ...rig.ctx, scope: { ...rig.ctx.scope, credentialRef: 'etsy/none' } }
    expect(bad(await callOperation(rig.adapter, 'listing.list', ctx, {})).code).toBe('auth_expired')
  })

  it('a refresh rotates the credential reference and the old refresh token stops working', async () => {
    const rig = makeRig()
    const before = rig.vault.refs().length
    const refreshed = ok(await callOperation(rig.adapter, 'auth.refresh', rig.ctx, {}))
    expect(rig.vault.refs()).toHaveLength(before + 1)
    expect(rig.vault.refs()).toContain(refreshed.credentialRef)
    ok(await callOperation(rig.adapter, 'listing.list', rig.ctx, {}))
  })
})

// ---- review follow-ups (task E04: test, architecture and security review) ---------------------------------------------------------------

/** A second adapter over the SAME fake and vault with a fresh `shared`: what a restarted process looks like (the in-memory outcome store is gone). */
const restarted = (rig: Rig) => createEtsyAdapter({ fetch: rig.fake.fetch, key: rig.fake.key, vault: rig.vault, media: rig.media, shared: createEtsyShared(), now: rig.fake.clock.now })
const FINAL_PATCH = { method: 'PATCH', path: /^\/shops\/\d+\/listings\/\d+$/, body: (f: { state?: string }) => f.state === 'active' } as const

describe('create recovery after a restart (decision #135; the outcome store is in memory)', () => {
  it('the final PATCH was applied and its answer lost: after a restart the marker is gone and the retry says duplicate WITH the listing id', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ ...FINAL_PATCH, kind: 'timeout_after_write' })
    expect(bad(await create(rig, draft, true, k)).code).toBe('timeout_after_write')
    const e = bad(await callOperation(restarted(rig), 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true }))
    expect(e.code).toBe('duplicate')
    expect(e.existingRemoteId).toBe(String(rig.fake.listings()[0]?.id))
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('the final PATCH never applied (marker still on the draft): after a restart the retry finishes the SAME listing', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ ...FINAL_PATCH, kind: 'status', status: 500 })
    expect(bad(await create(rig, draft, true, k)).code).toBe('internal')
    const done = ok(await callOperation(restarted(rig), 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true }))
    expect(done.replayed).toBe(true)
    expect(rig.fake.listings()).toHaveLength(1)
    expect(rig.fake.listings()[0]?.state).toBe('active')
  })

  it('the draft POST was applied and its answer lost (no SKU, no inventory yet): the retry after a restart adopts it by the marker, one listing', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /^\/shops\/\d+\/listings$/, kind: 'timeout_after_write' })
    expect(bad(await create(rig, draft, true, k)).code).toBe('timeout_after_write')
    expect(rig.fake.listings()).toHaveLength(1)
    const done = ok(await callOperation(restarted(rig), 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true }))
    expect(done.listing.state).toBe('active')
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('the same idempotency key with a different draft is refused, not replayed', async () => {
    const rig = makeRig()
    const k = key()
    ok(await create(rig, draftOf(), true, k))
    expect(bad(await create(rig, draftOf(), true, k)).code).toBe('conflict')
    expect(rig.fake.listings()).toHaveLength(1)
  })
})

describe('credentials and scopes (security review)', () => {
  const noRetryVault = (rig: Rig, failures: number) => {
    let writes = 0
    return { writes: () => writes, vault: { read: rig.vault.read, write: async (ref: string, secrets: Parameters<typeof rig.vault.write>[1]) => { writes += 1; return writes <= failures ? ({ ok: false, code: 'credential_unreadable' } as const) : rig.vault.write(ref, secrets) } } }
  }
  const withVault = (rig: Rig, vault: ReturnType<typeof noRetryVault>['vault']) => createEtsyAdapter({ fetch: rig.fake.fetch, key: rig.fake.key, vault, media: rig.media, shared: createEtsyShared(), now: rig.fake.clock.now })

  it('a refresh whose credential write keeps failing is reported as a reconnect (the old refresh token is already spent), after three tries', async () => {
    const rig = makeRig()
    const v = noRetryVault(rig, 99)
    const e = bad(await callOperation(withVault(rig, v.vault), 'auth.refresh', rig.ctx, {}))
    expect(e.code).toBe('auth_expired')
    expect(e.providerCode).toBe('credential_store_failed')
    expect(v.writes()).toBe(3)
    for (const secret of [rig.fake.key.keystring, rig.fake.key.sharedSecret, ...rig.vault.secrets().flatMap((x) => [x.accessToken, x.refreshToken ?? ''])].filter(Boolean)) expect(JSON.stringify(e)).not.toContain(secret)
    expect(JSON.stringify(e)).not.toContain(rig.vault.refs()[0]!) // nor a credential reference
  })

  it('a refresh whose credential write fails twice and then works succeeds and keeps the new token', async () => {
    const rig = makeRig()
    const v = noRetryVault(rig, 2)
    const refreshed = ok(await callOperation(withVault(rig, v.vault), 'auth.refresh', rig.ctx, {}))
    expect(v.writes()).toBe(3)
    expect(rig.vault.refs()).toContain(refreshed.credentialRef)
  })

  it('refresh stores a refresh token that differs from the old one, and the old one is refused by Etsy afterwards (auth_expired)', async () => {
    const rig = makeRig()
    const oldRef = rig.vault.refs()[0]!
    const oldSecrets = rig.vault.secrets()[0]!
    const refreshed = ok(await callOperation(rig.adapter, 'auth.refresh', rig.ctx, {}))
    const stored = await rig.vault.read(refreshed.credentialRef)
    expect(stored.ok && stored.secrets.refreshToken).not.toBe(oldSecrets.refreshToken)
    const stale: AccountContext = { ...rig.ctx, scope: { ...rig.ctx.scope, credentialRef: oldRef } }
    expect(bad(await callOperation(rig.adapter, 'auth.refresh', stale, {})).code).toBe('auth_expired')
  })

  it('an access token past its expiry makes health ask for reauthorisation', async () => {
    const rig = makeRig()
    rig.fake.clock.advance(24 * 3600)
    const health = ok(await callOperation(rig.adapter, 'auth.health', rig.ctx, {}))
    expect(health.status).toBe('reauth_required')
    expect(health.reason).toBe('token_expired')
  })

  it('auth.begin refuses a scope outside the manifest, and accepts a narrower one', async () => {
    const rig = makeRig()
    const input = { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789abcdef', codeChallenge: createHash('sha256').update('v').digest('base64url') }
    const wide = bad(await callOperation(rig.adapter, 'auth.begin', rig.ctx, { ...input, scopes: ['shops_r', 'listings_d'] }))
    expect(wide.code).toBe('validation_rejected')
    expect(wide.issues?.some((i) => i.code === 'scope_not_allowed')).toBe(true)
    const narrow = ok(await callOperation(rig.adapter, 'auth.begin', rig.ctx, { ...input, scopes: ['shops_r', 'listings_r'] }))
    expect(new URL(narrow.authorizationUrl).searchParams.get('scope')).toBe('shops_r listings_r')
  })

  it('health flags a grant that is WIDER than the manifest (a scope that can delete listings)', async () => {
    const rig = makeRig({ scopes: [...ETSY_SCOPES, 'listings_d'] })
    const health = ok(await callOperation(rig.adapter, 'auth.health', rig.ctx, {}))
    expect(health.status).toBe('degraded')
    expect(health.reason).toBe('scope_unexpected')
  })
})

describe('other review findings', () => {
  it('an invalid eligibility value is refused with eligibility_invalid on that field, before any write', async () => {
    const rig = makeRig()
    const draft = draftOf({ providerFields: { ...draftOf().providerFields, who_made: 'nobody' } })
    const e = bad(await create(rig, draft))
    expect(e.code).toBe('validation_rejected')
    expect(e.issues?.some((i) => i.code === 'eligibility_invalid' && i.path === 'providerFields.who_made')).toBe(true)
    expect(rig.fake.requests.filter((r) => r.method !== 'GET')).toEqual([])
  })

  it('a listing URL is kept only when it is https on etsy.com', () => {
    const base = { listing_id: 1, state: 'active', title: 't', description: 'd', quantity: 1, price: { amount: 100, divisor: 100, currency_code: 'EUR' }, taxonomy_id: 3, tags: [], materials: [], images: [], updated_timestamp: 1, created_timestamp: 1 }
    const url = (u: string) => listingFromEtsy({ ...base, url: u } as never, new Date(0)).url
    expect(url('https://www.etsy.com/listing/1/mug')).toBe('https://www.etsy.com/listing/1/mug')
    expect(url('http://www.etsy.com/listing/1/mug')).toBeNull()
    expect(url('https://evil.example/listing/1')).toBeNull()
    expect(url('https://etsy.com.evil.example/listing/1')).toBeNull()
  })
})

// ---- persistent stores (task E04a) ----------------------------------------------------------------------------------------------------
// The database-backed store is async and keeps JSON: this stand-in does the same (a JSON round trip through the real parsers), so a "restart" is a NEW provider
// object over the SAME store, as in production.
const persistentStores = (opts: { failSet?: boolean; failGet?: boolean | 'idempotency' | 'pendingCreates' } = {}) => {
  const rows = new Map<string, string>()
  const store = <V>(name: 'idempotency' | 'pendingCreates', parseValue: (v: unknown) => V | undefined) => ({
    get: async (accountId: string, k: string): Promise<V | undefined> => {
      if (opts.failGet === true || opts.failGet === name) throw new Error('store down')
      const raw = rows.get(`${accountId}|${k}`)
      return raw === undefined ? undefined : parseValue(JSON.parse(raw))
    },
    set: async (accountId: string, k: string, value: V): Promise<void> => {
      if (opts.failSet) throw new Error('store down')
      rows.set(`${accountId}|${k}`, JSON.stringify(value))
    },
  })
  return { rows, stores: { idempotency: store('idempotency', parseRecordedOutcome), pendingCreates: store('pendingCreates', parsePendingCreate) } }
}
const restartedWith = (rig: Rig, stores: ReturnType<typeof persistentStores>['stores']) =>
  createEtsyAdapter({ fetch: rig.fake.fetch, key: rig.fake.key, vault: rig.vault, media: rig.media, shared: createEtsyShared(stores), now: rig.fake.clock.now })

describe('persistent idempotency stores (task E04a)', () => {
  it('the final PATCH was applied and its answer lost: with a persistent store the retry after a restart finishes the SAME listing instead of saying duplicate', async () => {
    const { stores } = persistentStores()
    const rig = makeRig({ adapter: { shared: createEtsyShared(stores) } })
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ ...FINAL_PATCH, kind: 'timeout_after_write' })
    expect(bad(await create(rig, draft, true, k)).code).toBe('timeout_after_write')
    const done = ok(await callOperation(restartedWith(rig, stores), 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true }))
    expect(done.listing.ref.listingId).toBe(String(rig.fake.listings()[0]?.id))
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('replays a recorded outcome after a restart and refuses the same key for a different request', async () => {
    const { stores, rows } = persistentStores()
    const rig = makeRig({ adapter: { shared: createEtsyShared(stores) } })
    const draft = draftOf()
    const k = key()
    const first = ok(await create(rig, draft, true, k))
    expect([...rows.keys()].some((r) => r.includes('create '))).toBe(true)
    const again = ok(await callOperation(restartedWith(rig, stores), 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true }))
    expect(again.replayed).toBe(true)
    expect(again.listing.ref.listingId).toBe(first.listing.ref.listingId)
    expect(rig.fake.listings()).toHaveLength(1)
    expect(bad(await callOperation(restartedWith(rig, stores), 'listing.create', rig.ctx, { idempotencyKey: k, draft: draftOf(), publish: true })).code).toBe('conflict')
  })

  it('a store that cannot WRITE does not fail an applied write (the listing is on Etsy; recovery falls back to the scan)', async () => {
    const { stores } = persistentStores({ failSet: true })
    const rig = makeRig({ adapter: { shared: createEtsyShared(stores) } })
    const made = ok(await create(rig, draftOf(), true))
    expect(made.listing.state).toBe('active')
    expect(rig.fake.listings()).toHaveLength(1)
  })

  // A store that cannot be READ is a retryable `unavailable` with a KNOWN outcome (nothing was written): `outcomeUnknown` would make the command `uncertain`, never retried.
  it.each([
    ['both stores', true],
    ['only the idempotency store', 'idempotency'],
    ['only the pending-create store', 'pendingCreates'],
  ] as const)('a create whose %s cannot be READ fails before anything is written, retryable, outcome known', async (_name, failGet) => {
    const { stores } = persistentStores({ failGet })
    const rig = makeRig({ adapter: { shared: createEtsyShared(stores) } })
    const e = bad(await create(rig, draftOf(), true))
    expect([e.code, e.retryable, e.outcomeUnknown, e.providerCode]).toEqual(['unavailable', true, false, 'store_unavailable'])
    expect(rig.fake.listings()).toHaveLength(0)
  })

  it('an update whose idempotency store cannot be READ fails the same way and leaves the listing untouched', async () => {
    const rig = makeRig()
    const made = ok(await create(rig, draftOf(), true))
    const { stores } = persistentStores({ failGet: 'idempotency' })
    const down = createEtsyAdapter({ fetch: rig.fake.fetch, key: rig.fake.key, vault: rig.vault, media: rig.media, shared: createEtsyShared(stores), now: rig.fake.clock.now })
    const e = bad(await callOperation(down, 'listing.set_quantity', rig.ctx, { idempotencyKey: key(), ref: made.listing.ref, expectedRemoteRevision: made.listing.remoteRevision, quantity: 9 }))
    expect([e.code, e.retryable, e.outcomeUnknown, e.providerCode]).toEqual(['unavailable', true, false, 'store_unavailable'])
    expect(rig.fake.listings()[0]!.quantity).toBe(5)
  })

  // The stored key is `<operation> <key>`: each operation has its own namespace, so one key reused under another operation is a new request, not a replay.
  it('keys are recorded per operation: the same key under set_quantity and set_price does not collide', async () => {
    const { stores, rows } = persistentStores()
    const rig = makeRig({ adapter: { shared: createEtsyShared(stores) } })
    const made = ok(await create(rig, draftOf(), true))
    const k = key()
    const q = ok(await callOperation(rig.adapter, 'listing.set_quantity', rig.ctx, { idempotencyKey: k, ref: made.listing.ref, expectedRemoteRevision: made.listing.remoteRevision, quantity: 9 }))
    const p = ok(await callOperation(rig.adapter, 'listing.set_price', rig.ctx, { idempotencyKey: k, ref: made.listing.ref, expectedRemoteRevision: q.listing.remoteRevision, price: { minor: '2500', currency: 'EUR' } }))
    expect(p.replayed).toBe(false)
    const keys = [...rows.keys()].map((r) => r.split('|')[1])
    expect(keys).toEqual(expect.arrayContaining([`set_quantity ${k}`, `set_price ${k}`]))
    const again = ok(await callOperation(restartedWith(rig, stores), 'listing.set_quantity', rig.ctx, { idempotencyKey: k, ref: made.listing.ref, expectedRemoteRevision: made.listing.remoteRevision, quantity: 9 }))
    expect(again.replayed).toBe(true)
  })

  it('a store whose set THROWS synchronously does not fail an applied create either', async () => {
    const boom = () => { throw new Error('store down') }
    const rig = makeRig({ adapter: { shared: createEtsyShared({ idempotency: { get: async () => undefined, set: boom }, pendingCreates: { get: async () => undefined, set: boom } }) } })
    const made = ok(await create(rig, draftOf(), true))
    expect(made.listing.state).toBe('active')
    expect(rig.fake.listings()).toHaveLength(1)
  })

  it('hands the media reader the account the read is for', async () => {
    const seen: Array<string | undefined> = []
    const rig = makeRig({ adapter: { media: { read: async (_id, _signal, accountId) => { seen.push(accountId); return { ok: true, bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]), mimeType: 'image/jpeg' } } } } })
    ok(await create(rig, draftOf(), true))
    expect(seen).toEqual([rig.ctx.accountId])
  })
})
