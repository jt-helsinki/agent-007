// Test support for the Etsy adapter: an in-memory vault, a media reader, and a fixture wiring the adapter to the fake Etsy API.
import { randomUUID } from 'node:crypto'
import type { AccountContext, AccountVault, CredentialSecrets, ListingDraft } from '@marketplace/integrations'
import type { ContractFixture, ContractHarness, WriteOperationName } from '@marketplace/integrations/suite'
import { createEtsyAdapter, createEtsyShared, type EtsyAdapterDeps, type MediaReader } from '../src/index.ts'
import { etsyManifest } from '../src/manifest.ts'
import { createFakeEtsy, FAKE_SCOPES, type FaultSpec } from '../src/fake/index.ts'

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
export const mediaReader = (): MediaReader & { calls: string[] } => {
  const calls: string[] = []
  return { calls, read: async (id) => { calls.push(id); return { ok: true, bytes: JPEG, mimeType: 'image/jpeg' } } }
}

let counter = 0
export function draftOf(over: Partial<ListingDraft> = {}): ListingDraft {
  counter += 1
  return {
    productId: randomUUID(), sku: `SKU-${counter}`, mode: 'fixed_price', title: `Blue mug ${counter}`, description: 'A hand made mug.',
    price: { minor: '1999', currency: 'EUR' }, quantity: 5, categoryId: '3', condition: null, attributes: { '200': 'Blue' },
    policies: { shipping: '5001', fulfilment: '7001', returns: '9001' },
    images: [{ imageId: randomUUID(), mimeType: 'image/jpeg', bytes: JPEG.length }], video: [],
    providerFields: { who_made: 'i_did', when_made: 'made_to_order', is_supply: false, tags: ['mug', 'ceramic'], materials: ['clay'] },
    ...over,
  }
}

export type Rig = ReturnType<typeof makeRig>
export function makeRig(opts: { adapter?: Partial<EtsyAdapterDeps>; fake?: Parameters<typeof createFakeEtsy>[0]; scopes?: readonly string[] } = {}) {
  const fake = createFakeEtsy(opts.fake)
  const vault = memoryVault()
  const media = mediaReader()
  const shared = createEtsyShared()
  const logs: string[] = []
  const adapter = createEtsyAdapter({ fetch: fake.fetch, key: fake.key, vault, media, shared, now: fake.clock.now, ...opts.adapter })
  let ref = 'etsy/initial'
  const g = fake.grant(opts.scopes)
  void vault.write(ref, { accessToken: g.accessToken, refreshToken: g.refreshToken, accessExpiresAt: g.accessExpiresAt, scopes: g.scopes })
  const ctx: AccountContext = {
    accountId: randomUUID(),
    get scope() {
      // auth.refresh stores a NEW reference: follow the newest one in the vault
      const refs = vault.refs()
      ref = refs[refs.length - 1] ?? ref
      return { providerKey: 'etsy', externalAccountId: String(fake.shopId), region: null, environment: 'production' as const, credentialRef: ref, grantedScopes: [...(opts.scopes ?? FAKE_SCOPES)] }
    },
    now: fake.clock.now,
  }
  return { fake, vault, media, adapter, ctx, shared, logs }
}

const POST_LISTING = /^\/shops\/\d+\/listings$/
const PATCH_LISTING = /^\/shops\/\d+\/listings\/\d+$/
const INVENTORY = /^\/listings\/\d+\/inventory$/

function matcherOf(op: WriteOperationName | 'orders.list' | 'listing.get' | 'taxonomy'): Omit<FaultSpec, 'kind'> {
  switch (op) {
    case 'listing.create': return { method: 'PATCH', path: PATCH_LISTING, body: (f) => f.state === 'active' || f.materials !== undefined }
    case 'listing.update': return { method: 'PATCH', path: PATCH_LISTING }
    case 'listing.set_price':
    case 'listing.set_quantity': return { method: 'PUT', path: INVENTORY }
    case 'listing.end': return { method: 'PATCH', path: PATCH_LISTING, body: (f) => f.state === 'inactive' }
    case 'listing.relist': return { method: 'PATCH', path: PATCH_LISTING, body: (f) => f.state === 'active' }
    case 'orders.list': return { method: 'GET', path: /^\/shops\/\d+\/receipts$/ }
    case 'listing.get': return { method: 'GET', path: /^\/listings\/\d+$/ }
    default: return { method: 'GET', path: /^\/seller-taxonomy\/nodes$/ }
  }
}

/** Where an operation's FIRST request goes (a refused or limited call must apply nothing, so these hit the first write). */
function firstRequestOf(op: string): Omit<FaultSpec, 'kind'> {
  if (op === 'listing.create') return { method: 'POST', path: POST_LISTING }
  if (op === 'orders.list') return matcherOf('orders.list')
  if (op === 'listing.set_price' || op === 'listing.set_quantity') return matcherOf(op)
  if (op === 'listing.end') return matcherOf('listing.end')
  if (op === 'listing.relist') return matcherOf('listing.relist')
  if (op === 'listing.update') return matcherOf('listing.update')
  return matcherOf('taxonomy')
}

export const harness: ContractHarness = {
  name: 'etsy (fake Etsy API)',
  manifest: etsyManifest(),
  // Not listed: 'auth_flow' (the suite's auth.begin sends no PKCE challenge, which Etsy requires: covered in etsy.test.ts) and
  // 'cursor_expired' (the adapter's cursor is an offset window and never expires).
  features: ['seed_orders', 'auth_expired', 'reject_fields', 'rate_limited', 'unavailable', 'internal_error', 'timeout_after_write', 'duplicate_order_delivery', 'short_pages', 'reconcile_item_error'],
  create(): ContractFixture {
    const rig = makeRig()
    const { fake } = rig
    let n = 0
    return {
      adapter: rig.adapter,
      ctx: rig.ctx,
      validDraft: () => draftOf(),
      seedOrders: (count, o) => {
        const step = o?.stepSeconds ?? 60
        const base = fake.clock.now().getTime() / 1000 - count * Math.max(step, 1) - 10
        return Array.from({ length: count }, (_, i) => fake.seedReceipt({ updatedAt: base + i * step, createdAt: base + i * step }))
      },
      faults: {
        timeoutAfterWrite: (op) => fake.fault({ ...matcherOf(op), kind: 'timeout_after_write' }),
        rateLimited: (op, retryAfter, msg) => fake.fault({ ...firstRequestOf(op), kind: 'status', status: 429, retryAfter, ...(msg === undefined ? {} : { text: msg }), times: 1000 }),
        waitOut: (seconds) => { fake.clearFaults(); fake.clock.advance(seconds) },
        rejectFields: (op) => fake.fault({ ...firstRequestOf(op), kind: 'status', status: 400, text: 'quantity is invalid' }),
        unavailable: (op, msg) => fake.fault({ ...firstRequestOf(op), kind: 'status', status: 503, ...(msg === undefined ? {} : { text: msg }) }),
        internalError: (op, msg) => fake.fault({ ...firstRequestOf(op), kind: 'status', status: 500, ...(msg === undefined ? {} : { text: msg }) }),
        authExpired: () => fake.revokeTokens(),
        duplicateOrderDelivery: () => fake.duplicateReceipts(true),
        shortPages: (size) => fake.shortPages(size),
        reconcileItemError: (kind, id) => { if (kind === 'listing') fake.failListing(id); else fake.failReceipt(id) },
      },
      searchQuery: 'n',
      secrets: [fake.key.keystring, fake.key.sharedSecret, ...rig.vault.secrets().flatMap((s) => [s.accessToken, s.refreshToken ?? '']), 'Decoy Buyer', 'decoy.buyer@example.com', '1 Decoy Street'].filter((s) => s.length > 0),
      dispose: () => { n += 1 },
    }
  },
}
