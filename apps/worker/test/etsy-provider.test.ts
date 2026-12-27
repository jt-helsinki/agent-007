// The worker's Etsy provider (task E04a): absent without the app key; with it, accepted by the shared catalog, talking only to api.etsy.com, and recording what it
// applied in the database so a restart keeps it. Real PostgreSQL; Etsy's API is a stand-in fetch (nothing leaves the machine).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { imageIdForTelegramFile } from '@marketplace/db'
import { createProviderCatalog } from '@marketplace/integrations/providers'
import { createStorageMediaReader } from '../src/etsy/media-reader.ts'
import { buildEtsyProvider } from '../src/etsy/provider.ts'
import { newWorkspace, openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'
import { fixture, makeContext, makeServices, seedFile, seedProduct, type Harness } from '../test-support/media.ts'
import { mediaDeriveImage } from '../src/tasks/media-derive.ts'
import { mediaDownloadFile } from '../src/tasks/media-download.ts'

const KEY = { keystring: 'AbCd1234EfGh5678IjKl9012', sharedSecret: 'sEcReT_value_123' }
let h: Handles
before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
})
after(async () => {
  await h?.close()
})
let tmp: string
let env: Harness
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  tmp = mkdtempSync(join(tmpdir(), 'etsy-provider-'))
  env = makeServices(tmp)
})
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

/** One uploaded, derived photo of a new workspace (real storage and derivation); the listing draft uses it. */
async function photo() {
  const ws = await newWorkspace(h.owner)
  const s = await seedProduct(h.owner, ws)
  const fileRowId = await seedFile(h.owner, s, 'FILEID-SECRET-x')
  env.fake.add('FILEID-SECRET-x', fixture('photo.jpg'))
  await mediaDownloadFile({ workspaceId: ws, fileRowId }, makeContext(h.appDb, env.services))
  const imageId = imageIdForTelegramFile(fileRowId)
  await mediaDeriveImage({ workspaceId: ws, imageId }, makeContext(h.appDb, env.services))
  return { ws, imageId }
}

describe('worker Etsy provider', () => {
  test('is absent without the app key', { skip: skipDb }, () => {
    assert.equal(buildEtsyProvider({ db: h.appDb, storage: null, key: undefined }), undefined)
  })

  test('is accepted by the shared catalog as a connectable provider next to the mock ones', { skip: skipDb }, () => {
    const etsy = buildEtsyProvider({ db: h.appDb, storage: null, key: KEY })!
    const catalog = createProviderCatalog({ extra: [etsy] })
    assert.equal(catalog.get('etsy')?.connectable, true)
    assert.ok(catalog.providers.length >= 3)
  })

  // The in-process Etsy stand-in, the same one the adapter's own tests use: `fake.fetch` is injected, so nothing leaves the machine.
  async function rig() {
    const { createFakeEtsy } = await import('@marketplace/etsy/fake')
    const { callOperation } = await import('@marketplace/integrations')
    const fake = createFakeEtsy()
    const { ws, imageId } = await photo()
    const accountId = (await h.owner.query(`insert into marketplace_accounts (workspace_id, provider_key, display_name, external_account_id, environment, enabled) values ($1, 'etsy', 'Shop', $2, 'production', true) returning id`, [ws, String(fake.shopId)])).rows[0].id as string
    const grant = fake.grant()
    const secrets = { accessToken: grant.accessToken, refreshToken: grant.refreshToken, accessExpiresAt: grant.accessExpiresAt, scopes: grant.scopes }
    const vault = { read: async () => ({ ok: true as const, secrets }), write: async () => ({ ok: true as const }) }
    const ctx = {
      accountId,
      scope: { providerKey: 'etsy', externalAccountId: String(fake.shopId), region: null, environment: 'production' as const, credentialRef: 'etsy/test', grantedScopes: [...grant.scopes] },
      now: fake.clock.now,
    }
    const provider = (calls?: Array<{ url: string; redirect?: RequestRedirect }>) =>
      buildEtsyProvider({
        db: h.appDb, storage: env.storage, key: fake.key,
        fetch: async (url, init) => { calls?.push({ url, redirect: init.redirect }); return fake.fetch(url, init) },
      })!.create(vault)
    return { fake, ctx, provider, callOperation, imageId }
  }
  const draft = (imageId: string, bytes: number) => ({
    productId: randomUUID(), sku: `SKU-${randomUUID().slice(0, 8)}`, mode: 'fixed_price' as const, title: 'Blue mug', description: 'A hand made mug.',
    price: { minor: '1999', currency: 'EUR' }, quantity: 5, categoryId: '3', condition: null, attributes: { '200': 'Blue' },
    policies: { shipping: '5001', fulfilment: '7001', returns: '9001' }, images: [{ imageId, mimeType: 'image/jpeg' as const, bytes }], video: [],
    providerFields: { who_made: 'i_did', when_made: 'made_to_order', is_supply: false, tags: ['mug'], materials: ['clay'] },
  })

  test('every call it makes goes to api.etsy.com through the guarded fetch (no redirects)', { skip: skipDb }, async () => {
    const r = await rig()
    const calls: Array<{ url: string; redirect?: RequestRedirect }> = []
    await r.callOperation(r.provider(calls), 'listing.get', r.ctx, { ref: { listingId: '1', offerId: null } } as never)
    assert.ok(calls.length > 0, 'the adapter made at least one request')
    for (const c of calls) {
      assert.ok(c.url.startsWith('https://api.etsy.com/'), 'only api.etsy.com')
      assert.equal(c.redirect, 'error')
    }
  })

  test('what it applied survives a restart: a second provider object over the same database replays the create instead of making another listing', { skip: skipDb }, async () => {
    const r = await rig()
    const sent = await createStorageMediaReader({ db: h.appDb, storage: env.storage }).read(r.imageId, undefined, r.ctx.accountId)
    assert.equal(sent.ok, true)
    const input = { idempotencyKey: `e04a-restart-${randomUUID()}`, draft: draft(r.imageId, sent.ok ? sent.bytes.length : 0), publish: false }
    const first = await r.callOperation(r.provider(), 'listing.create', r.ctx, input as never)
    assert.equal(first.ok, true, first.ok ? '' : JSON.stringify(first.error))
    assert.equal(r.fake.listings().length, 1)
    assert.equal((await h.owner.query(`select count(*)::int as n from provider_outcomes where kind = 'outcome'`)).rows[0].n, 1)
    const second = await r.callOperation(r.provider(), 'listing.create', r.ctx, input as never)
    assert.equal(second.ok, true)
    if (first.ok && second.ok) {
      assert.equal(second.value.replayed, true)
      assert.equal(second.value.listing.ref.listingId, first.value.listing.ref.listingId)
    }
    assert.equal(r.fake.listings().length, 1, 'no second listing')
  })
})
