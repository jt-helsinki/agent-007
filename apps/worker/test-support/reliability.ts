// A compact world for the reliability tests (task S06): the M02 mock provider behind the REAL vault-backed resolver (M03), connected accounts with live remote listings,
// paid orders, and a manual clock. Seeding uses the owner pool; the code under test uses the app role. No real provider, no network, fake keys.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { CredentialVault, Keyring, connectAccount, type Db } from '@marketplace/db'
import { callOperation, type AccountContext } from '@marketplace/integrations'
import { createManualClock, createMockProvider, type MockProvider } from '@marketplace/integrations/mock'
import { createProviderCatalog, type ProviderCatalog } from '@marketplace/integrations/providers'
import { createAccountAdapterResolver } from '../src/accounts/resolver.ts'
import type { AccountRuntime } from '../src/accounts/runtime.ts'
import type { ListingAdapterResolver } from '../src/listings/resolver.ts'
import type { WorkerServices } from '../src/media/services.ts'
import { FakeTelegramFileClient } from '../src/telegram/fake-file-client.ts'
import type { Handles } from './helpers.ts'

export const K1 = `k1:${'A'.repeat(43)}=`
export const SEC = 1000
export const MIN = 60 * SEC
export const TITLE = 'Secret brass lamp'

export type World = Awaited<ReturnType<typeof createWorld>>

/** Call in `beforeEach` after `h.reset()`. */
export async function createWorld(h: Handles) {
  await h.owner.query('create unique index if not exists workspaces_single on workspaces ((true))')
  const workspaceId = (await h.owner.query(`insert into workspaces (name) values ('reliability test') returning id`)).rows[0].id as string
  const userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'owner-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
  const clock = createManualClock()
  const mock: MockProvider = createMockProvider({ clock })
  const catalog: ProviderCatalog = createProviderCatalog({ mock })
  const vault = new CredentialVault(h.appDb, Keyring.fromEnv(K1))
  const rt: AccountRuntime = { db: h.appDb, vault, catalog, now: () => mock.clock.now() }
  const resolver: ListingAdapterResolver = createAccountAdapterResolver(rt)
  let codes = 0
  let seq = 0

  const services = (over: Partial<WorkerServices> = {}): WorkerServices => ({
    storage: null, sweepTmp: null, telegramFiles: new FakeTelegramFileClient(), derive: async () => { throw new Error('not used') }, accounts: rt, marketplace: resolver, ...over,
  })

  /** Connects a mock account the way the OAuth callback does (the adapter stores the credential in the vault, then the row is written). */
  async function connected(over: { enabled?: boolean; name?: string } = {}): Promise<string> {
    const accountId = randomUUID()
    const scope = { providerKey: 'mock', externalAccountId: `new-${accountId}`, region: 'EU', environment: 'mock' as const, credentialRef: null, grantedScopes: [] }
    const adapter = catalog.get('mock')!.create(vault.forAccount({ workspaceId, accountId }))
    const grant = await callOperation(adapter, 'auth.complete', { accountId, scope, now: () => mock.clock.now() }, { code: `mock-code-${(codes += 1)}`, state: 'S'.repeat(32), redirectUri: 'https://app.example.test/api/oauth/callback', codeVerifier: 'V'.repeat(43) })
    assert.ok(grant.ok)
    const now = mock.clock.now()
    await connectAccount(h.appDb, {
      workspaceId, actor: { type: 'user', userId }, attempt: { accountId, reconnect: false, providerKey: 'mock', environment: 'mock', region: 'EU', label: null },
      grant: { credentialRef: grant.value.credentialRef, externalAccountId: grant.value.externalAccountId, region: grant.value.region, grantedScopes: grant.value.grantedScopes, accessExpiresAt: new Date(grant.value.accessExpiresAt!) },
      manifest: JSON.parse(JSON.stringify(mock.manifest)), displayName: over.name ?? 'Mock shop', health: { status: 'healthy', reason: null, checkedAt: now }, now,
    })
    if (over.enabled !== false) await h.owner.query('update marketplace_accounts set enabled = true where id = $1', [accountId])
    // the connection time is the mock clock's, so staleness is measured on one clock
    await h.owner.query('update marketplace_accounts set connected_at = $2 where id = $1', [accountId, now])
    return accountId
  }

  /** A listing of `productId` on `accountId` that is LIVE at the provider (created through the adapter) and observed active here. */
  async function liveListing(productId: string, accountId: string, quantity: number): Promise<{ listingId: string; remoteId: string }> {
    const row = (await h.owner.query('select * from marketplace_accounts where id = $1', [accountId])).rows[0]
    const resolved = await resolver.resolve({ id: accountId, workspaceId, providerKey: row.provider_key, externalAccountId: row.external_account_id, region: row.region, environment: row.environment, credentialRef: row.credential_ref })
    assert.ok(resolved)
    const created = await resolved.adapter.createListing!({ ...(resolved.ctx as AccountContext), accountId }, { idempotencyKey: `seed-${++seq}-${randomUUID().slice(0, 6)}`, draft: mock.draft({ quantity }), publish: true })
    assert.ok(created.ok)
    const remote = created.value.listing
    const listingId = (await h.owner.query(
      `insert into listings (workspace_id, product_id, account_id, external_listing_id, external_offer_id, remote_revision, observed_state, desired_state, observed_quantity, overrides)
       values ($1, $2, $3, $4, $5, $6, 'active', 'active', $7, '{"policies":{"shipping":"ship-standard"}}'::jsonb) returning id`,
      [workspaceId, productId, accountId, remote.ref.listingId, remote.ref.offerId, remote.remoteRevision, remote.quantity],
    )).rows[0].id as string
    return { listingId, remoteId: remote.ref.listingId }
  }

  /** A product with `stock` units and a live listing on `accountId`. */
  async function liveProduct(stock: number, accountId: string): Promise<{ productId: string; listingId: string; remoteId: string }> {
    const productId = (await h.owner.query(
      `insert into products (workspace_id, sku, original_title, title, description, currency, default_price_minor, category, condition, attributes, on_hand, status)
       values ($1, $2, 'orig', $3, 'A fine item', 'EUR', 1999, 'cat-lamps', 'used', '{"colour":"red"}', $4, 'LISTED') returning id`,
      [workspaceId, `SKU-${++seq}`, TITLE, stock],
    )).rows[0].id as string
    return { productId, ...(await liveListing(productId, accountId, stock)) }
  }

  /** A paid order line of `quantity` units of the product on the account, stored directly (the sale path is called by the test). */
  async function orderLine(accountId: string, productId: string, quantity = 1): Promise<string> {
    const orderId = (await h.owner.query(`insert into customer_orders (workspace_id, account_id, external_order_id, ordered_at, currency, payment_state) values ($1, $2, $3, now(), 'EUR', 'paid') returning id`, [workspaceId, accountId, `ord-${randomUUID().slice(0, 8)}`])).rows[0].id as string
    return (await h.owner.query(`insert into order_lines (workspace_id, order_id, product_id, external_line_id, quantity, unit_price_minor, currency) values ($1, $2, $3, $4, $5, 1500, 'EUR') returning id`, [workspaceId, orderId, productId, `l-${randomUUID().slice(0, 8)}`, quantity])).rows[0].id as string
  }

  /** Seeds a paid mock order for the remote listing `listing` and moves the clock one second (each order gets its own modification instant). */
  function seed(over: { listing: string; quantity?: number; id?: string }) {
    clock.advance(SEC)
    const at = mock.clock.now().toISOString()
    return mock.remote.seedOrder({
      ...(over.id ? { externalOrderId: over.id } : {}), payment: 'paid', paidAt: at, placedAt: at, updatedAt: at, buyer: { ref: 'buyer_private_42', countryCode: 'DE' },
      lines: [{ externalLineId: `L-${++seq}`, externalListingId: over.listing, sku: 'SKU-X', title: TITLE, quantity: over.quantity ?? 1, unitPrice: { minor: '2000', currency: 'EUR' } }],
      total: { minor: String(2000 * (over.quantity ?? 1)), currency: 'EUR' },
    })
  }

  const count = async (table: string, where = 'true') => (await h.owner.query(`select count(*)::int as n from ${table} where ${where}`)).rows[0].n as number
  const onHand = async (productId: string) => (await h.owner.query('select on_hand from products where id = $1', [productId])).rows[0].on_hand as number
  const ledgerSum = async (productId: string) => (await h.owner.query(`select coalesce(sum(on_hand_delta), 0)::int as n from inventory_movements where product_id = $1`, [productId])).rows[0].n as number
  const queued = async (task: string) => (await h.owner.query(`select queue_name, key, priority, run_at, attempts, locked_at from graphile_worker.jobs where task_identifier = $1 order by id`, [task])).rows as { queue_name: string | null; key: string | null; priority: number; run_at: Date; attempts: number; locked_at: Date | null }[]
  const remoteState = (remoteId: string) => mock.remote.listings().find((l) => l.ref.listingId === remoteId)?.state

  return { h, workspaceId, userId, clock, mock, catalog, vault, rt, resolver, services, connected, liveProduct, liveListing, orderLine, seed, count, onHand, ledgerSum, queued, remoteState, db: (): Db => h.appDb }
}
