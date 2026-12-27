// Test support for the eBay adapter: an in-memory vault, a media reader, and a fixture wiring the adapter to the fake eBay API.
import { randomUUID } from 'node:crypto'
import type { AccountContext, AccountVault, CredentialSecrets, ListingDraft } from '@marketplace/integrations'
import type { ContractFixture, ContractHarness, WriteOperationName } from '@marketplace/integrations/suite'
import { createEbayAdapter, createEbayShared, type EbayAdapterDeps, type EbayShared, type MediaReader } from '../src/index.ts'
import { ebayManifest } from '../src/manifest.ts'
import { createFakeEbay, type FaultSpec } from '../src/fake/index.ts'
import { EBAY_SCOPES } from '../src/manifest.ts'

export function memoryVault(): AccountVault & { readonly refs: () => string[]; readonly secrets: () => CredentialSecrets[] } {
  const map = new Map<string, CredentialSecrets>()
  return {
    read: async (ref) => { const s = map.get(ref); return s ? { ok: true, secrets: s } : { ok: false, code: 'credential_not_found' } },
    write: async (ref, secrets) => { map.set(ref, secrets); return { ok: true } },
    refs: () => [...map.keys()],
    secrets: () => [...map.values()],
  }
}

/** A tiny but valid-looking JPEG (the fake checks only type and size). */
export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9])
export const mediaReader = (): MediaReader & { calls: { imageId: string; accountId: string | undefined }[]; failWith: { code: 'not_found' | 'unavailable' } | null } => {
  const reader = {
    calls: [] as { imageId: string; accountId: string | undefined }[],
    failWith: null as { code: 'not_found' | 'unavailable' } | null,
    read: async (imageId: string, _signal?: AbortSignal, accountId?: string) => {
      reader.calls.push({ imageId, accountId })
      return reader.failWith ? { ok: false as const, code: reader.failWith.code } : { ok: true as const, bytes: JPEG, mimeType: 'image/jpeg' }
    },
  }
  return reader
}

let counter = 0
export function draftOf(over: Partial<ListingDraft> = {}): ListingDraft {
  counter += 1
  return {
    productId: randomUUID(), sku: `SKU${counter}`, mode: 'fixed_price', title: `Blue mug ${counter}`, description: 'A hand made mug.',
    price: { minor: '1999', currency: 'EUR' }, quantity: 5, categoryId: '11', condition: 'NEW', attributes: { Brand: 'Acme', Color: 'Blue' },
    policies: { payment: '6001', fulfilment: '6002', returns: '6003', location: 'warehouse1' },
    images: [{ imageId: randomUUID(), mimeType: 'image/jpeg', bytes: JPEG.length }], video: [],
    providerFields: { contentLanguage: 'de-DE' },
    ...over,
  }
}

export type Rig = ReturnType<typeof makeRig>
export function makeRig(opts: { adapter?: Partial<EbayAdapterDeps>; fake?: Parameters<typeof createFakeEbay>[0]; scopes?: readonly string[]; environment?: 'sandbox' | 'production'; region?: string | null; shared?: EbayShared } = {}) {
  const fake = createFakeEbay(opts.fake)
  const vault = memoryVault()
  const media = mediaReader()
  const shared = opts.shared ?? createEbayShared()
  const environment = opts.environment ?? 'production'
  const adapter = createEbayAdapter({ fetch: fake.fetch, keysets: fake.keysets, vault, media, shared, now: fake.clock.now, ...opts.adapter })
  let ref = 'ebay/initial'
  const g = fake.grant(opts.scopes, environment)
  void vault.write(ref, { accessToken: g.accessToken, refreshToken: g.refreshToken, accessExpiresAt: g.accessExpiresAt, scopes: g.scopes })
  const ctx: AccountContext = {
    accountId: randomUUID(),
    get scope() {
      // auth.refresh stores a NEW reference: follow the newest one in the vault
      const refs = vault.refs()
      ref = refs[refs.length - 1] ?? ref
      return { providerKey: 'ebay', externalAccountId: 'fakeuser01', region: opts.region === undefined ? 'EBAY_DE' : opts.region, environment, credentialRef: ref, grantedScopes: [...(opts.scopes ?? EBAY_SCOPES)] }
    },
    now: fake.clock.now,
  }
  return { fake, vault, media, adapter, ctx, shared }
}

const PUT_ITEM = /^\/sell\/inventory\/v1\/inventory_item\/[^/]+$/
const PUT_OFFER = /^\/sell\/inventory\/v1\/offer\/\d+$/
const PUBLISH = /^\/sell\/inventory\/v1\/offer\/\d+\/publish$/
const WITHDRAW = /^\/sell\/inventory\/v1\/offer\/\d+\/withdraw$/

/** The LAST write of an operation, so a fault after the write leaves the whole effect applied. */
function matcherOf(op: WriteOperationName | 'orders.list'): Omit<FaultSpec, 'kind'> {
  switch (op) {
    case 'listing.create': return { method: 'POST', path: PUBLISH }
    case 'listing.update': return { method: 'PUT', path: PUT_ITEM }
    case 'listing.set_price': return { method: 'PUT', path: PUT_OFFER }
    case 'listing.set_quantity': return { method: 'PUT', path: PUT_ITEM } // a lowered quantity writes the offer, then the item
    case 'listing.end': return { method: 'POST', path: WITHDRAW }
    case 'listing.relist': return { method: 'POST', path: PUBLISH }
    case 'orders.list': return { method: 'GET', path: /^\/sell\/fulfillment\/v1\/order$/ }
  }
}
/** Where an operation's first WRITE goes (a refused or limited call must apply nothing). */
function firstRequestOf(op: string): Omit<FaultSpec, 'kind'> {
  if (op === 'listing.create') return { method: 'PUT', path: PUT_ITEM }
  if (op === 'orders.list') return matcherOf('orders.list')
  if (op === 'listing.set_price') return matcherOf('listing.set_price')
  return matcherOf(op as WriteOperationName)
}

export const harness: ContractHarness = {
  name: 'ebay (fake eBay API)',
  manifest: ebayManifest(['sandbox', 'production']),
  // Not listed: 'auth_flow' (the suite fixes the code before auth.begin builds the consent URL: covered in ebay.test.ts) and
  // 'cursor_expired' (the adapter's cursor is an offset window and never expires).
  features: ['seed_orders', 'auth_expired', 'reject_fields', 'rate_limited', 'unavailable', 'internal_error', 'timeout_after_write', 'duplicate_order_delivery', 'short_pages', 'reconcile_item_error'],
  create(): ContractFixture {
    const rig = makeRig()
    const { fake } = rig
    return {
      adapter: rig.adapter,
      ctx: rig.ctx,
      validDraft: () => draftOf(),
      seedOrders: (count, o) => {
        const step = (o?.stepSeconds ?? 60) * 1000
        const base = fake.clock.now().getTime() - count * Math.max(step, 1000) - 10_000
        return Array.from({ length: count }, (_, i) => fake.seedOrder({ updatedAt: base + i * step, createdAt: base + i * step }))
      },
      faults: {
        timeoutAfterWrite: (op) => fake.fault({ ...matcherOf(op), kind: 'timeout_after_write' }),
        rateLimited: (op, retryAfter, msg) => fake.fault({ ...firstRequestOf(op), kind: 'status', status: 429, retryAfter, ...(msg === undefined ? {} : { text: msg }), times: 1000 }),
        waitOut: (seconds) => { fake.clearFaults(); fake.clock.advance(seconds) },
        rejectFields: (op) => fake.fault({ ...firstRequestOf(op), kind: 'status', status: 400, text: 'quantity is invalid' }),
        unavailable: (op, msg) => fake.fault({ ...firstRequestOf(op), kind: 'status', status: 503, ...(msg === undefined ? {} : { text: msg }) }),
        internalError: (op, msg) => fake.fault({ ...firstRequestOf(op), kind: 'status', status: 500, ...(msg === undefined ? {} : { text: msg }) }),
        authExpired: () => fake.revokeTokens(),
        duplicateOrderDelivery: () => fake.duplicateOrders(true),
        shortPages: (size) => fake.shortPages(size),
        reconcileItemError: (kind, id) => { if (kind === 'listing') fake.failListing(id); else fake.failOrder(id) },
      },
      searchQuery: 'p',
      secrets: [fake.keysets.sandbox!.clientSecret, fake.keysets.production!.clientSecret, ...rig.vault.secrets().flatMap((s) => [s.accessToken, s.refreshToken ?? '']), 'Decoy Buyer', 'decoy.buyer@example.com', '1 Decoy Street', 'decoy_username'].filter((s) => s.length > 0),
    }
  },
}
