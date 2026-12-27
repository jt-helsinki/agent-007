// The worker's eBay provider (task E02): absent without a keyset; with one, accepted by the shared catalog for exactly the configured environments, talking only to the eBay
// hosts, and recording what it applied in the database so a restart keeps it. Real PostgreSQL; eBay's API is the in-process fake (nothing leaves the machine).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { imageIdForTelegramFile } from '@marketplace/db'
import { createProviderCatalog } from '@marketplace/integrations/providers'
import { createStorageMediaReader } from '../src/etsy/media-reader.ts'
import { buildEbayProvider } from '../src/ebay/provider.ts'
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
  tmp = mkdtempSync(join(tmpdir(), 'ebay-provider-'))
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

describe('worker eBay provider', () => {
  const rig = async () => {
    const { createFakeEbay } = await import('@marketplace/ebay/fake')
    const { callOperation } = await import('@marketplace/integrations')
    const fake = createFakeEbay()
    const { ws, imageId } = await photo()
    const accountId = (await h.owner.query(`insert into marketplace_accounts (workspace_id, provider_key, display_name, external_account_id, environment, enabled) values ($1, 'ebay', 'Seller', $2, 'production', true) returning id`, [ws, fake.userId()])).rows[0].id as string
    const grant = fake.grant()
    const secrets = { accessToken: grant.accessToken, refreshToken: grant.refreshToken, accessExpiresAt: grant.accessExpiresAt, scopes: grant.scopes }
    const vault = { read: async () => ({ ok: true as const, secrets }), write: async () => ({ ok: true as const }) }
    const ctx = {
      accountId,
      scope: { providerKey: 'ebay', externalAccountId: fake.userId(), region: 'EBAY_DE', environment: 'production' as const, credentialRef: 'ebay/test', grantedScopes: [...grant.scopes] },
      now: fake.clock.now,
    }
    const provider = (calls?: Array<{ url: string; redirect?: RequestRedirect }>) =>
      buildEbayProvider({ db: h.appDb, storage: env.storage, keysets: fake.keysets, fetch: async (url, init) => { calls?.push({ url, redirect: init.redirect }); return fake.fetch(url, init) } })!.create(vault)
    return { fake, ctx, provider, callOperation, imageId }
  }
  let skuCounter = 0
  const draft = (imageId: string, bytes: number) => ({
    productId: randomUUID(), sku: `P-${(skuCounter += 1)}`, mode: 'fixed_price' as const, title: 'Blue mug', description: 'A hand made mug.',
    price: { minor: '1999', currency: 'EUR' }, quantity: 5, categoryId: '11', condition: 'NEW', attributes: { Brand: 'Acme', Color: 'Blue' },
    policies: { payment: '6001', fulfilment: '6002', returns: '6003', location: 'warehouse1' }, images: [{ imageId, mimeType: 'image/jpeg' as const, bytes }], video: [],
    providerFields: { contentLanguage: 'de-DE' },
  })

  test('is absent without a keyset', { skip: skipDb }, () => {
    assert.equal(buildEbayProvider({ db: h.appDb, storage: null, keysets: undefined }), undefined)
  })

  test('is accepted by the shared catalog as a connectable provider, for exactly the configured environments', { skip: skipDb }, () => {
    const keyset = { clientId: 'AbCd1234EfGh5678', clientSecret: 'sEcReT_value_123456', ruName: 'Some_RuName-abcdef' }
    const ebay = buildEbayProvider({ db: h.appDb, storage: null, keysets: { sandbox: keyset } })!
    assert.deepEqual([...ebay.manifest.environments], ['sandbox'])
    const catalog = createProviderCatalog({ extra: [ebay] })
    assert.equal(catalog.get('ebay')?.connectable, true)
  })

  test('every call of a whole create (token, photo upload, item, offer, publish) goes to an eBay API host through the guarded fetch (no redirects)', { skip: skipDb }, async () => {
    const r = await rig()
    const sent = await createStorageMediaReader({ db: h.appDb, storage: env.storage }).read(r.imageId, undefined, r.ctx.accountId)
    assert.equal(sent.ok, true)
    const calls: Array<{ url: string; redirect?: RequestRedirect }> = []
    const made = await r.callOperation(r.provider(calls), 'listing.create', r.ctx, { idempotencyKey: `e02-hosts-${randomUUID()}`, draft: draft(r.imageId, sent.ok ? sent.bytes.length : 0), publish: true } as never)
    assert.equal(made.ok, true, made.ok ? '' : JSON.stringify(made.error))
    const paths = calls.map((c) => new URL(c.url).pathname)
    for (const expected of ['/commerce/media/v1_beta/image/create_image_from_file', '/sell/inventory/v1/inventory_item/', '/sell/inventory/v1/offer']) assert.ok(paths.some((p) => p.startsWith(expected)), `a call to ${expected}`)
    for (const c of calls) {
      assert.match(c.url, /^https:\/\/(api|apiz)(\.sandbox)?\.ebay\.com\//, 'only the eBay API hosts')
      assert.equal(c.redirect, 'error')
    }
  })

  test('what it applied survives a restart: a second provider object over the same database replays the create, makes no second offer and never deletes', { skip: skipDb }, async () => {
    const r = await rig()
    const sent = await createStorageMediaReader({ db: h.appDb, storage: env.storage }).read(r.imageId, undefined, r.ctx.accountId)
    assert.equal(sent.ok, true)
    const input = { idempotencyKey: `e02-restart-${randomUUID()}`, draft: draft(r.imageId, sent.ok ? sent.bytes.length : 0), publish: false }
    const first = await r.callOperation(r.provider(), 'listing.create', r.ctx, input as never)
    assert.equal(first.ok, true, first.ok ? '' : JSON.stringify(first.error))
    assert.equal(r.fake.offers().length, 1)
    assert.equal((await h.owner.query(`select count(*)::int as n from provider_outcomes where kind = 'outcome'`)).rows[0].n, 1)
    assert.equal((await h.owner.query(`select count(*)::int as n from provider_outcomes where kind = 'pending_create'`)).rows[0].n, 1, 'the pending-create record is in the database too')
    const second = await r.callOperation(r.provider(), 'listing.create', r.ctx, input as never)
    assert.equal(second.ok, true, second.ok ? '' : JSON.stringify(second.error))
    if (first.ok && second.ok) {
      assert.equal(second.value.replayed, true)
      assert.equal(second.value.listing.ref.listingId, first.value.listing.ref.listingId)
    }
    assert.equal(r.fake.offers().length, 1, 'no second offer')
    assert.equal(r.fake.deleteCalls().length, 0, 'the adapter never deletes')
  })
})
