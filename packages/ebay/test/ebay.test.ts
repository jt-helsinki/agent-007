// The eBay adapter against the in-process fake eBay API (task E02). The contract suite is in contract.test.ts; this file covers the owner decisions on #49 and the
// eBay-specific behaviour. Nothing here talks to eBay: what the fake enforces is our reading of the official contracts (docs/ebay-adapter.md).
import { randomUUID } from 'node:crypto'
import { callOperation, type AccountContext, type AdapterOperation, type RemoteListing, type Result } from '@marketplace/integrations'
import { describe, expect, it } from 'vitest'
import { createEbayAdapter, createEbayShared, EBAY_APP_SCOPE, EBAY_SCOPES, type EbayStores } from '../src/index.ts'
import { EBAY_API_HOSTS, EBAY_TOKEN_PATH } from '../src/http.ts'
import { FAKE_BUYER_DECOYS } from '../src/fake/index.ts'
import { draftOf, JPEG, makeRig, type Rig } from './support.ts'

let n = 0
const key = () => `key-${(n += 1)}-abcdefgh`
const call = (rig: Rig, op: AdapterOperation, input: unknown, ctx: AccountContext = rig.ctx) => callOperation(rig.adapter, op, ctx, input as never) as Promise<Result<any>>
function value<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.error.code} ${r.error.providerCode ?? ''} ${JSON.stringify(r.error.issues ?? [])}`)
  return r.value
}
function errorOf(r: Result<unknown>) {
  if (r.ok) throw new Error('expected an error, got ok')
  return r.error
}
const SELLER_PATH = /^\/(sell|commerce)\//
const writes = (rig: Rig, from = 0) => rig.fake.requests.slice(from).filter((r) => r.method !== 'GET' && SELLER_PATH.test(r.path))
const kinds = (rig: Rig, from = 0) => writes(rig, from).map((r) => `${r.method} ${r.path.replace(/\/\d+/g, '/:id').replace(/inventory_item\/[^/]+/, 'inventory_item/:sku')}`)

async function make(rig: Rig, over: Parameters<typeof draftOf>[0] = {}, publish = true) {
  const draft = draftOf(over)
  const result = value(await call(rig, 'listing.create', { idempotencyKey: key(), draft, publish })) as { listing: RemoteListing; replayed: boolean }
  return { draft, listing: result.listing, replayed: result.replayed }
}
const write = (rig: Rig, op: AdapterOperation, listing: RemoteListing, extra: Record<string, unknown>, k = key()) =>
  call(rig, op, { idempotencyKey: k, ref: listing.ref, expectedRemoteRevision: listing.remoteRevision, ...extra })
const text0 = (v: unknown) => JSON.stringify(v)
const jsonStore = <V>() => {
  const map = new Map<string, string>()
  return {
    get: async (a: string, k: string): Promise<V | undefined> => { const v = map.get(`${a} ${k}`); return v === undefined ? undefined : (JSON.parse(v) as V) },
    set: async (a: string, k: string, v: V): Promise<void> => { map.set(`${a} ${k}`, JSON.stringify(v)) },
    size: () => map.size,
  }
}
/** A new adapter over the same fake and vault: what a process restart leaves. */
const restarted = (rig: Rig, stores: EbayStores) => createEbayAdapter({ fetch: rig.fake.fetch, keysets: rig.fake.keysets, vault: rig.vault, media: rig.media, shared: createEbayShared(stores), now: rig.fake.clock.now })

describe('create', () => {
  it('uploads the photos to Picture Services, writes item then offer then publish, and sends what the account and the draft say', async () => {
    const rig = makeRig()
    const { draft, listing } = await make(rig)
    expect(kinds(rig)).toEqual(['POST /commerce/media/v1_beta/image/create_image_from_file', 'PUT /sell/inventory/v1/inventory_item/:sku', 'POST /sell/inventory/v1/offer', 'POST /sell/inventory/v1/offer/:id/publish'])
    expect(listing.state).toBe('active')
    expect(listing.ref.listingId).toBe(draft.sku)
    const offer = rig.fake.offer(draft.sku)!
    expect(offer).toMatchObject({ marketplaceId: 'EBAY_DE', format: 'FIXED_PRICE', status: 'PUBLISHED', listingDuration: 'GTC', merchantLocationKey: 'warehouse1', categoryId: '11', availableQuantity: 5 })
    expect(offer.listingPolicies).toEqual({ paymentPolicyId: '6001', fulfillmentPolicyId: '6002', returnPolicyId: '6003' })
    expect(offer.pricingSummary?.price).toEqual({ currency: 'EUR', value: '19.99' })
    expect(rig.fake.item(draft.sku)).toMatchObject({ locale: 'de_DE', condition: 'NEW' })
    expect(rig.fake.requests.filter((r) => r.method === 'PUT')[0]?.contentLanguage).toBe('de-DE')
    expect(rig.fake.requests.filter((r) => r.path.endsWith('/offer') && r.method === 'POST')[0]?.contentLanguage).toBe('de-DE')
  })

  it('reads the photo bytes for this account only, sends only the reader bytes as the multipart image, and puts only Picture Services URLs in the item', async () => {
    const rig = makeRig()
    const { draft } = await make(rig)
    expect(rig.media.calls).toEqual([{ imageId: draft.images[0]!.imageId, accountId: rig.ctx.accountId }])
    const upload = rig.fake.requests.find((r) => r.path.endsWith('create_image_from_file'))!
    expect(upload.multipart).toEqual(['image'])
    expect(rig.fake.item(draft.sku)!.product.imageUrls).toEqual(rig.fake.imageUrls())
    expect(rig.fake.imageUrls().every((u) => u.startsWith('https://i.ebayimg.com/'))).toBe(true)
    expect(JSON.stringify(rig.fake.item(draft.sku))).not.toContain(draft.images[0]!.imageId)
  })

  it('a photo that cannot be read is a validation issue (nothing written); an unavailable photo store is retryable (nothing written)', async () => {
    const rig = makeRig()
    rig.media.failWith = { code: 'not_found' }
    const gone = errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))
    expect(gone.code).toBe('validation_rejected')
    expect(gone.issues?.[0]).toMatchObject({ path: 'images[0]', code: 'image_unreadable' })
    rig.media.failWith = { code: 'unavailable' }
    const down = errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))
    expect(down).toMatchObject({ code: 'unavailable', retryable: true, outcomeUnknown: false, providerCode: 'media_unavailable' })
    expect(writes(rig)).toEqual([])
  })

  it('publish:false leaves an UNPUBLISHED offer that reads as inactive (never draft); relist publishes that same offer', async () => {
    const rig = makeRig()
    const { draft, listing } = await make(rig, {}, false)
    expect(listing.state).toBe('inactive')
    expect(rig.fake.offer(draft.sku)!.status).toBe('UNPUBLISHED')
    expect(kinds(rig).some((k) => k.endsWith('/publish'))).toBe(false)
    const relisted = value(await write(rig, 'listing.relist', listing, {})) as { listing: RemoteListing }
    expect(relisted.listing.state).toBe('active')
    expect(relisted.listing.ref.offerId).toBe(listing.ref.offerId)
  })

  it('refuses a SKU eBay would refuse, a missing marketplace, language, policy or location, before any write', async () => {
    const rig = makeRig()
    for (const bad of ['has space', 'a/b', 'A'.repeat(51), 'dot.sku']) {
      const sku = errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf({ sku: bad }), publish: true }))
      expect(sku.code).toBe('validation_rejected')
      // A space or a slash is already refused by the shared draft schema (path draft.sku); the rest by the eBay rule (path sku).
      expect(sku.issues?.some((i) => /(^|\.)sku$/.test(i.path))).toBe(true)
    }
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf({ sku: 'dot.sku' }), publish: true })).issues).toContainEqual(expect.objectContaining({ path: 'sku', code: 'sku_invalid' }))
    expect(writes(rig)).toEqual([])
    // Our own SKUs look like P-12 (owner decision 2026-12-27: hyphen and underscore pass; [U] until the sandbox check).
    const fresh = makeRig()
    for (const good of ['P-12', 'P_12', 'A'.repeat(50)]) expect((await make(fresh, { sku: good })).listing.ref.listingId).toBe(good)

    const bare = errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf({ policies: {}, providerFields: {} }), publish: true }))
    expect(bare.issues?.map((i) => i.path).sort()).toEqual(['policies.fulfilment', 'policies.location', 'policies.payment', 'policies.returns', 'providerFields.contentLanguage'])

    const noSite = makeRig({ region: null })
    const region = errorOf(await call(noSite, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))
    expect(region.issues).toContainEqual(expect.objectContaining({ path: 'region', code: 'marketplace_required' }))
    expect(errorOf(await call(makeRig({ region: 'germany' }), 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true })).issues?.some((i) => i.path === 'region')).toBe(true)
    for (const r of [rig, noSite]) expect(writes(r)).toEqual([])
  })

  it('checks the item specifics of the category (application token): required, values, unknown names, unknown category', async () => {
    const rig = makeRig()
    const issuesOf = async (over: Parameters<typeof draftOf>[0]) => (value(await call(rig, 'listing.validate', draftOf(over))) as { valid: boolean; issues: { path: string; code: string; severity: string }[] })
    expect((await issuesOf({})).valid).toBe(true)
    expect((await issuesOf({ attributes: { Color: 'Blue' } })).issues).toContainEqual(expect.objectContaining({ path: 'attributes.Brand', code: 'attribute_required', severity: 'error' }))
    expect((await issuesOf({ attributes: { Brand: 'A', Color: 'Purple' } })).issues).toContainEqual(expect.objectContaining({ path: 'attributes.Color', code: 'attribute_value_unknown' }))
    const unknown = await issuesOf({ attributes: { Brand: 'A', Shape: 'Round' } })
    expect(unknown.valid).toBe(true)
    expect(unknown.issues).toContainEqual(expect.objectContaining({ path: 'attributes.Shape', code: 'attribute_unknown', severity: 'warning' }))
    expect((await issuesOf({ categoryId: '999' })).issues).toContainEqual(expect.objectContaining({ path: 'categoryId', code: 'category_unknown' }))
    expect((await issuesOf({ sku: 'P-1' })).valid).toBe(true)
    expect((await issuesOf({ sku: 'a b' })).valid).toBe(false)
  })
})

describe('create recovery (the Inventory API has no idempotency key)', () => {
  it('a create whose offer answer was lost is recovered by reading the offers of the SKU: one offer, one item, replayed', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /\/sell\/inventory\/v1\/offer$/, kind: 'timeout_after_write' })
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true }))).toMatchObject({ code: 'timeout_after_write', outcomeUnknown: true, retryable: false })
    expect(rig.fake.offers()).toHaveLength(1)
    const from = rig.fake.requests.length
    const retry = value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })) as { listing: RemoteListing; replayed: boolean }
    expect(retry.replayed).toBe(true)
    expect(retry.listing.state).toBe('active')
    expect(rig.fake.offers()).toHaveLength(1)
    expect(rig.fake.items()).toHaveLength(1)
    // The retry created nothing: it published the offer it found.
    expect(kinds(rig, from)).toEqual(['POST /sell/inventory/v1/offer/:id/publish'])
  })

  it('a create whose publish answer was lost is found through the remembered offer id, even if the owner has changed the offer since', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /\/publish$/, kind: 'timeout_after_write' })
    expect(errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })).code).toBe('timeout_after_write')
    rig.fake.drift(draft.sku, { price: '25.00' })
    const retry = value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })) as { replayed: boolean; listing: RemoteListing }
    expect(retry.replayed).toBe(true)
    expect(retry.listing.price).toEqual({ minor: '2500', currency: 'EUR' })
    expect(rig.fake.offers()).toHaveLength(1)
  })

  it('the same key with a different draft after a lost answer is a conflict, not an adoption', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /\/publish$/, kind: 'timeout_after_write' })
    await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })
    const other = errorOf(await call(rig, 'listing.create', { idempotencyKey: k, draft: { ...draft, title: 'Something else' }, publish: true }))
    expect(other).toMatchObject({ code: 'conflict', providerCode: 'idempotency_key_reused', retryable: false })
  })

  it('an offer of the SKU that is not ours is a duplicate carrying the existing id and nothing is written (published, withdrawn, other marketplace)', async () => {
    for (const seed of [{ status: 'PUBLISHED' as const }, { status: 'UNPUBLISHED' as const }, { status: 'PUBLISHED' as const, marketplaceId: 'EBAY_US' }]) {
      const rig = makeRig()
      const sku = `FOREIGN${n += 1}`
      rig.fake.seedOffer({ sku, ...seed })
      const error = errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf({ sku }), publish: true }))
      expect(error, JSON.stringify(seed)).toMatchObject({ code: 'duplicate', existingRemoteId: sku, retryable: false, outcomeUnknown: false })
      expect(writes(rig)).toEqual([])
      expect(rig.fake.offers()).toHaveLength(1)
    }
  })

  it('an inventory item with no offer that holds what this attempt writes is the orphan of an interrupted attempt and is rewritten; a different one is a duplicate and nothing is written', async () => {
    const rig = makeRig()
    const draft = draftOf()
    value(await call(rig, 'listing.create', { idempotencyKey: key(), draft, publish: true }))
    rig.fake.deleteOffer(draft.sku) // an item with no offer, written by us
    const from = rig.fake.requests.length
    const again = (value(await call(rig, 'listing.create', { idempotencyKey: key(), draft, publish: true })) as { listing: RemoteListing }).listing
    expect(again.title).toBe(draft.title)
    expect(rig.fake.items()).toHaveLength(1)
    expect(kinds(rig, from)).toEqual(['POST /commerce/media/v1_beta/image/create_image_from_file', 'PUT /sell/inventory/v1/inventory_item/:sku', 'POST /sell/inventory/v1/offer', 'POST /sell/inventory/v1/offer/:id/publish'])

    const foreign = makeRig()
    const sku = `ORPHAN${n += 1}`
    foreign.fake.seedOffer({ sku, title: 'Someone elses item' })
    foreign.fake.deleteOffer(sku)
    const refused = errorOf(await call(foreign, 'listing.create', { idempotencyKey: key(), draft: draftOf({ sku }), publish: true }))
    expect(refused).toMatchObject({ code: 'duplicate', existingRemoteId: sku })
    expect(writes(foreign)).toEqual([])
    expect(foreign.fake.item(sku)!.product.title).toBe('Someone elses item')
    expect(foreign.fake.deleteCalls()).toEqual([])
  })

  it('an offer adopted by content gets the item rewritten when the item differs (the match ignores item fields), keeping its photos; a leftover offer under a NEW key with a CHANGED draft is a duplicate (documented: the owner adopts it)', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    rig.fake.fault({ method: 'POST', path: /\/sell\/inventory\/v1\/offer$/, kind: 'timeout_after_write' })
    await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })
    // Someone changed the item's title on eBay between the attempts; the offer still carries our content.
    rig.fake.drift(draft.sku, { title: 'Edited on eBay' })
    const urls = rig.fake.item(draft.sku)!.product.imageUrls
    const from = rig.fake.requests.length
    const done = (value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })) as { listing: RemoteListing; replayed: boolean })
    expect(done.listing.title).toBe(draft.title)
    expect(rig.fake.item(draft.sku)!.product.imageUrls).toEqual(urls)
    expect(kinds(rig, from)).toEqual(['PUT /sell/inventory/v1/inventory_item/:sku', 'POST /sell/inventory/v1/offer/:id/publish'])

    // Our own leftover UNPUBLISHED offer after a known failure at publish, then a new key and a changed draft.
    const left = makeRig()
    const d1 = draftOf()
    left.fake.fault({ method: 'POST', path: /\/publish$/, kind: 'status', status: 400, errorId: 25020 })
    expect(errorOf(await call(left, 'listing.create', { idempotencyKey: key(), draft: d1, publish: true })).code).toBe('validation_rejected')
    const retry = errorOf(await call(left, 'listing.create', { idempotencyKey: key(), draft: { ...d1, title: 'A better title', price: { minor: '2999', currency: 'EUR' } }, publish: true }))
    expect(retry).toMatchObject({ code: 'duplicate', existingRemoteId: d1.sku })
    expect(left.fake.offers()).toHaveLength(1)
  })

  it('an "offer already exists" answer to createOffer that does not lead to an offer of the SKU is surfaced, not adopted', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'POST', path: /\/sell\/inventory\/v1\/offer$/, kind: 'status', status: 400, errorId: 25002, text: 'Offer entity already exists.' })
    const error = errorOf(await call(rig, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))
    expect(error.code).toBe('validation_rejected')
    expect(error.issues?.[0]?.code).toBe('ebay_25002')
  })

  it('a replayed key returns the first outcome; one with another request is refused', async () => {
    const rig = makeRig()
    const draft = draftOf()
    const k = key()
    const first = value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })) as { listing: RemoteListing }
    const from = rig.fake.requests.length
    const again = value(await call(rig, 'listing.create', { idempotencyKey: k, draft, publish: true })) as { listing: RemoteListing; replayed: boolean }
    expect(again.replayed).toBe(true)
    expect(again.listing).toEqual(first.listing)
    expect(rig.fake.requests.length).toBe(from)
  })
})

describe('the adapter never deletes', () => {
  it('a whole lifecycle issues no DELETE; the offer survives end and relist', async () => {
    const rig = makeRig()
    const { draft, listing } = await make(rig)
    const updated = (value(await write(rig, 'listing.update', listing, { patch: { title: 'New title' } })) as { listing: RemoteListing }).listing
    const priced = (value(await write(rig, 'listing.set_price', updated, { price: { minor: '2500', currency: 'EUR' } })) as { listing: RemoteListing }).listing
    const counted = (value(await write(rig, 'listing.set_quantity', priced, { quantity: 2 })) as { listing: RemoteListing }).listing
    const ended = (value(await write(rig, 'listing.end', counted, { reason: 'owner_request' })) as { listing: RemoteListing }).listing
    expect(ended.state).toBe('inactive')
    expect(rig.fake.offer(draft.sku)).toMatchObject({ status: 'UNPUBLISHED', offerId: listing.ref.offerId })
    expect(rig.fake.item(draft.sku)).toBeDefined()
    const relisted = (value(await write(rig, 'listing.relist', ended, {})) as { listing: RemoteListing }).listing
    expect(relisted.state).toBe('active')
    value(await call(rig, 'reconcile.listings', { refs: [relisted.ref] }))
    expect(rig.fake.deleteCalls()).toEqual([])
    expect(rig.fake.requests.some((r) => r.method === 'DELETE')).toBe(false)
  })

  it('end is withdrawOffer; ending an already withdrawn offer sends nothing; relisting a published one is a conflict', async () => {
    const rig = makeRig()
    const { listing } = await make(rig)
    const from = rig.fake.requests.length
    const ended = (value(await write(rig, 'listing.end', listing, { reason: 'out_of_stock' })) as { listing: RemoteListing }).listing
    expect(kinds(rig, from)).toEqual(['POST /sell/inventory/v1/offer/:id/withdraw'])
    const again = value(await write(rig, 'listing.end', ended, { reason: 'out_of_stock' })) as { listing: RemoteListing }
    expect(again.listing.state).toBe('inactive')
    expect(kinds(rig, from)).toHaveLength(1)
    const live = (value(await write(rig, 'listing.relist', ended, {})) as { listing: RemoteListing }).listing
    expect(errorOf(await write(rig, 'listing.relist', live, {})).code).toBe('conflict')
  })

  it('an expired Picture Services photo makes relist say so; updating the photos fixes it', async () => {
    const rig = makeRig()
    const { listing } = await make(rig)
    const ended = (value(await write(rig, 'listing.end', listing, { reason: 'owner_request' })) as { listing: RemoteListing }).listing
    rig.fake.expireImages()
    const refused = errorOf(await write(rig, 'listing.relist', ended, {}))
    expect(refused.code).toBe('validation_rejected')
    expect(refused.issues?.[0]).toMatchObject({ path: 'images', code: 'images_unusable' })
    const fixed = (value(await write(rig, 'listing.update', ended, { patch: { images: [{ imageId: randomUUID(), mimeType: 'image/jpeg', bytes: JPEG.length }] } })) as { listing: RemoteListing }).listing
    expect(value(await write(rig, 'listing.relist', fixed, {})).listing.state).toBe('active')
  })
})

describe('updates are absolute and revision-checked', () => {
  it('a change keeps every field it does not own (whole-record replacement on eBay)', async () => {
    const rig = makeRig()
    const { draft, listing } = await make(rig)
    rig.fake.item(draft.sku)!.packageWeightAndSize = { weight: { value: 1, unit: 'KILOGRAM' } }
    rig.fake.offer(draft.sku)!.lotSize = 2
    const fresh = value(await call(rig, 'listing.get', { ref: listing.ref })) as RemoteListing
    const updated = (value(await write(rig, 'listing.update', fresh, { patch: { title: 'Renamed', attributes: { Brand: 'Acme', Color: 'Red' } } })) as { listing: RemoteListing }).listing
    expect(updated.title).toBe('Renamed')
    expect(rig.fake.item(draft.sku)).toMatchObject({ packageWeightAndSize: { weight: { value: 1, unit: 'KILOGRAM' } }, product: { aspects: { Brand: ['Acme'], Color: ['Red'] } } })
    const priced = value(await write(rig, 'listing.set_price', updated, { price: { minor: '3000', currency: 'EUR' } })) as { listing: RemoteListing }
    expect(priced.listing.price).toEqual({ minor: '3000', currency: 'EUR' })
    expect(rig.fake.offer(draft.sku)).toMatchObject({ lotSize: 2, status: 'PUBLISHED' })
    expect(rig.fake.offer(draft.sku)!.listing?.listingStatus).toBe('ACTIVE')
  })

  it('writes only what differs', async () => {
    const rig = makeRig()
    const { listing } = await make(rig)
    const from = rig.fake.requests.length
    const same = value(await write(rig, 'listing.update', listing, { patch: { title: listing.title } })) as { listing: RemoteListing }
    expect(same.listing.remoteRevision).toBe(listing.remoteRevision)
    expect(kinds(rig, from)).toEqual([])
  })

  it('a quantity raise writes the item first, a lowering writes the offer first (the offer may not exceed the item)', async () => {
    const rig = makeRig()
    const { listing } = await make(rig)
    let from = rig.fake.requests.length
    const lowered = (value(await write(rig, 'listing.set_quantity', listing, { quantity: 3 })) as { listing: RemoteListing }).listing
    expect(kinds(rig, from)).toEqual(['PUT /sell/inventory/v1/offer/:id', 'PUT /sell/inventory/v1/inventory_item/:sku'])
    from = rig.fake.requests.length
    const raised = (value(await write(rig, 'listing.set_quantity', lowered, { quantity: 6 })) as { listing: RemoteListing }).listing
    expect(kinds(rig, from)).toEqual(['PUT /sell/inventory/v1/inventory_item/:sku', 'PUT /sell/inventory/v1/offer/:id'])
    expect(raised.quantity).toBe(6)
    expect(rig.fake.item(listing.ref.listingId)!.availability.shipToLocationAvailability.quantity).toBe(6)
    const zero = errorOf(await write(rig, 'listing.set_quantity', raised, { quantity: 0 }))
    expect(zero.code).toBe('validation_rejected')
    expect(zero.issues?.[0]?.code).toBe('quantity_out_of_range')
  })

  it('refuses a price in another currency and a stale revision (carrying the current one), and detects an effect that is already there', async () => {
    const rig = makeRig()
    const { draft, listing } = await make(rig)
    expect(errorOf(await write(rig, 'listing.set_price', listing, { price: { minor: '100', currency: 'GBP' } })).issues?.[0]?.code).toBe('currency_mismatch')
    rig.fake.drift(draft.sku, { quantity: 4 })
    const current = value(await call(rig, 'listing.get', { ref: listing.ref })) as RemoteListing
    expect(current.remoteRevision).not.toBe(listing.remoteRevision)
    const stale = errorOf(await write(rig, 'listing.update', listing, { patch: { title: 'Another' } }))
    expect(stale).toMatchObject({ code: 'stale_revision', currentRemoteRevision: current.remoteRevision })
    // The owner already set this very title on eBay: the old revision with that effect is a replay, with no write.
    rig.fake.drift(draft.sku, { title: 'Owner title' })
    const from = rig.fake.requests.length
    const replay = value(await write(rig, 'listing.update', current, { patch: { title: 'Owner title' } })) as { replayed: boolean }
    expect(replay.replayed).toBe(true)
    expect(kinds(rig, from)).toEqual([])
  })

  it('the same key with another request is a conflict', async () => {
    const rig = makeRig()
    const { listing } = await make(rig)
    const k = key()
    value(await write(rig, 'listing.update', listing, { patch: { title: 'A title' } }, k))
    const error = errorOf(await write(rig, 'listing.update', listing, { patch: { title: 'B title' } }, k))
    expect(error).toMatchObject({ code: 'conflict', providerCode: 'idempotency_key_reused' })
  })

  it('an unknown or malformed listing is not_found', async () => {
    const rig = makeRig()
    expect(errorOf(await call(rig, 'listing.get', { ref: { listingId: 'NOSUCHSKU1', offerId: null } })).code).toBe('not_found')
    expect(errorOf(await call(rig, 'listing.get', { ref: { listingId: 'no-such-listing-zz', offerId: null } })).code).toBe('not_found')
    expect(errorOf(await call(rig, 'listing.end', { idempotencyKey: key(), ref: { listingId: 'NOSUCHSKU1', offerId: null }, expectedRemoteRevision: 'eb1-x', reason: 'owner_request' })).code).toBe('not_found')
  })
})

describe('idempotency records (decision 3)', () => {
  it('outcomes survive a restart through a JSON round trip: the same keys replay with no request to eBay', async () => {
    const rig = makeRig()
    const idempotency = jsonStore<any>()
    const pendingCreates = jsonStore<any>()
    const first = restarted(rig, { idempotency, pendingCreates })
    const on = (op: AdapterOperation, input: unknown, adapter = first) => callOperation(adapter, op, rig.ctx, input as never) as Promise<Result<any>>
    const draft = draftOf()
    const created = value(await on('listing.create', { idempotencyKey: 'create-key-1', draft, publish: true })) as { listing: RemoteListing }
    const updated = value(await on('listing.update', { idempotencyKey: 'update-key-1', ref: created.listing.ref, expectedRemoteRevision: created.listing.remoteRevision, patch: { title: 'Renamed' } })) as { listing: RemoteListing }
    const priced = value(await on('listing.set_price', { idempotencyKey: 'price-key-1', ref: created.listing.ref, expectedRemoteRevision: updated.listing.remoteRevision, price: { minor: '2100', currency: 'EUR' } })) as { listing: RemoteListing }
    const counted = value(await on('listing.set_quantity', { idempotencyKey: 'qty-key-001', ref: created.listing.ref, expectedRemoteRevision: priced.listing.remoteRevision, quantity: 4 })) as { listing: RemoteListing }
    const ended = value(await on('listing.end', { idempotencyKey: 'end-key-001', ref: created.listing.ref, expectedRemoteRevision: counted.listing.remoteRevision, reason: 'owner_request' })) as { listing: RemoteListing }
    const relisted = value(await on('listing.relist', { idempotencyKey: 'relist-key-1', ref: created.listing.ref, expectedRemoteRevision: ended.listing.remoteRevision })) as { listing: RemoteListing }
    expect(idempotency.size()).toBe(6)
    expect(pendingCreates.size()).toBe(1)

    const second = restarted(rig, { idempotency, pendingCreates })
    const from = rig.fake.requests.length
    const replays = [
      await on('listing.create', { idempotencyKey: 'create-key-1', draft, publish: true }, second),
      await on('listing.update', { idempotencyKey: 'update-key-1', ref: created.listing.ref, expectedRemoteRevision: created.listing.remoteRevision, patch: { title: 'Renamed' } }, second),
      await on('listing.set_price', { idempotencyKey: 'price-key-1', ref: created.listing.ref, expectedRemoteRevision: updated.listing.remoteRevision, price: { minor: '2100', currency: 'EUR' } }, second),
      await on('listing.set_quantity', { idempotencyKey: 'qty-key-001', ref: created.listing.ref, expectedRemoteRevision: priced.listing.remoteRevision, quantity: 4 }, second),
      await on('listing.end', { idempotencyKey: 'end-key-001', ref: created.listing.ref, expectedRemoteRevision: counted.listing.remoteRevision, reason: 'owner_request' }, second),
      await on('listing.relist', { idempotencyKey: 'relist-key-1', ref: created.listing.ref, expectedRemoteRevision: ended.listing.remoteRevision }, second),
    ].map((r) => value(r) as { replayed: boolean; listing: RemoteListing })
    expect(replays.map((r) => r.replayed)).toEqual([true, true, true, true, true, true])
    expect(replays[5]!.listing).toEqual(relisted.listing)
    expect(rig.fake.requests.length).toBe(from)
  })

  it('a record store that cannot be READ is a retryable unavailable with a known outcome, before any write; every write operation', async () => {
    const rig = makeRig()
    const { listing } = await make(rig)
    const broken = restarted(rig, { idempotency: { get: () => { throw new Error('db down') }, set: () => undefined }, pendingCreates: jsonStore<any>() })
    const from = rig.fake.requests.length
    const input = { ref: listing.ref, expectedRemoteRevision: listing.remoteRevision }
    const results = await Promise.all([
      callOperation(broken, 'listing.create', rig.ctx, { idempotencyKey: key(), draft: draftOf(), publish: true }),
      callOperation(broken, 'listing.update', rig.ctx, { idempotencyKey: key(), ...input, patch: { title: 'X title' } }),
      callOperation(broken, 'listing.set_price', rig.ctx, { idempotencyKey: key(), ...input, price: { minor: '100', currency: 'EUR' } }),
      callOperation(broken, 'listing.set_quantity', rig.ctx, { idempotencyKey: key(), ...input, quantity: 2 }),
      callOperation(broken, 'listing.end', rig.ctx, { idempotencyKey: key(), ...input, reason: 'owner_request' }),
      callOperation(broken, 'listing.relist', rig.ctx, { idempotencyKey: key(), ...input }),
    ])
    for (const r of results) expect(errorOf(r)).toMatchObject({ code: 'unavailable', retryable: true, outcomeUnknown: false, providerCode: 'store_unavailable' })
    expect(rig.fake.requests.length).toBe(from)
    // Same for the remembered offer id of a create.
    const pendingBroken = restarted(rig, { idempotency: jsonStore<any>(), pendingCreates: { get: () => { throw new Error('db down') }, set: () => undefined } })
    const f2 = rig.fake.requests.length
    expect(errorOf(await callOperation(pendingBroken, 'listing.create', rig.ctx, { idempotencyKey: key(), draft: draftOf(), publish: true }))).toMatchObject({ code: 'unavailable', providerCode: 'store_unavailable', outcomeUnknown: false })
    expect(writes(rig, f2)).toEqual([])
  })

  it('a record store that cannot be WRITTEN does not fail an applied write; a retry then finds the published offer and reports a duplicate, not a second listing', async () => {
    const rig = makeRig()
    const failing = restarted(rig, {
      idempotency: { get: () => undefined, set: () => { throw new Error('db down') } },
      pendingCreates: { get: () => undefined, set: () => { throw new Error('db down') } },
    })
    const draft = draftOf()
    const k = key()
    const created = value(await callOperation(failing, 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true })) as { listing: RemoteListing }
    expect(created.listing.state).toBe('active')
    const retry = errorOf(await callOperation(failing, 'listing.create', rig.ctx, { idempotencyKey: k, draft, publish: true }))
    expect(retry).toMatchObject({ code: 'duplicate', existingRemoteId: draft.sku })
    expect(rig.fake.offers()).toHaveLength(1)
  })
})

describe('orders', () => {
  it('maps an order to money in minor units, a hashed buyer reference and a country; no name, address, e-mail, phone or username leaves', async () => {
    const rig = makeRig()
    const id = rig.fake.seedOrder({ lines: [{ sku: 'SKU1', quantity: 2, price: '10.00' }, { sku: null, legacyItemId: '110000000042', quantity: 1, price: '5.50', title: 'Other' }], username: 'fake_buyer_1', country: 'FI' })
    const page = value(await call(rig, 'orders.list', {})) as { items: any[]; nextCursor: string | null }
    const order = page.items[0]
    expect(order).toMatchObject({ externalOrderId: id, payment: 'paid', cancellation: 'none', fulfilment: 'unfulfilled', total: { minor: '2550', currency: 'EUR' } })
    expect(order.lines.map((l: any) => [l.externalListingId, l.sku, l.quantity, l.unitPrice])).toEqual([['SKU1', 'SKU1', 2, { minor: '1000', currency: 'EUR' }], ['110000000042', null, 1, { minor: '550', currency: 'EUR' }]])
    expect(order.buyer.countryCode).toBe('FI')
    expect(order.buyer.ref).toMatch(/^b[0-9a-f]{16}$/)
    expect(Object.keys(order.buyer).sort()).toEqual(['countryCode', 'ref'])
    const text = JSON.stringify(page)
    for (const decoy of [...FAKE_BUYER_DECOYS, 'fake_buyer_1']) expect(text).not.toContain(decoy)
    expect(order.paidAt).not.toBeNull()
  })

  it('maps the statuses it knows and refuses a word it does not know (internal, known outcome) instead of guessing', async () => {
    const rig = makeRig()
    const a = rig.fake.seedOrder({ paymentStatus: 'PENDING', fulfilmentStatus: 'FULFILLED', cancelState: 'CANCEL_REQUESTED' })
    const got = value(await call(rig, 'orders.get', { externalOrderId: a })) as any
    expect(got).toMatchObject({ payment: 'pending', fulfilment: 'shipped', cancellation: 'requested', paidAt: null })
    const b = rig.fake.seedOrder({ paymentStatus: 'WEIRD_WORD' })
    expect(errorOf(await call(rig, 'orders.get', { externalOrderId: b }))).toMatchObject({ code: 'internal', providerCode: 'order_unmappable_payment', outcomeUnknown: false })
  })

  it('asks for the last 90 days by default and for the two-year horizon at most, with the filter eBay requires', async () => {
    const rig = makeRig()
    const day = 24 * 3600 * 1000
    const now = rig.fake.clock.now().getTime()
    const old = rig.fake.seedOrder({ updatedAt: now - 100 * day })
    const recent = rig.fake.seedOrder({ updatedAt: now - 80 * day })
    const got = (value(await call(rig, 'orders.list', {})) as { items: any[] }).items.map((o) => o.externalOrderId)
    expect(got).toEqual([recent])
    expect(got).not.toContain(old)
    const first = rig.fake.requests.find((r) => r.path.endsWith('/order'))!
    expect(first.query.filter).toBe(`lastmodifieddate:[${new Date(Math.floor(now / 1000) * 1000 - 90 * day).toISOString()}..${new Date(Math.floor(now / 1000) * 1000).toISOString()}]`)
    const since = (value(await call(rig, 'orders.list', { updatedSince: new Date(now - 100 * day).toISOString() })) as { items: any[] }).items.map((o) => o.externalOrderId)
    expect(since).toEqual([old, recent])
    // A start further back than two years is clamped, not refused by eBay (error 30830).
    value(await call(rig, 'orders.list', { updatedSince: new Date(now - 5 * 365 * day).toISOString() }))
    const last = rig.fake.requests.filter((r) => r.path.endsWith('/order')).at(-1)!
    expect(Date.parse(/\[(.+?)\.\./.exec(last.query.filter!)![1]!)).toBeGreaterThan(now - 2 * 365 * day)
  })

  it('pages by offset with limit at most 200 and the upper bound frozen at the first page', async () => {
    const rig = makeRig()
    const ids = Array.from({ length: 7 }, (_, i) => rig.fake.seedOrder({ updatedAt: rig.fake.clock.now().getTime() - (10 - i) * 60_000 }))
    const got: string[] = []
    let cursor: string | null = null
    const bounds = new Set<string>()
    for (let i = 0; i < 6; i += 1) {
      const page = value(await call(rig, 'orders.list', { page: { cursor, limit: 3 } })) as { items: any[]; nextCursor: string | null }
      got.push(...page.items.map((o) => o.externalOrderId))
      rig.fake.clock.advance(30) // time passing between pages must not move the window
      if (page.nextCursor === null) break
      expect(page.nextCursor).toMatch(/^o\d+\.\d{10}$/)
      cursor = page.nextCursor
    }
    expect(got).toEqual(ids)
    for (const r of rig.fake.requests.filter((x) => x.path.endsWith('/order'))) bounds.add(r.query.filter!.split('..')[1]!)
    expect(bounds.size).toBe(1)
    expect(rig.fake.requests.filter((x) => x.path.endsWith('/order')).map((r) => [r.query.limit, r.query.offset])).toEqual([['3', '0'], ['3', '3'], ['3', '6']])
    value(await call(rig, 'orders.list', { page: { limit: 200 } }))
    expect(rig.fake.requests.filter((x) => x.path.endsWith('/order')).at(-1)!.query.limit).toBe('200')
  })

  it('reconcile.orders: found, missing, and an unreadable one as an error item', async () => {
    const rig = makeRig()
    const a = rig.fake.seedOrder()
    const b = rig.fake.seedOrder()
    rig.fake.failOrder(b)
    const { items } = value(await call(rig, 'reconcile.orders', { externalOrderIds: [a, 'no-such-order-zz', b] })) as { items: any[] }
    expect(items.map((i) => i.outcome)).toEqual(['found', 'missing', 'error'])
    expect(items[2].error.code).toBe('unavailable')
  })
})

describe('reads of listings', () => {
  it('maps the listing states: published active, withdrawn inactive (never draft), out of stock sold, anything else unknown', async () => {
    const rig = makeRig()
    rig.fake.seedOffer({ sku: 'STATEA', status: 'PUBLISHED' })
    rig.fake.seedOffer({ sku: 'STATEB', status: 'UNPUBLISHED' })
    rig.fake.seedOffer({ sku: 'STATEC', status: 'PUBLISHED' })
    rig.fake.drift('STATEC', { listingStatus: 'OUT_OF_STOCK' })
    rig.fake.seedOffer({ sku: 'STATED', status: 'PUBLISHED' })
    rig.fake.drift('STATED', { listingStatus: 'SOMETHING_NEW' })
    const state = async (sku: string) => (value(await call(rig, 'listing.get', { ref: { listingId: sku, offerId: null } })) as RemoteListing).state
    expect([await state('STATEA'), await state('STATEB'), await state('STATEC'), await state('STATED')]).toEqual(['active', 'inactive', 'sold', 'unknown'])
  })

  it('lists inventory by page of items with an offer on this marketplace only', async () => {
    const rig = makeRig()
    const made = [(await make(rig)).draft.sku, (await make(rig)).draft.sku, (await make(rig)).draft.sku]
    rig.fake.seedOffer({ sku: 'OTHERSITE', marketplaceId: 'EBAY_US' })
    rig.fake.seedOffer({ sku: 'NOOFFER' })
    rig.fake.deleteOffer('NOOFFER')
    const skus: string[] = []
    const cursors: (string | null)[] = []
    let cursor: string | null = null
    for (let i = 0; i < 10; i += 1) {
      const page = value(await call(rig, 'listing.list', { page: { cursor, limit: 2 } })) as { items: RemoteListing[]; nextCursor: string | null }
      skus.push(...page.items.map((l) => l.ref.listingId))
      cursors.push(page.nextCursor)
      if (page.nextCursor === null) break
      cursor = page.nextCursor
    }
    expect(skus.sort()).toEqual([...made].sort())
    expect(cursors.at(-1)).toBeNull()
    const listed = rig.fake.requests.filter((r) => r.path.endsWith('/inventory_item') && r.method === 'GET')
    expect(listed.map((r) => r.query.offset)).toEqual(['0', '1', '2'].slice(0, listed.length)) // the offset is a page number
  })

  it('reconcile.listings finds, misses and reports an unreadable listing per item', async () => {
    const rig = makeRig()
    const { listing } = await make(rig)
    const sick = await make(rig)
    rig.fake.failListing(sick.draft.sku)
    const { items } = value(await call(rig, 'reconcile.listings', { refs: [listing.ref, { listingId: 'GONE1', offerId: null }, { listingId: 'not-a-sku', offerId: null }, sick.listing.ref] })) as { items: any[] }
    expect(items.map((i) => i.outcome)).toEqual(['found', 'missing', 'missing', 'error'])
    expect(items[3].error.code).toBe('unavailable')
  })
})

describe('taxonomy and policies', () => {
  it('searches with paths, reads a category and its aspects, lists conditions and policies', async () => {
    const rig = makeRig()
    const found = value(await call(rig, 'taxonomy.search_categories', { query: 'mug' })) as { items: any[] }
    expect(found.items).toEqual([{ id: '11', name: 'Mugs & Cups', path: ['Home & Garden', 'Mugs & Cups'], leaf: true }])
    const category = value(await call(rig, 'taxonomy.get_category', { categoryId: '1' })) as any
    expect(category).toMatchObject({ id: '1', leaf: false, childIds: ['11', '12'] })
    expect((value(await call(rig, 'taxonomy.get_category', { categoryId: '11' })) as any).parentId).toBe('1')
    expect(errorOf(await call(rig, 'taxonomy.get_category', { categoryId: '98765' })).code).toBe('not_found')
    const attributes = value(await call(rig, 'taxonomy.get_attributes', { categoryId: '11' })) as any[]
    expect(attributes.find((a) => a.key === 'Brand')).toMatchObject({ required: true, kind: 'text', maxLength: 65 })
    expect(attributes.find((a) => a.key === 'Color')).toMatchObject({ required: false, kind: 'enum', multiValued: true, allowedValues: ['Blue', 'Red', 'Green'], allowCustomValues: false })
    expect((value(await call(rig, 'taxonomy.get_conditions', {})) as any[]).map((c) => c.code)).toContain('NEW')
    expect((value(await call(rig, 'taxonomy.get_policies', { kind: 'payment' })) as any[])).toEqual([{ id: '6001', kind: 'payment', name: 'Immediate payment', isDefault: false }])
    expect((value(await call(rig, 'taxonomy.get_policies', { kind: 'fulfilment' })) as any[])[0].id).toBe('6002')
    expect((value(await call(rig, 'taxonomy.get_policies', { kind: 'returns' })) as any[])[0].id).toBe('6003')
    const locations = value(await call(rig, 'taxonomy.get_policies', { kind: 'location' })) as any[]
    expect(locations).toEqual([{ id: 'warehouse1', kind: 'location', name: 'Main warehouse', isDefault: false }])
    expect(JSON.stringify(locations)).not.toContain('Decoy')
    expect(value(await call(rig, 'taxonomy.get_policies', { kind: 'shipping' }))).toEqual([])
    const policyCall = rig.fake.requests.find((r) => r.path.endsWith('/payment_policy'))!
    expect(policyCall.query.marketplace_id).toBe('EBAY_DE')
  })

  it('taxonomy needs the account marketplace and never a default', async () => {
    const rig = makeRig({ region: null })
    expect(errorOf(await call(rig, 'taxonomy.search_categories', { query: 'mug' })).issues?.[0]?.path).toBe('region')
    expect(errorOf(await call(rig, 'taxonomy.get_policies', { kind: 'payment' })).issues?.[0]?.path).toBe('region')
    expect(rig.fake.requests).toEqual([])
  })

  it('uses an application token (client credentials, base scope) cached until shortly before expiry, never the seller token', async () => {
    const seen: { url: string; body: string; auth: string }[] = []
    const rig: Rig = makeRig({ adapter: { fetch: (url, init) => { if (url.endsWith(EBAY_TOKEN_PATH)) seen.push({ url, body: String(init.body), auth: (init.headers as Record<string, string>).authorization! }); return rig.fake.fetch(url, init) } } })
    const tokenCalls = () => rig.fake.requests.filter((r) => r.path === EBAY_TOKEN_PATH).length
    value(await call(rig, 'taxonomy.search_categories', { query: 'mug' }))
    value(await call(rig, 'taxonomy.get_attributes', { categoryId: '11' }))
    expect(tokenCalls()).toBe(1)
    expect(new URLSearchParams(seen[0]!.body).get('grant_type')).toBe('client_credentials')
    expect(new URLSearchParams(seen[0]!.body).get('scope')).toBe(EBAY_APP_SCOPE)
    const seller = rig.vault.secrets()[0]!.accessToken
    for (const r of rig.fake.requests.filter((x) => x.path.startsWith('/commerce/taxonomy'))) expect(r.status).toBe(200)
    expect(JSON.stringify(seen)).not.toContain(seller)
    rig.fake.clock.advance(6000)
    value(await call(rig, 'taxonomy.search_categories', { query: 'plate' }))
    expect(tokenCalls()).toBe(1) // 6000 s of a 7200 s token: still cached
    rig.fake.clock.advance(1000)
    value(await call(rig, 'taxonomy.search_categories', { query: 'paint' }))
    expect(tokenCalls()).toBe(2) // within the five minute margin: renewed
    expect(rig.fake.requests.filter((r) => r.path.startsWith('/sell/')).length).toBe(0) // taxonomy never touches the seller APIs
  })

  it('a refused application keyset is a retryable unavailable, not a reason to reconnect the account', async () => {
    const rig = makeRig()
    rig.fake.fault({ method: 'POST', path: new RegExp(`^${EBAY_TOKEN_PATH}$`), kind: 'status', status: 401 })
    expect(errorOf(await call(rig, 'taxonomy.search_categories', { query: 'mug' }))).toMatchObject({ code: 'unavailable', retryable: true, providerCode: 'app_credentials_rejected' })
    value(await call(rig, 'taxonomy.search_categories', { query: 'mug' }))
  })
})

describe('environments', () => {
  it('the sandbox account uses the sandbox host family and the sandbox keyset only', async () => {
    const rig = makeRig({ environment: 'sandbox' })
    await make(rig)
    value(await call(rig, 'taxonomy.search_categories', { query: 'mug' }))
    value(await call(rig, 'orders.list', {}))
    expect(new Set(rig.fake.requests.map((r) => r.host))).toEqual(new Set([new URL(EBAY_API_HOSTS.sandbox).host]))
    expect(rig.fake.requests.some((r) => r.path === EBAY_TOKEN_PATH)).toBe(true)
    const prod = makeRig()
    value(await call(prod, 'orders.list', {}))
    expect(new Set(prod.fake.requests.map((r) => r.host))).toEqual(new Set([new URL(EBAY_API_HOSTS.production).host]))
  })

  it('the manifest lists only configured environments and an account in another one is refused, through the gate and directly', async () => {
    const full = makeRig()
    expect(full.adapter.manifest.environments).toEqual(['sandbox', 'production'])
    const only = makeRig({ environment: 'sandbox', adapter: { keysets: { production: full.fake.keysets.production! } } })
    expect(only.adapter.manifest.environments).toEqual(['production'])
    expect(errorOf(await call(only, 'orders.list', {})).issues?.[0]?.code).toBe('environment_unsupported')
    const direct = (await only.adapter.listOrders!(only.ctx, {})) as Result<unknown>
    expect(errorOf(direct).issues?.[0]?.code).toBe('environment_unsupported')
    expect(only.fake.requests).toEqual([])
  })
})

describe('auth', () => {
  it('begin builds the consent URL with exactly the four seller scopes, the RuName and the state; it cannot widen them', async () => {
    const rig = makeRig()
    const start = value(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/api/oauth/callback', state: 'state-0123456789' })) as { authorizationUrl: string; state: string }
    const url = new URL(start.authorizationUrl)
    expect(url.origin + url.pathname).toBe('https://auth.ebay.com/oauth2/authorize')
    expect(url.searchParams.get('scope')!.split(' ')).toEqual([...EBAY_SCOPES])
    expect(EBAY_SCOPES).toHaveLength(4)
    expect(EBAY_SCOPES[3]).toBe('https://api.ebay.com/oauth/api_scope/commerce.identity.readonly')
    expect(url.searchParams.get('client_id')).toBe(rig.fake.keysets.production!.clientId)
    expect(url.searchParams.get('redirect_uri')).toBe(rig.fake.keysets.production!.ruName)
    expect(url.searchParams.get('state')).toBe('state-0123456789')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(start.authorizationUrl).not.toContain(rig.fake.keysets.production!.clientSecret)
    const sandbox = makeRig({ environment: 'sandbox' })
    const sb = value(await call(sandbox, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789' })) as { authorizationUrl: string }
    expect(new URL(sb.authorizationUrl).origin).toBe('https://auth.sandbox.ebay.com')
    expect(new URL(sb.authorizationUrl).searchParams.get('client_id')).toBe(sandbox.fake.keysets.sandbox!.clientId)
    const wide = errorOf(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789', scopes: [...EBAY_SCOPES, 'https://api.ebay.com/oauth/api_scope/sell.finances'] }))
    expect(wide.code).toBe('validation_rejected')
    expect(rig.fake.requests).toEqual([])
  })

  it('complete exchanges the code with the secret only in the Basic header, stores the grant in the vault and returns neither code nor tokens', async () => {
    const seen: { body: string; auth: string }[] = []
    const rig: Rig = makeRig({ adapter: { fetch: (url, init) => { if (url.endsWith(EBAY_TOKEN_PATH)) seen.push({ body: String(init.body), auth: (init.headers as Record<string, string>).authorization! }); return rig.fake.fetch(url, init) } } })
    const k = rig.fake.keysets.production!
    const start = value(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789' })) as { authorizationUrl: string }
    const code = rig.fake.authorize(start.authorizationUrl)
    const grant = value(await call(rig, 'auth.complete', { code, state: 'state-0123456789', redirectUri: 'https://app.example.test/cb' })) as any
    expect(grant.grantedScopes).toEqual([...EBAY_SCOPES])
    expect(grant.externalAccountId).toBe('fakeuser01')
    expect(text0(grant)).not.toContain('decoy_username')
    expect(grant.credentialRef).not.toBe('ebay/initial')
    const text = JSON.stringify(grant)
    expect(text).not.toContain(code)
    const stored = (await rig.vault.read(grant.credentialRef)) as any
    expect(stored.secrets.accessToken.length).toBeGreaterThan(10)
    expect(text).not.toContain(stored.secrets.accessToken)
    expect(text).not.toContain(stored.secrets.refreshToken)
    expect(seen[0]!.auth).toBe(`Basic ${btoa(`${k.clientId}:${k.clientSecret}`)}`)
    expect(seen[0]!.body).not.toContain(k.clientSecret)
    expect(new URLSearchParams(seen[0]!.body).get('redirect_uri')).toBe(k.ruName)
    // The stored credential works for the seller APIs.
    const ctx: AccountContext = { ...rig.ctx, scope: { ...rig.ctx.scope, credentialRef: grant.credentialRef } }
    expect(errorOf(await call(rig, 'listing.get', { ref: { listingId: 'NOSUCHSKU1', offerId: null } }, ctx)).code).toBe('not_found')
    // A code is single use; a wrong code is auth_expired.
    expect(errorOf(await call(rig, 'auth.complete', { code, state: 'state-0123456789', redirectUri: 'https://app.example.test/cb' })).code).toBe('auth_expired')
  })

  it('a connect whose token lacks the identity scope is refused and nothing is stored; a different seller shows as a different external id', async () => {
    const rig = makeRig()
    const url = (value(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789', scopes: [...EBAY_SCOPES.slice(0, 3)] })) as { authorizationUrl: string }).authorizationUrl
    const refs = rig.vault.refs().length
    const refused = errorOf(await call(rig, 'auth.complete', { code: rig.fake.authorize(url), state: 'state-0123456789', redirectUri: 'https://app.example.test/cb' }))
    expect(refused.code).toBe('auth_expired')
    expect(rig.vault.refs()).toHaveLength(refs)

    const full = (value(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789' })) as { authorizationUrl: string }).authorizationUrl
    const first = value(await call(rig, 'auth.complete', { code: rig.fake.authorize(full), state: 'state-0123456789', redirectUri: 'https://app.example.test/cb' })) as any
    rig.fake.setUser('anothereBayUser')
    const second = value(await call(rig, 'auth.complete', { code: rig.fake.authorize(full), state: 'state-0123456789', redirectUri: 'https://app.example.test/cb' })) as any
    expect(first.externalAccountId).toBe('fakeuser01')
    expect(second.externalAccountId).toBe('anothereBayUser')
    expect(JSON.stringify([first, second])).not.toContain('decoy_username')
  })

  it('without a scope in the token answer the grant is stored with the scopes that were asked for', async () => {
    const rig = makeRig()
    rig.fake.omitScopeInTokenAnswer(true)
    const start = value(await call(rig, 'auth.begin', { redirectUri: 'https://app.example.test/cb', state: 'state-0123456789' })) as { authorizationUrl: string }
    const grant = value(await call(rig, 'auth.complete', { code: rig.fake.authorize(start.authorizationUrl), state: 'state-0123456789', redirectUri: 'https://app.example.test/cb' })) as any
    expect(grant.grantedScopes).toEqual([...EBAY_SCOPES])
  })

  it('refresh stores a NEW reference, keeps the refresh token usable and can be repeated', async () => {
    const rig = makeRig()
    const first = value(await call(rig, 'auth.refresh', {})) as any
    expect(first.credentialRef).not.toBe('ebay/initial')
    expect(first.grantedScopes).toEqual([...EBAY_SCOPES])
    const second = value(await call(rig, 'auth.refresh', {})) as any
    expect(second.credentialRef).not.toBe(first.credentialRef)
    expect(JSON.stringify([first, second])).not.toMatch(/fakeaccess|fakerefresh/)
    expect(errorOf(await call(rig, 'listing.get', { ref: { listingId: 'NOSUCHSKU1', offerId: null } }, { ...rig.ctx, scope: { ...rig.ctx.scope, credentialRef: 'ebay/unknown' } })).code).toBe('auth_expired')
  })

  it('health: healthy, missing scopes reported, a token without the account scope, no business policies, expired and revoked tokens', async () => {
    const healthy = value(await call(makeRig(), 'auth.health', {})) as any
    expect(healthy).toMatchObject({ status: 'healthy', missingScopes: [], reason: null })

    const lacking = makeRig({ scopes: EBAY_SCOPES.slice(0, 2) })
    expect(value(await call(lacking, 'auth.health', {}))).toMatchObject({ status: 'degraded', reason: 'scope_missing', missingScopes: [EBAY_SCOPES[2], EBAY_SCOPES[3]] })

    const inventoryOnly = makeRig({ scopes: [EBAY_SCOPES[0]] })
    expect(value(await call(inventoryOnly, 'auth.health', {}))).toMatchObject({ status: 'degraded', reason: 'scope_missing', missingScopes: [EBAY_SCOPES[1]] })

    // The vault says the grant has the identity scope but the token does not: the identity probe is refused.
    const noIdentity = makeRig({ scopes: EBAY_SCOPES.slice(0, 3) })
    const secrets = noIdentity.vault.secrets()[0]!
    await noIdentity.vault.write('ebay/initial', { ...secrets, scopes: [...EBAY_SCOPES] })
    expect(value(await call(noIdentity, 'auth.health', {}))).toMatchObject({ status: 'degraded', reason: 'scope_missing', missingScopes: [EBAY_SCOPES[3]] })

    const other = makeRig()
    other.fake.setUser('someoneelse')
    expect(value(await call(other, 'auth.health', {}))).toMatchObject({ status: 'degraded', reason: 'identity_mismatch' })

    const wider = makeRig({ scopes: [...EBAY_SCOPES, 'https://api.ebay.com/oauth/api_scope/sell.finances'] })
    expect(value(await call(wider, 'auth.health', {}))).toMatchObject({ status: 'degraded', reason: 'scope_unexpected' })

    const noPolicies = makeRig()
    noPolicies.fake.optedInPrograms([])
    expect(value(await call(noPolicies, 'auth.health', {}))).toMatchObject({ status: 'degraded', reason: 'policies_not_enabled' })

    const revoked = makeRig()
    revoked.fake.revokeTokens()
    expect(value(await call(revoked, 'auth.health', {}))).toMatchObject({ status: 'reauth_required', reason: 'token_expired' })

    const expired = makeRig()
    expired.fake.clock.advance(7300)
    const from = expired.fake.requests.length
    expect(value(await call(expired, 'auth.health', {}))).toMatchObject({ status: 'reauth_required', reason: 'token_expired' })
    expect(expired.fake.requests.length).toBe(from)
    expect(errorOf(await call(expired, 'orders.list', {})).code).toBe('auth_expired')
    expect(expired.fake.requests.length).toBe(from)
  })
})

describe('error mapping', () => {
  it('429, 503, 401, a network failure on a read, and a lost answer on a write', async () => {
    const rig = makeRig()
    const read = { method: 'GET', path: /\/sell\/fulfillment\/v1\/order$/ }
    rig.fake.fault({ ...read, kind: 'status', status: 429, retryAfter: 9 })
    expect(errorOf(await call(rig, 'orders.list', {}))).toMatchObject({ code: 'rate_limited', retryable: true, retryAfterSeconds: 9 })
    rig.fake.fault({ ...read, kind: 'status', status: 503 })
    expect(errorOf(await call(rig, 'orders.list', {}))).toMatchObject({ code: 'unavailable', retryable: true, outcomeUnknown: false })
    rig.fake.fault({ ...read, kind: 'status', status: 401 })
    expect(errorOf(await call(rig, 'orders.list', {}))).toMatchObject({ code: 'auth_expired', retryable: false })
    rig.fake.fault({ ...read, kind: 'network' })
    expect(errorOf(await call(rig, 'orders.list', {}))).toMatchObject({ code: 'unavailable', providerCode: 'network', outcomeUnknown: false })
    value(await call(rig, 'orders.list', {}))

    const w = makeRig()
    w.fake.fault({ method: 'PUT', path: /inventory_item/, kind: 'network' })
    expect(errorOf(await call(w, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))).toMatchObject({ code: 'timeout_after_write', outcomeUnknown: true })
    w.fake.fault({ method: 'PUT', path: /inventory_item/, kind: 'status', status: 502 })
    expect(errorOf(await call(w, 'listing.create', { idempotencyKey: key(), draft: draftOf(), publish: true }))).toMatchObject({ code: 'internal', outcomeUnknown: true })
  })

  it('a malformed answer to a write has an unknown outcome and never carries provider text', async () => {
    const rig = makeRig()
    const bad = createEbayAdapter({ fetch: async (u, i) => (i.method === 'POST' && u.endsWith('/offer') ? new Response(JSON.stringify({ nothing: true }), { status: 201 }) : rig.fake.fetch(u, i)), keysets: rig.fake.keysets, vault: rig.vault, media: rig.media, now: rig.fake.clock.now })
    const error = errorOf(await callOperation(bad, 'listing.create', rig.ctx, { idempotencyKey: key(), draft: draftOf(), publish: true }))
    expect(error).toMatchObject({ code: 'internal', outcomeUnknown: true, providerCode: 'response_shape' })
  })
})
