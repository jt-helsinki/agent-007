import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { schema as s } from '../src/index.ts'
import {
  allowSeveralWorkspaces, expectDbError, newAccount, newGraph, newLine, newListing, newMovement, newOrder, newProduct, newUser, newWorkspace, openDb, PG,
  resetTables, restoreSingleWorkspace, unique, withStockWrite,
} from './helpers.ts'

const { db, pool, close } = openDb()
// This file needs several workspaces (scope tests), which the workspaces_single index forbids: it is dropped here and ALWAYS
// restored in afterAll (catalog.test.ts, which runs next, asserts it exists; the drift check in test setup catches a crash).
beforeAll(() => allowSeveralWorkspaces(pool))
afterAll(async () => {
  await resetTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
beforeEach(() => resetTables(pool))

const never = <T>(value: unknown) => value as T

describe('workspaces and memberships', () => {
  it('rejects a version below 1', async () => {
    await expectDbError(db.insert(s.workspaces).values({ name: 'x', version: 0 }), { code: PG.check, constraint: 'workspaces_version_positive' })
  })
  it('rejects a blank name', async () => {
    for (const name of ['', '  ', '\t', '\n', '\u00a0']) {
      await expectDbError(db.insert(s.workspaces).values({ name }), { code: PG.check, constraint: 'workspaces_name_not_blank' })
    }
  })
  it('refuses a second membership of the same user and an unknown role', async () => {
    const ws = await newWorkspace(db)
    const a = await newUser(db)
    await db.insert(s.memberships).values({ workspaceId: ws.id, userId: a.id, role: 'owner' })
    await expectDbError(db.insert(s.memberships).values({ workspaceId: ws.id, userId: a.id, role: 'viewer' }), {
      code: PG.unique, constraint: 'memberships_workspace_user_unique',
    })
    const ws2 = await newWorkspace(db)
    await expectDbError(db.insert(s.memberships).values({ workspaceId: ws2.id, userId: a.id, role: never('admin') }), {
      code: PG.check, constraint: 'memberships_role_valid',
    })
  })
  it('refuses a second owner in one workspace', async () => {
    // Inside a transaction that is always rolled back.
    const ws = await newWorkspace(db)
    const client = await pool.connect()
    try {
      await client.query('begin')
      const users = await client.query(`insert into "user" (name, email) values ('A', 'a@example.test'), ('B', 'b@example.test') returning id`)
      await client.query(`insert into memberships (workspace_id, user_id, role) values ($1, $2, 'owner')`, [ws.id, users.rows[0].id])
      await client.query(`insert into memberships (workspace_id, user_id, role) values ($1, $2, 'operator')`, [ws.id, users.rows[1].id]) // other roles may repeat
      await client.query('savepoint second_owner')
      await expect(client.query(`update memberships set role = 'owner' where user_id = $1`, [users.rows[1].id])).rejects.toMatchObject({
        code: PG.unique, constraint: 'memberships_one_owner_per_workspace',
      })
    } finally {
      await client.query('rollback')
      client.release()
    }
  })
  it('allows several users (decision #158) but a Clerk user id and an e-mail address belong to one user', async () => {
    await pool.query(`insert into "user" (name, email, clerk_user_id) values ('A', 'a@example.test', 'user_clerk_a')`)
    await expect(pool.query(`insert into "user" (name, email, clerk_user_id) values ('B', 'b@example.test', 'user_clerk_b')`)).resolves.toBeTruthy()
    await expect(pool.query(`insert into "user" (name, email) values ('C', 'c@example.test'), ('D', 'd@example.test')`)).resolves.toBeTruthy() // Better Auth users have no Clerk id
    await expectDbError(pool.query(`insert into "user" (name, email, clerk_user_id) values ('E', 'e@example.test', 'user_clerk_a')`), { code: PG.unique, constraint: 'user_clerk_user_id_unique' })
    await expectDbError(pool.query(`insert into "user" (name, email) values ('F', 'a@example.test')`), { code: PG.unique })
  })
  it('refuses rows that point at a missing workspace', async () => {
    await expectDbError(
      db.insert(s.products).values({ workspaceId: '00000000-0000-4000-8000-000000000000', sku: 'X', originalTitle: 'x', currency: 'EUR' }),
      { code: PG.fk },
    )
  })
})

describe('products and stock', () => {
  it('starts at version 1 with zero stock and UNLISTED status', async () => {
    const ws = await newWorkspace(db)
    const [row] = await db.insert(s.products).values({ workspaceId: ws.id, sku: 'A', originalTitle: 'a', currency: 'EUR' }).returning()
    expect(row).toMatchObject({ version: 1, onHand: 0, reserved: 0, status: 'UNLISTED', archivedAt: null })
  })
  it('refuses negative on_hand', async () => {
    const ws = await newWorkspace(db)
    await expectDbError(newProduct(db, ws.id, { onHand: -1 }), { code: PG.check, constraint: 'products_on_hand_nonnegative' })
    const p = await newProduct(db, ws.id)
    await expectDbError(withStockWrite(db, (tx) => tx.update(s.products).set({ onHand: -1, reserved: 0 }).where(eq(s.products.id, p.id))), {
      code: PG.check, constraint: ['products_on_hand_nonnegative', 'products_reserved_within_on_hand'],
    })
  })
  it('refuses negative reserved', async () => {
    const ws = await newWorkspace(db)
    await expectDbError(newProduct(db, ws.id, { reserved: -1 }), { code: PG.check, constraint: 'products_reserved_nonnegative' })
  })
  it('refuses reserved above on_hand, on insert and on update', async () => {
    const ws = await newWorkspace(db)
    await expectDbError(newProduct(db, ws.id, { onHand: 2, reserved: 3 }), { code: PG.check, constraint: 'products_reserved_within_on_hand' })
    const p = await newProduct(db, ws.id, { onHand: 2 })
    await expectDbError(withStockWrite(db, (tx) => tx.update(s.products).set({ reserved: 3 }).where(eq(s.products.id, p.id))), {
      code: PG.check, constraint: 'products_reserved_within_on_hand',
    })
    await expectDbError(withStockWrite(db, (tx) => tx.update(s.products).set({ onHand: 1, reserved: 2 }).where(eq(s.products.id, p.id))), {
      code: PG.check, constraint: 'products_reserved_within_on_hand',
    })
  })
  it('keeps sku unique per workspace but allows the same sku elsewhere', async () => {
    const ws = await newWorkspace(db)
    const other = await newWorkspace(db)
    await newProduct(db, ws.id, { sku: 'DUP' })
    await expectDbError(newProduct(db, ws.id, { sku: 'DUP' }), { code: PG.unique, constraint: 'products_workspace_sku_unique' })
    await expect(newProduct(db, other.id, { sku: 'DUP' })).resolves.toBeDefined()
  })
  it('refuses a blank sku of any kind: empty, space, tab, newline, carriage return and no-break space', async () => {
    const ws = await newWorkspace(db)
    for (const sku of ['', ' ', '\t', '\n', '\r\n', '\u00a0', ' \t\n\u00a0 ']) {
      await expectDbError(newProduct(db, ws.id, { sku }), { code: PG.check, constraint: 'products_sku_not_blank' })
    }
    await expect(newProduct(db, ws.id, { sku: ' A ' })).resolves.toBeDefined() // content with padding is fine
  })
  it('requires an ISO-4217-shaped currency', async () => {
    const ws = await newWorkspace(db)
    await expectDbError(newProduct(db, ws.id, { currency: 'eur' }), { code: PG.check, constraint: 'products_currency_format' })
    await expectDbError(newProduct(db, ws.id, { currency: 'E1R' }), { code: PG.check, constraint: 'products_currency_format' })
    await expectDbError(newProduct(db, ws.id, { currency: 'EURO' }), { code: PG.tooLong })
    // char(3) pads a short value with a space, which the format check refuses.
    await expectDbError(newProduct(db, ws.id, { currency: 'EU' }), { code: PG.check, constraint: 'products_currency_format' })
    await expectDbError(newProduct(db, ws.id, { currency: ' EU' }), { code: PG.check, constraint: 'products_currency_format' })
    await expectDbError(newProduct(db, ws.id, { currency: 'E U' }), { code: PG.check, constraint: 'products_currency_format' })
    await expectDbError(newProduct(db, ws.id, { currency: '' }), { code: PG.check, constraint: 'products_currency_format' })
  })
  it('stores money as exact bigint minor units and refuses negative cost or price', async () => {
    const ws = await newWorkspace(db)
    const p = await newProduct(db, ws.id, { costMinor: 9_007_199_254_740_993n, defaultPriceMinor: 1999n })
    expect(p.costMinor).toBe(9_007_199_254_740_993n) // beyond Number.MAX_SAFE_INTEGER, still exact
    await expectDbError(newProduct(db, ws.id, { costMinor: -1n }), { code: PG.check, constraint: 'products_cost_nonnegative' })
    await expectDbError(newProduct(db, ws.id, { defaultPriceMinor: -1n }), { code: PG.check, constraint: 'products_default_price_nonnegative' })
  })
  it('accepts only the three product statuses', async () => {
    const ws = await newWorkspace(db)
    for (const status of ['UNLISTED', 'LISTED', 'SOLD'] as const) await newProduct(db, ws.id, { status })
    await expectDbError(newProduct(db, ws.id, { status: never('RESERVED') }), { code: PG.badEnum, message: /enum product_status/ })
  })
  it('accepts only known review statuses and object attributes', async () => {
    const ws = await newWorkspace(db)
    await expectDbError(newProduct(db, ws.id, { reviewStatus: 'whatever' }), { code: PG.check, constraint: 'products_review_status_valid' })
    await expectDbError(newProduct(db, ws.id, { attributes: never([1]) }), { code: PG.check, constraint: 'products_attributes_is_object' })
  })
  it('refuses a version below 1', async () => {
    const ws = await newWorkspace(db)
    await expectDbError(newProduct(db, ws.id, { version: 0 }), { code: PG.check, constraint: 'products_version_positive' })
  })
  it('archives a product instead of deleting it, and refuses to delete one that has history', async () => {
    const g = await newGraph(db)
    await db.update(s.products).set({ archivedAt: new Date() }).where(eq(s.products.id, g.product.id))
    await expectDbError(db.delete(s.products).where(eq(s.products.id, g.product.id)), { code: PG.deleteRestricted })
  })
})

describe('no cascading delete from products or orders to history (ON DELETE RESTRICT)', () => {
  it('refuses to delete a product referenced by an order line, a movement, a listing, an image or an AI generation', async () => {
    const g = await newGraph(db)
    const attempt = () => db.delete(s.products).where(eq(s.products.id, g.product.id))
    await expectDbError(attempt, { code: PG.deleteRestricted }) // listing + order line
    await db.delete(s.orderLines)
    await db.delete(s.listings)
    await newMovement(db, g.workspace.id, g.product.id)
    await expectDbError(attempt, { code: PG.deleteRestricted }) // ledger
    await pool.query('truncate inventory_movements')
    await db.insert(s.productImages).values({
      workspaceId: g.workspace.id, productId: g.product.id, storageKey: 'k1', sha256: 'a'.repeat(64), mime: 'image/jpeg', bytes: 10,
    })
    await expectDbError(attempt, { code: PG.deleteRestricted }) // image
    await db.delete(s.productImages)
    await db.insert(s.aiGenerations).values({
      workspaceId: g.workspace.id, productId: g.product.id, inputHash: 'h', provider: 'p', model: 'm', promptVersion: '1', schemaVersion: 1,
    })
    await expectDbError(attempt, { code: PG.deleteRestricted }) // AI generation
  })
  it('refuses to delete an order with lines, a line with a conflict, an order with financial entries, or an account with orders', async () => {
    const g = await newGraph(db)
    await expectDbError(db.delete(s.customerOrders).where(eq(s.customerOrders.id, g.order.id)), { code: PG.deleteRestricted }) // has lines
    await db.insert(s.orderConflicts).values({
      workspaceId: g.workspace.id, orderId: g.order.id, orderLineId: g.line.id, requestedQuantity: 2, allocatedQuantity: 1, unfulfilledQuantity: 1,
    })
    await expectDbError(db.delete(s.orderLines).where(eq(s.orderLines.id, g.line.id)), { code: PG.deleteRestricted }) // has a conflict
    const bare = await newOrder(db, g.workspace.id, g.account.id)
    await db.insert(s.financialEntries).values({
      workspaceId: g.workspace.id, accountId: g.account.id, orderId: bare.id, entryType: 'revenue', currency: 'EUR', amountMinor: 100n,
      effectiveAt: new Date(), source: 'test',
    })
    await expectDbError(db.delete(s.customerOrders).where(eq(s.customerOrders.id, bare.id)), { code: PG.deleteRestricted }) // has a financial entry
    await expectDbError(db.delete(s.marketplaceAccounts).where(eq(s.marketplaceAccounts.id, g.account.id)), { code: PG.deleteRestricted })
    await expectDbError(db.delete(s.workspaces).where(eq(s.workspaces.id, g.workspace.id)), { code: PG.deleteRestricted })
  })
  it('uses no CASCADE foreign key on any business table', async () => {
    const { rows } = await pool.query(`
      select conrelid::regclass::text as tbl, conname from pg_constraint
      where contype = 'f' and confdeltype in ('c', 'n', 'd') and connamespace = 'public'::regnamespace
        and conrelid::regclass::text not in ('session', 'account')`)
    expect(rows).toEqual([])
  })
})

describe('product images', () => {
  const image = (workspaceId: string, productId: string, over: Partial<typeof s.productImages.$inferInsert> = {}) =>
    db.insert(s.productImages).values({
      workspaceId, productId, storageKey: `key-${unique()}`, sha256: 'b'.repeat(64), mime: 'image/jpeg', bytes: 100, ...over,
    }).returning()

  it('allows exactly one primary image per product', async () => {
    const ws = await newWorkspace(db)
    const p1 = await newProduct(db, ws.id)
    const p2 = await newProduct(db, ws.id)
    await image(ws.id, p1.id, { isPrimary: true })
    await image(ws.id, p1.id) // non-primary images are unlimited
    await image(ws.id, p1.id)
    await expectDbError(image(ws.id, p1.id, { isPrimary: true }), { code: PG.unique, constraint: 'product_images_one_primary_per_product' })
    await expect(image(ws.id, p2.id, { isPrimary: true })).resolves.toBeDefined() // another product may have its own
  })
  it('refuses promoting a second image to primary', async () => {
    const ws = await newWorkspace(db)
    const p = await newProduct(db, ws.id)
    await image(ws.id, p.id, { isPrimary: true })
    const [second] = await image(ws.id, p.id)
    await expectDbError(db.update(s.productImages).set({ isPrimary: true }).where(eq(s.productImages.id, second!.id)), {
      code: PG.unique, constraint: 'product_images_one_primary_per_product',
    })
  })
  it('keeps storage keys unique per workspace, validates sha256, bytes and upload state', async () => {
    const ws = await newWorkspace(db)
    const p = await newProduct(db, ws.id)
    await image(ws.id, p.id, { storageKey: 'same' })
    await expectDbError(image(ws.id, p.id, { storageKey: 'same' }), { code: PG.unique, constraint: 'product_images_workspace_storage_key_unique' })
    await expectDbError(image(ws.id, p.id, { sha256: 'XYZ' }), { code: PG.check, constraint: 'product_images_sha256_format' })
    await expectDbError(image(ws.id, p.id, { sha256: 'A'.repeat(64) }), { code: PG.check, constraint: 'product_images_sha256_format' })
    await expectDbError(image(ws.id, p.id, { bytes: 0 }), { code: PG.check, constraint: 'product_images_bytes_positive' })
    await expectDbError(image(ws.id, p.id, { uploadState: 'weird' }), { code: PG.check, constraint: 'product_images_upload_state_valid' })
  })
  it('keeps the storage key, hash, size and mime immutable but lets the primary flag and state change', async () => {
    const ws = await newWorkspace(db)
    const p = await newProduct(db, ws.id)
    const [img] = await image(ws.id, p.id)
    const upd = (set: Partial<typeof s.productImages.$inferInsert>) => db.update(s.productImages).set(set).where(eq(s.productImages.id, img!.id))
    await expectDbError(upd({ storageKey: 'other' }), { code: PG.restrict, message: /storage_key is immutable/ })
    await expectDbError(upd({ sha256: 'c'.repeat(64) }), { code: PG.restrict, message: /sha256 is immutable/ })
    await expectDbError(upd({ bytes: 1 }), { code: PG.restrict, message: /bytes is immutable/ })
    await expectDbError(upd({ mime: 'image/png' }), { code: PG.restrict, message: /mime is immutable/ })
    await expect(upd({ isPrimary: true, uploadState: 'uploaded' })).resolves.toBeDefined()
  })
})

describe('ai generations', () => {
  const gen = (workspaceId: string, productId: string, over: Partial<typeof s.aiGenerations.$inferInsert> = {}) =>
    db.insert(s.aiGenerations).values({
      workspaceId, productId, inputHash: 'hash-1', provider: 'openai', model: 'm1', promptVersion: 'p1', schemaVersion: 1,
      status: 'succeeded', validatedSuggestions: { title: 't' }, ...over,
    })
  const pending = { status: 'pending', validatedSuggestions: null } as const
  const failed = { status: 'failed', validatedSuggestions: null } as const
  it('allows one pending-or-successful row per scoped input key; a failed row releases the key', async () => {
    const ws = await newWorkspace(db)
    const p = await newProduct(db, ws.id)
    await gen(ws.id, p.id)
    await expectDbError(gen(ws.id, p.id), { code: PG.unique, constraint: 'ai_generations_one_active_per_input' })
    await expectDbError(gen(ws.id, p.id, pending), { code: PG.unique, constraint: 'ai_generations_one_active_per_input' }) // already succeeded
    await expect(gen(ws.id, p.id, failed)).resolves.toBeDefined()
    await expect(gen(ws.id, p.id, failed)).resolves.toBeDefined()
    // two workers cannot both claim a new input
    await gen(ws.id, p.id, { ...pending, inputHash: 'hash-claim' })
    await expectDbError(gen(ws.id, p.id, { ...pending, inputHash: 'hash-claim' }), { code: PG.unique, constraint: 'ai_generations_one_active_per_input' })
    await db.update(s.aiGenerations).set({ status: 'failed' }).where(eq(s.aiGenerations.inputHash, 'hash-claim'))
    await expect(gen(ws.id, p.id, { ...pending, inputHash: 'hash-claim' })).resolves.toBeDefined() // released by the failure
  })
  it('scopes the key by input hash, prompt version, schema version, model, provider, product and workspace', async () => {
    const ws = await newWorkspace(db)
    const other = await newWorkspace(db)
    const p = await newProduct(db, ws.id)
    const p2 = await newProduct(db, ws.id)
    const otherProduct = await newProduct(db, other.id)
    await gen(ws.id, p.id)
    await expect(gen(ws.id, p.id, { promptVersion: 'p2' })).resolves.toBeDefined()
    await expect(gen(ws.id, p.id, { inputHash: 'hash-2' })).resolves.toBeDefined()
    await expect(gen(ws.id, p.id, { model: 'm2' })).resolves.toBeDefined()
    await expect(gen(ws.id, p.id, { schemaVersion: 2 })).resolves.toBeDefined()
    await expect(gen(ws.id, p.id, { provider: 'anthropic' })).resolves.toBeDefined()
    await expect(gen(ws.id, p2.id)).resolves.toBeDefined()
    await expect(gen(other.id, otherProduct.id)).resolves.toBeDefined()
  })
  it('requires suggestions on success, a valid status and a complete, non-negative cost in millionths', async () => {
    const ws = await newWorkspace(db)
    const p = await newProduct(db, ws.id)
    await expectDbError(gen(ws.id, p.id, { validatedSuggestions: null }), { code: PG.check, constraint: 'ai_generations_success_has_suggestions' })
    await expectDbError(gen(ws.id, p.id, { status: 'maybe' }), { code: PG.check, constraint: 'ai_generations_status_valid' })
    await expectDbError(gen(ws.id, p.id, { costMicros: 5n }), { code: PG.check, constraint: 'ai_generations_cost_pair' })
    await expectDbError(gen(ws.id, p.id, { costCurrency: 'USD' }), { code: PG.check, constraint: 'ai_generations_cost_pair' })
    await expectDbError(gen(ws.id, p.id, { costMicros: 5n, costCurrency: 'usd' }), { code: PG.check, constraint: 'ai_generations_cost_currency_format' })
    await expectDbError(gen(ws.id, p.id, { costMicros: -5n, costCurrency: 'USD' }), { code: PG.check, constraint: 'ai_generations_cost_nonnegative' })
    const [row] = await gen(ws.id, p.id, { costMicros: 1_234n, costCurrency: 'USD' }).returning()
    expect(row!.costMicros).toBe(1_234n) // 0.001234 USD: finer than any minor unit
  })
})

describe('marketplace accounts', () => {
  it('keeps provider, external account and environment unique per workspace', async () => {
    const ws = await newWorkspace(db)
    await newAccount(db, ws.id, { externalAccountId: 'shop-1', providerKey: 'etsy', environment: 'sandbox' })
    await expectDbError(newAccount(db, ws.id, { externalAccountId: 'shop-1', providerKey: 'etsy', environment: 'sandbox' }), {
      code: PG.unique, constraint: 'marketplace_accounts_provider_account_env_unique',
    })
    await expect(newAccount(db, ws.id, { externalAccountId: 'shop-1', providerKey: 'etsy', environment: 'production' })).resolves.toBeDefined()
  })
  it('validates environment, health, provider key and capabilities', async () => {
    const ws = await newWorkspace(db)
    await expectDbError(newAccount(db, ws.id, { environment: 'staging' }), { code: PG.check, constraint: 'marketplace_accounts_environment_valid' })
    await expectDbError(newAccount(db, ws.id, { health: 'great' }), { code: PG.check, constraint: 'marketplace_accounts_health_valid' })
    await expectDbError(newAccount(db, ws.id, { providerKey: 'Etsy!' }), { code: PG.check, constraint: 'marketplace_accounts_provider_key_format' })
    await expectDbError(newAccount(db, ws.id, { capabilities: never([]) }), { code: PG.check, constraint: 'marketplace_accounts_capabilities_is_object' })
  })
  it('has no column that could hold a marketplace token, secret or password (only credential_ref)', async () => {
    const { rows } = await pool.query(`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'marketplace_accounts'`)
    const names = rows.map((r) => String(r.column_name))
    expect(names).toContain('credential_ref')
    expect(names.filter((n) => /token|secret|password|api_key|credential(?!_ref)/.test(n))).toEqual([])
  })
})

describe('listings', () => {
  it('allows one managed listing per product and account', async () => {
    const g = await newGraph(db)
    await expectDbError(newListing(db, g.workspace.id, g.product.id, g.account.id), { code: PG.unique, constraint: 'listings_product_account_unique' })
    const other = await newAccount(db, g.workspace.id)
    await expect(newListing(db, g.workspace.id, g.product.id, other.id)).resolves.toBeDefined()
  })
  it('starts at inactive / unknown / idle at version 1 and accepts only the architecture state values', async () => {
    const g = await newGraph(db)
    expect(g.listing).toMatchObject({ desiredState: 'inactive', observedState: 'unknown', operationState: 'idle', version: 1, drift: false })
    const other = await newAccount(db, g.workspace.id)
    for (const observedState of ['unknown', 'draft', 'active', 'inactive', 'sold'] as const) {
      const a = await newAccount(db, g.workspace.id)
      await newListing(db, g.workspace.id, g.product.id, a.id, { observedState })
    }
    for (const operationState of ['idle', 'publishing', 'updating', 'delisting', 'failed'] as const) {
      const a = await newAccount(db, g.workspace.id)
      await newListing(db, g.workspace.id, g.product.id, a.id, { operationState })
    }
    await expectDbError(newListing(db, g.workspace.id, g.product.id, other.id, { desiredState: never('paused') }), { code: PG.badEnum, message: /enum listing_desired_state/ })
    await expectDbError(newListing(db, g.workspace.id, g.product.id, other.id, { observedState: never('live') }), { code: PG.badEnum, message: /enum listing_observed_state/ })
    await expectDbError(newListing(db, g.workspace.id, g.product.id, other.id, { operationState: never('busy') }), { code: PG.badEnum, message: /enum listing_operation_state/ })
  })
  it('refuses negative quantities, an unpaired price and currency, a bad currency and a version below 1', async () => {
    const g = await newGraph(db)
    const a = async () => newAccount(db, g.workspace.id)
    await expectDbError(newListing(db, g.workspace.id, g.product.id, (await a()).id, { desiredQuantity: -1 }), { code: PG.check, constraint: 'listings_desired_quantity_nonnegative' })
    await expectDbError(newListing(db, g.workspace.id, g.product.id, (await a()).id, { observedQuantity: -1 }), { code: PG.check, constraint: 'listings_observed_quantity_nonnegative' })
    await expectDbError(newListing(db, g.workspace.id, g.product.id, (await a()).id, { priceMinor: 100n }), { code: PG.check, constraint: 'listings_price_currency_pair' })
    await expectDbError(newListing(db, g.workspace.id, g.product.id, (await a()).id, { currency: 'EUR' }), { code: PG.check, constraint: 'listings_price_currency_pair' })
    await expectDbError(newListing(db, g.workspace.id, g.product.id, (await a()).id, { priceMinor: -1n, currency: 'EUR' }), { code: PG.check, constraint: 'listings_price_nonnegative' })
    await expectDbError(newListing(db, g.workspace.id, g.product.id, (await a()).id, { priceMinor: 1n, currency: 'eur' }), { code: PG.check, constraint: 'listings_currency_format' })
    await expectDbError(newListing(db, g.workspace.id, g.product.id, (await a()).id, { version: 0 }), { code: PG.check, constraint: 'listings_version_positive' })
  })
})

describe('listing revisions and external references', () => {
  const revision = (workspaceId: string, listingId: string, over: Partial<typeof s.listingRevisions.$inferInsert> = {}) =>
    db.insert(s.listingRevisions).values({
      workspaceId, listingId, revisionNumber: 1, productVersion: 1, payload: { title: 't' }, schemaVersion: 1, payloadHash: 'd'.repeat(64), ...over,
    }).returning()
  it('numbers revisions uniquely per listing and validates hash, versions, payload and the approval pair', async () => {
    const g = await newGraph(db)
    await revision(g.workspace.id, g.listing.id)
    await expectDbError(revision(g.workspace.id, g.listing.id), { code: PG.unique, constraint: 'listing_revisions_listing_number_unique' })
    await expectDbError(revision(g.workspace.id, g.listing.id, { revisionNumber: 0 }), { code: PG.check, constraint: 'listing_revisions_number_positive' })
    await expectDbError(revision(g.workspace.id, g.listing.id, { revisionNumber: 2, productVersion: 0 }), { code: PG.check, constraint: 'listing_revisions_product_version_positive' })
    await expectDbError(revision(g.workspace.id, g.listing.id, { revisionNumber: 2, payloadHash: 'nope' }), { code: PG.check, constraint: 'listing_revisions_payload_hash_format' })
    await expectDbError(revision(g.workspace.id, g.listing.id, { revisionNumber: 2, payload: never([]) }), { code: PG.check, constraint: 'listing_revisions_payload_is_object' })
    await expectDbError(revision(g.workspace.id, g.listing.id, { revisionNumber: 2, approvedAt: new Date() }), { code: PG.check, constraint: 'listing_revisions_approval_pair' })
  })
  it('keeps an approved payload immutable (hash, payload, numbers) while approval fields can be set', async () => {
    const g = await newGraph(db)
    const [rev] = await revision(g.workspace.id, g.listing.id)
    const upd = (set: Partial<typeof s.listingRevisions.$inferInsert>) => db.update(s.listingRevisions).set(set).where(eq(s.listingRevisions.id, rev!.id))
    await expectDbError(upd({ payload: { title: 'edited' } }), { code: PG.restrict, message: /payload is immutable/ })
    await expectDbError(upd({ payloadHash: 'e'.repeat(64) }), { code: PG.restrict, message: /payload_hash is immutable/ })
    await expectDbError(upd({ productVersion: 9 }), { code: PG.restrict, message: /product_version is immutable/ })
    await expectDbError(upd({ revisionNumber: 9 }), { code: PG.restrict, message: /revision_number is immutable/ })
    await expectDbError(upd({ schemaVersion: 9 }), { code: PG.restrict, message: /schema_version is immutable/ })
    const user = await newUser(db)
    await expect(upd({ approvedBy: user.id, approvedAt: new Date() })).resolves.toBeDefined()
  })
  it('keeps (account, type, reference) unique across listings and time, and validates the type', async () => {
    const g = await newGraph(db)
    const ref = (over: Partial<typeof s.listingExternalRefs.$inferInsert> = {}) =>
      db.insert(s.listingExternalRefs).values({ workspaceId: g.workspace.id, listingId: g.listing.id, accountId: g.account.id, refType: 'offer_id', reference: 'OFFER-1', ...over })
    await ref()
    await expectDbError(ref(), { code: PG.unique, constraint: 'listing_external_refs_account_type_reference_unique' })
    await expect(ref({ refType: 'listing_id' })).resolves.toBeDefined()
    const other = await newAccount(db, g.workspace.id)
    await expect(ref({ accountId: other.id })).resolves.toBeDefined()
    await expectDbError(ref({ refType: 'banana', reference: 'z' }), { code: PG.check, constraint: 'listing_external_refs_type_valid' })
    for (const reference of ['', ' ', '\t', '\n', '\u00a0']) {
      await expectDbError(ref({ reference }), { code: PG.check, constraint: 'listing_external_refs_reference_not_blank' })
    }
  })
})

describe('orders, lines and conflicts', () => {
  it('keeps (account, external order id) unique', async () => {
    const g = await newGraph(db)
    await newOrder(db, g.workspace.id, g.account.id, { externalOrderId: 'E-1' })
    await expectDbError(newOrder(db, g.workspace.id, g.account.id, { externalOrderId: 'E-1' }), { code: PG.unique, constraint: 'customer_orders_account_external_unique' })
    const other = await newAccount(db, g.workspace.id)
    await expect(newOrder(db, g.workspace.id, other.id, { externalOrderId: 'E-1' })).resolves.toBeDefined()
  })
  it('validates order states, currency, total and version', async () => {
    const g = await newGraph(db)
    await expectDbError(newOrder(db, g.workspace.id, g.account.id, { paymentState: 'maybe' }), { code: PG.check, constraint: 'customer_orders_payment_state_valid' })
    await expectDbError(newOrder(db, g.workspace.id, g.account.id, { cancellationState: 'maybe' }), { code: PG.check, constraint: 'customer_orders_cancellation_state_valid' })
    await expectDbError(newOrder(db, g.workspace.id, g.account.id, { fulfilmentState: 'maybe' }), { code: PG.check, constraint: 'customer_orders_fulfilment_state_valid' })
    await expectDbError(newOrder(db, g.workspace.id, g.account.id, { currency: 'eu1' }), { code: PG.check, constraint: 'customer_orders_currency_format' })
    await expectDbError(newOrder(db, g.workspace.id, g.account.id, { totalMinor: -1n }), { code: PG.check, constraint: 'customer_orders_total_nonnegative' })
    await expectDbError(newOrder(db, g.workspace.id, g.account.id, { version: 0 }), { code: PG.check, constraint: 'customer_orders_version_positive' })
  })
  it('keeps (order, external line id) unique and validates quantity, price and currency', async () => {
    const g = await newGraph(db)
    await newLine(db, g.workspace.id, g.order.id, g.product.id, { externalLineId: 'L-1' })
    await expectDbError(newLine(db, g.workspace.id, g.order.id, g.product.id, { externalLineId: 'L-1' }), { code: PG.unique, constraint: 'order_lines_order_external_unique' })
    const other = await newOrder(db, g.workspace.id, g.account.id)
    await expect(newLine(db, g.workspace.id, other.id, g.product.id, { externalLineId: 'L-1' })).resolves.toBeDefined()
    await expectDbError(newLine(db, g.workspace.id, g.order.id, g.product.id, { quantity: 0 }), { code: PG.check, constraint: 'order_lines_quantity_positive' })
    await expectDbError(newLine(db, g.workspace.id, g.order.id, g.product.id, { unitPriceMinor: -1n }), { code: PG.check, constraint: 'order_lines_unit_price_nonnegative' })
    await expectDbError(newLine(db, g.workspace.id, g.order.id, g.product.id, { currency: 'xx1' }), { code: PG.check, constraint: 'order_lines_currency_format' })
  })
  it('preserves an unmatched order line (product_id stays null until resolved)', async () => {
    const g = await newGraph(db)
    const line = await newLine(db, g.workspace.id, g.order.id, null)
    expect(line.productId).toBeNull()
  })
  it('stores unfulfilled excess as a conflict whose quantities add up, one per line', async () => {
    const g = await newGraph(db)
    const conflict = (over: Partial<typeof s.orderConflicts.$inferInsert> = {}) =>
      db.insert(s.orderConflicts).values({
        workspaceId: g.workspace.id, orderId: g.order.id, orderLineId: g.line.id, productId: g.product.id,
        requestedQuantity: 3, allocatedQuantity: 1, unfulfilledQuantity: 2, ...over,
      })
    await expectDbError(conflict({ unfulfilledQuantity: 1 }), { code: PG.check, constraint: 'order_conflicts_quantities_add_up' })
    // requested_positive is implied by add_up + allocated >= 0 + unfulfilled > 0: it can only fire together with another check.
    await expectDbError(conflict({ requestedQuantity: 0, allocatedQuantity: 0, unfulfilledQuantity: 0 }), {
      code: PG.check, constraint: ['order_conflicts_requested_positive', 'order_conflicts_unfulfilled_positive'],
    })
    await expectDbError(conflict({ requestedQuantity: 2, allocatedQuantity: 2, unfulfilledQuantity: 0 }), { code: PG.check, constraint: 'order_conflicts_unfulfilled_positive' })
    await expectDbError(conflict({ allocatedQuantity: -1, unfulfilledQuantity: 4 }), { code: PG.check, constraint: 'order_conflicts_allocated_nonnegative' })
    await expectDbError(conflict({ status: 'gone', resolvedAt: new Date() }), { code: PG.check, constraint: 'order_conflicts_status_valid' })
    await expectDbError(conflict({ status: 'resolved' }), { code: PG.check, constraint: 'order_conflicts_resolved_has_time' })
    await conflict()
    await expectDbError(conflict(), { code: PG.unique, constraint: 'order_conflicts_line_unique' })
  })
})

describe('inventory ledger', () => {
  it('keeps idempotency keys unique per workspace (a replayed sale cannot decrement twice)', async () => {
    const g = await newGraph(db)
    await newMovement(db, g.workspace.id, g.product.id, { reason: 'sale', orderLineId: g.line.id, onHandDelta: -1, idempotencyKey: `sale:${g.line.id}` })
    await expectDbError(
      newMovement(db, g.workspace.id, g.product.id, { reason: 'sale', orderLineId: g.line.id, onHandDelta: -1, idempotencyKey: `sale:${g.line.id}` }),
      { code: PG.unique, constraint: 'inventory_movements_idempotency_unique' },
    )
    const other = await newWorkspace(db)
    const otherProduct = await newProduct(db, other.id)
    await expect(newMovement(db, other.id, otherProduct.id, { idempotencyKey: `sale:${g.line.id}` })).resolves.toBeDefined()
  })
  it('requires a known reason, a key, a real change and, for a sale, a source order line', async () => {
    const g = await newGraph(db)
    await expectDbError(newMovement(db, g.workspace.id, g.product.id, { reason: 'because' }), { code: PG.check, constraint: 'inventory_movements_reason_valid' })
    await expectDbError(newMovement(db, g.workspace.id, g.product.id, { onHandDelta: 0, reservedDelta: 0 }), { code: PG.check, constraint: 'inventory_movements_changes_something' })
    for (const idempotencyKey of ['', '  ', '\t', '\n', '\u00a0']) {
      await expectDbError(newMovement(db, g.workspace.id, g.product.id, { idempotencyKey }), { code: PG.check, constraint: 'inventory_movements_key_not_blank' })
    }
    await expectDbError(newMovement(db, g.workspace.id, g.product.id, { reason: 'sale', onHandDelta: -1 }), { code: PG.check, constraint: 'inventory_movements_sale_has_line' })
  })
  it('rejects UPDATE and DELETE of a ledger row (immutable ledger trigger)', async () => {
    const g = await newGraph(db)
    const m = await newMovement(db, g.workspace.id, g.product.id)
    await expectDbError(db.update(s.inventoryMovements).set({ onHandDelta: 99 }).where(eq(s.inventoryMovements.id, m.id)), { code: PG.restrict, message: /append-only/ })
    await expectDbError(db.update(s.inventoryMovements).set({ note: 'edited' }), { code: PG.restrict, message: /append-only/ })
    await expectDbError(db.delete(s.inventoryMovements).where(eq(s.inventoryMovements.id, m.id)), { code: PG.restrict, message: /append-only/ })
    await expectDbError(db.delete(s.inventoryMovements), { code: PG.restrict, message: /append-only/ })
    const rows = await db.select().from(s.inventoryMovements)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.onHandDelta).toBe(1)
  })
})

describe('financial entries', () => {
  const entry = (g: Awaited<ReturnType<typeof newGraph>>, over: Partial<typeof s.financialEntries.$inferInsert> = {}) =>
    db.insert(s.financialEntries).values({
      workspaceId: g.workspace.id, accountId: g.account.id, orderId: g.order.id, entryType: 'fee', currency: 'EUR', amountMinor: -250n, effectiveAt: new Date(), source: 'test', ...over,
    })
  it('validates type, completeness and currency, and stores signed exact minor units', async () => {
    const g = await newGraph(db)
    await expect(entry(g, { amountMinor: -9_007_199_254_740_993n })).resolves.toBeDefined()
    for (const entryType of ['revenue', 'fee', 'refund', 'shipping', 'tax', 'adjustment']) await entry(g, { entryType })
    await expectDbError(entry(g, { entryType: 'bribe' }), { code: PG.check, constraint: 'financial_entries_type_valid' })
    await expectDbError(entry(g, { completeness: 'guess' }), { code: PG.check, constraint: 'financial_entries_completeness_valid' })
    await expectDbError(entry(g, { currency: 'eur' }), { code: PG.check, constraint: 'financial_entries_currency_format' })
  })
  it('deduplicates entries by (source, source reference) when a reference exists', async () => {
    const g = await newGraph(db)
    await entry(g, { sourceRef: 'fee-1' })
    await expectDbError(entry(g, { sourceRef: 'fee-1' }), { code: PG.unique, constraint: 'financial_entries_source_ref_unique' })
    await expect(entry(g)).resolves.toBeDefined()
    await expect(entry(g)).resolves.toBeDefined()
  })
})

describe('taxonomy and shipping', () => {
  it('keeps one mapping per (account, internal category) and one profile per (account, external id)', async () => {
    const g = await newGraph(db)
    const mapping = () => db.insert(s.categoryMappings).values({ workspaceId: g.workspace.id, accountId: g.account.id, internalCategory: 'lamps', externalCategoryId: '123' })
    await mapping()
    await expectDbError(mapping(), { code: PG.unique, constraint: 'category_mappings_account_internal_unique' })
    const profile = () => db.insert(s.shippingProfiles).values({ workspaceId: g.workspace.id, accountId: g.account.id, externalProfileId: 'P1', name: 'Std' })
    await profile()
    await expectDbError(profile(), { code: PG.unique, constraint: 'shipping_profiles_account_external_unique' })
    await expectDbError(db.insert(s.categoryMappings).values({ workspaceId: g.workspace.id, accountId: g.account.id, internalCategory: 'x', externalCategoryId: '1', requiredFields: never({}) }), {
      code: PG.check, constraint: 'category_mappings_required_fields_is_array',
    })
  })
})

describe('telegram', () => {
  it('deduplicates submissions by media group and finalisation key, and messages by update and chat message', async () => {
    const ws = await newWorkspace(db)
    const sub = (over: Partial<typeof s.telegramSubmissions.$inferInsert> = {}) =>
      db.insert(s.telegramSubmissions).values({ workspaceId: ws.id, chatId: 10n, senderId: 20n, ...over }).returning()
    await sub({ mediaGroupId: 'mg1', finalisationKey: 'fin1' })
    await expectDbError(sub({ mediaGroupId: 'mg1' }), { code: PG.unique, constraint: 'telegram_submissions_media_group_unique' })
    await expectDbError(sub({ finalisationKey: 'fin1' }), { code: PG.unique, constraint: 'telegram_submissions_finalisation_key_unique' })
    await expect(sub()).resolves.toBeDefined() // single photos have no media group
    await expect(sub()).resolves.toBeDefined()
    await expectDbError(sub({ state: 'lost' }), { code: PG.check, constraint: 'telegram_submissions_state_valid' })
    const [first] = await sub({ mediaGroupId: 'mg2' })
    const msg = (over: Partial<typeof s.telegramMessages.$inferInsert> = {}) =>
      db.insert(s.telegramMessages).values({ workspaceId: ws.id, submissionId: first!.id, updateId: 1n, chatId: 10n, messageId: 5n, ...over })
    await msg()
    await expectDbError(msg({ messageId: 6n }), { code: PG.unique, constraint: 'telegram_messages_update_unique' })
    await expectDbError(msg({ updateId: 2n }), { code: PG.unique, constraint: 'telegram_messages_chat_message_unique' })
  })
})

describe('events and cursors', () => {
  it('deduplicates incoming events by (source, account, event key), including events without an account', async () => {
    const g = await newGraph(db)
    const ev = (over: Partial<typeof s.incomingEvents.$inferInsert> = {}) =>
      db.insert(s.incomingEvents).values({ workspaceId: g.workspace.id, accountId: g.account.id, source: 'etsy_webhook', eventKey: 'evt-1', ...over })
    await ev()
    await expectDbError(ev(), { code: PG.unique, constraint: 'incoming_events_dedup_unique' })
    await expect(ev({ eventKey: 'evt-2' })).resolves.toBeDefined()
    await ev({ accountId: null, source: 'telegram', eventKey: 'upd-1' })
    await expectDbError(ev({ accountId: null, source: 'telegram', eventKey: 'upd-1' }), { code: PG.unique, constraint: 'incoming_events_dedup_unique' })
    await expectDbError(ev({ eventKey: 'evt-3', status: 'weird' }), { code: PG.check, constraint: 'incoming_events_status_valid' })
    await expectDbError(ev({ eventKey: 'evt-4', attempts: -1 }), { code: PG.check, constraint: 'incoming_events_attempts_nonnegative' })
  })
  it('keeps one cursor per (account, type) with a non-negative overlap', async () => {
    const g = await newGraph(db)
    const cur = (over: Partial<typeof s.syncCursors.$inferInsert> = {}) =>
      db.insert(s.syncCursors).values({ workspaceId: g.workspace.id, accountId: g.account.id, cursorType: 'orders', ...over })
    await cur()
    await expectDbError(cur(), { code: PG.unique, constraint: 'sync_cursors_account_type_unique' })
    await expectDbError(cur({ cursorType: 'listings', overlapSeconds: -1 }), { code: PG.check, constraint: 'sync_cursors_overlap_nonnegative' })
  })
})

describe('operations: intents, jobs, outbox', () => {
  it('keeps operation keys unique per workspace and validates intent status', async () => {
    const g = await newGraph(db)
    const intent = (over: Partial<typeof s.operationIntents.$inferInsert> = {}) =>
      db.insert(s.operationIntents).values({ workspaceId: g.workspace.id, operationKey: 'delist:1', operationType: 'delist', targetType: 'listing', ...over })
    await intent()
    await expectDbError(intent(), { code: PG.unique, constraint: 'operation_intents_key_unique' })
    await expectDbError(intent({ operationKey: 'k2', status: 'done' }), { code: PG.check, constraint: 'operation_intents_status_valid' })
    await expectDbError(intent({ operationKey: 'k3', attempts: -1 }), { code: PG.check, constraint: 'operation_intents_attempts_nonnegative' })
  })
  it('validates job status and attempts and keeps queue job references unique', async () => {
    const ws = await newWorkspace(db)
    const job = (over: Partial<typeof s.jobRecords.$inferInsert> = {}) => db.insert(s.jobRecords).values({ workspaceId: ws.id, jobType: 'sync', ...over })
    await job({ queueJobId: 'q1' })
    await expectDbError(job({ queueJobId: 'q1' }), { code: PG.unique, constraint: 'job_records_queue_job_unique' })
    await expect(job()).resolves.toBeDefined()
    await expect(job()).resolves.toBeDefined()
    await expectDbError(job({ status: 'stuck' }), { code: PG.check, constraint: 'job_records_status_valid' })
    await expectDbError(job({ maxAttempts: 0 }), { code: PG.check, constraint: 'job_records_max_attempts_positive' })
    await expectDbError(job({ attempts: -1 }), { code: PG.check, constraint: 'job_records_attempts_nonnegative' })
  })
  it('deduplicates outbox messages by key and validates status and payload', async () => {
    const ws = await newWorkspace(db)
    const msg = (over: Partial<typeof s.outbox.$inferInsert> = {}) => db.insert(s.outbox).values({ workspaceId: ws.id, topic: 'delist', ...over })
    await msg({ dedupKey: 'd1' })
    await expectDbError(msg({ dedupKey: 'd1' }), { code: PG.unique, constraint: 'outbox_dedup_unique' })
    await expect(msg()).resolves.toBeDefined()
    await expectDbError(msg({ status: 'lost' }), { code: PG.check, constraint: 'outbox_status_valid' })
    await expectDbError(msg({ payload: never([]) }), { code: PG.check, constraint: 'outbox_payload_is_object' })
    await expectDbError(msg({ attempts: -1 }), { code: PG.check, constraint: 'outbox_attempts_nonnegative' })
  })
})

describe('reports', () => {
  it('keeps report names unique per workspace; a successful run needs a result key, checksum and data_as_of', async () => {
    const ws = await newWorkspace(db)
    const owner = await newUser(db)
    const def = () => db.insert(s.reportDefinitions).values({ workspaceId: ws.id, name: 'Monthly', metricVersion: 1, ownerUserId: owner.id }).returning()
    const [d] = await def()
    await expectDbError(def(), { code: PG.unique, constraint: 'report_definitions_name_unique' })
    await expectDbError(db.insert(s.reportDefinitions).values({ workspaceId: ws.id, name: 'Zero', metricVersion: 0, ownerUserId: owner.id }), { code: PG.check, constraint: 'report_definitions_metric_version_positive' })
    const run = (over: Partial<typeof s.reportRuns.$inferInsert> = {}) =>
      db.insert(s.reportRuns).values({ workspaceId: ws.id, definitionId: d!.id, requestedBy: owner.id, metricVersion: 1, ...over })
    await run()
    await expectDbError(run({ status: 'succeeded' }), { code: PG.check, constraint: 'report_runs_success_has_result' })
    await expect(run({ status: 'succeeded', resultKey: 'r1', checksum: 'c1', dataAsOf: new Date() })).resolves.toBeDefined()
    await expectDbError(run({ status: 'half' }), { code: PG.check, constraint: 'report_runs_status_valid' })
  })
})

describe('audit, notifications, settings', () => {
  it('keeps audit rows append-only and requires a user for user actions', async () => {
    const ws = await newWorkspace(db)
    const audit = (over: Partial<typeof s.auditLogs.$inferInsert> = {}) =>
      db.insert(s.auditLogs).values({ workspaceId: ws.id, actorType: 'system', action: 'stock.adjust', targetType: 'product', ...over }).returning()
    const [row] = await audit()
    await expectDbError(audit({ actorType: 'user' }), { code: PG.check, constraint: 'audit_logs_user_actor_has_user' })
    await expectDbError(audit({ actorType: 'robot' }), { code: PG.check, constraint: 'audit_logs_actor_type_valid' })
    await expectDbError(db.update(s.auditLogs).set({ action: 'edited' }).where(eq(s.auditLogs.id, row!.id)), { code: PG.restrict, message: /append-only/ })
    await expectDbError(db.delete(s.auditLogs).where(eq(s.auditLogs.id, row!.id)), { code: PG.restrict, message: /append-only/ })
  })
  it('validates notification severity and delivery state', async () => {
    const ws = await newWorkspace(db)
    const n = (over: Partial<typeof s.notifications.$inferInsert> = {}) => db.insert(s.notifications).values({ workspaceId: ws.id, kind: 'conflict', title: 't', ...over })
    await n()
    await expectDbError(n({ severity: 'meh' }), { code: PG.check, constraint: 'notifications_severity_valid' })
    await expectDbError(n({ deliveryState: 'lost' }), { code: PG.check, constraint: 'notifications_delivery_state_valid' })
    await expectDbError(n({ attempts: -1 }), { code: PG.check, constraint: 'notifications_attempts_nonnegative' })
  })
  it('keeps one setting per key and workspace, starting at version 1', async () => {
    const ws = await newWorkspace(db)
    const set = (over: Partial<typeof s.settings.$inferInsert> = {}) => db.insert(s.settings).values({ workspaceId: ws.id, key: 'ai.enabled', value: true, ...over }).returning()
    const [row] = await set()
    expect(row!.version).toBe(1)
    await expectDbError(set(), { code: PG.unique, constraint: 'settings_workspace_key_unique' })
    await expectDbError(set({ key: 'other', version: 0 }), { code: PG.check, constraint: 'settings_version_positive' })
  })
})

describe('version checks on every versioned table', () => {
  it('refuses version 0 on every table that has a version column (and the case list matches the catalog)', async () => {
    const g = await newGraph(db)
    const owner = await newUser(db)
    const [submission] = await db.insert(s.telegramSubmissions).values({ workspaceId: g.workspace.id, chatId: 1n, senderId: 2n }).returning()
    const [message] = await db.insert(s.telegramMessages).values({ workspaceId: g.workspace.id, submissionId: submission!.id, updateId: 1n, chatId: 1n, messageId: 1n }).returning()
    const w = g.workspace.id
    const cases: Record<string, () => PromiseLike<unknown>> = {
      workspaces: () => db.insert(s.workspaces).values({ name: 'v0', version: 0 }),
      products: () => newProduct(db, w, { version: 0 }),
      marketplace_accounts: () => newAccount(db, w, { version: 0 }),
      listings: async () => newListing(db, w, g.product.id, (await newAccount(db, w)).id, { version: 0 }),
      category_mappings: () => db.insert(s.categoryMappings).values({ workspaceId: w, accountId: g.account.id, internalCategory: 'c', externalCategoryId: '1', version: 0 }),
      shipping_profiles: () => db.insert(s.shippingProfiles).values({ workspaceId: w, accountId: g.account.id, externalProfileId: 'p', name: 'n', version: 0 }),
      reconciliation_differences: () => db.insert(s.reconciliationDifferences).values({ workspaceId: w, accountId: g.account.id, externalListingId: 'x', kind: 'orphan_remote', version: 0 }),
      reconciliation_runs: () => db.insert(s.reconciliationRuns).values({ workspaceId: w, accountId: g.account.id, version: 0 }),
      customer_orders: () => newOrder(db, w, g.account.id, { version: 0 }),
      order_conflicts: () => db.insert(s.orderConflicts).values({ workspaceId: w, orderId: g.order.id, orderLineId: g.line.id, requestedQuantity: 2, allocatedQuantity: 1, unfulfilledQuantity: 1, version: 0 }),
      sync_cursors: () => db.insert(s.syncCursors).values({ workspaceId: w, accountId: g.account.id, cursorType: 'orders', version: 0 }),
      telegram_submissions: () => db.insert(s.telegramSubmissions).values({ workspaceId: w, chatId: 1n, senderId: 2n, version: 0 }),
      telegram_files: () => db.insert(s.telegramFiles).values({ workspaceId: w, messageId: message!.id, fileId: 'f', version: 0 }),
      operation_intents: () => db.insert(s.operationIntents).values({ workspaceId: w, operationKey: 'k', operationType: 'delist', targetType: 'listing', version: 0 }),
      job_records: () => db.insert(s.jobRecords).values({ workspaceId: w, jobType: 'sync', version: 0 }),
      report_definitions: () => db.insert(s.reportDefinitions).values({ workspaceId: w, name: 'r', metricVersion: 1, ownerUserId: owner.id, version: 0 }),
      report_exports: () => db.insert(s.reportExports).values({ workspaceId: w, requestedByUserId: owner.id, format: 'csv', scope: {}, metricIds: [], retentionDays: 7, version: 0 }),
      saved_reports: () => db.insert(s.savedReports).values({ workspaceId: w, createdByUserId: owner.id, name: 'r', scope: {}, scopeVersion: 1, metricIds: [], version: 0 }),
      settings: () => db.insert(s.settings).values({ workspaceId: w, key: 'k', value: 1, version: 0 }),
    }
    const { rows } = await pool.query(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'version'`)
    expect(Object.keys(cases).sort()).toEqual(rows.map((r) => String(r.table_name)).sort())
    for (const [table, insert] of Object.entries(cases)) {
      await expectDbError(insert, { code: PG.check, constraint: `${table}_version_positive` })
    }
  })
})

describe('integer ranges and the other CHECKs the first pass missed', () => {
  it('refuses integers beyond int4 for stock and quantities (22003), not silently wrapping', async () => {
    const ws = await newWorkspace(db)
    await expectDbError(newProduct(db, ws.id, { onHand: 2_147_483_648 }), { code: PG.overflow })
    await expectDbError(newProduct(db, ws.id, { reserved: 2_147_483_648, onHand: 2_147_483_647 }), { code: PG.overflow })
    const g = await newGraph(db)
    await expectDbError(newLine(db, g.workspace.id, g.order.id, g.product.id, { quantity: 2_147_483_648 }), { code: PG.overflow })
    await expectDbError(newMovement(db, g.workspace.id, g.product.id, { onHandDelta: 2_147_483_648 }), { code: PG.overflow })
    await expect(newProduct(db, ws.id, { onHand: 2_147_483_647 })).resolves.toBeDefined() // the maximum itself is fine
  })
  it('refuses a negative image position and non-array variants', async () => {
    const ws = await newWorkspace(db)
    const p = await newProduct(db, ws.id)
    const img = (over: Partial<typeof s.productImages.$inferInsert>) =>
      db.insert(s.productImages).values({ workspaceId: ws.id, productId: p.id, storageKey: `k-${unique()}`, sha256: 'a'.repeat(64), mime: 'image/png', bytes: 1, ...over })
    await expectDbError(img({ position: -1 }), { code: PG.check, constraint: 'product_images_position_nonnegative' })
    await expectDbError(img({ variants: never({}) }), { code: PG.check, constraint: 'product_images_variants_is_array' })
  })
  it('refuses non-object JSON where an object is required and non-array JSON where an array is required', async () => {
    const g = await newGraph(db)
    const other = await newAccount(db, g.workspace.id)
    await expectDbError(newListing(db, g.workspace.id, g.product.id, other.id, { overrides: never([]) }), { code: PG.check, constraint: 'listings_overrides_is_object' })
    await expectDbError(db.insert(s.shippingProfiles).values({ workspaceId: g.workspace.id, accountId: g.account.id, externalProfileId: 'p', name: 'n', requiredFields: never({}) }), { code: PG.check, constraint: 'shipping_profiles_required_fields_is_array' })
    await expectDbError(db.insert(s.incomingEvents).values({ workspaceId: g.workspace.id, source: 's', eventKey: 'k', payload: never([]) }), { code: PG.check, constraint: 'incoming_events_payload_is_object' })
    const user = await newUser(db)
    await expectDbError(db.insert(s.reportDefinitions).values({ workspaceId: g.workspace.id, name: 'r', metricVersion: 1, ownerUserId: user.id, filters: never([]) }), { code: PG.check, constraint: 'report_definitions_filters_is_object' })
    await expectDbError(db.insert(s.operationIntents).values({ workspaceId: g.workspace.id, operationKey: 'k', operationType: 't', targetType: 'listing', result: never([]) }), { code: PG.check, constraint: 'operation_intents_result_is_object' })
    await expect(db.insert(s.operationIntents).values({ workspaceId: g.workspace.id, operationKey: 'k2', operationType: 't', targetType: 'listing', result: { ok: true } })).resolves.toBeDefined()
  })
  it('refuses a report run with metric version 0', async () => {
    const ws = await newWorkspace(db)
    const user = await newUser(db)
    await expectDbError(db.insert(s.reportRuns).values({ workspaceId: ws.id, requestedBy: user.id, metricVersion: 0 }), { code: PG.check, constraint: 'report_runs_metric_version_positive' })
  })
  it('refuses a listing_revisions approval with only one of approved_by and approved_at, in both directions', async () => {
    const g = await newGraph(db)
    const user = await newUser(db)
    const rev = (over: Partial<typeof s.listingRevisions.$inferInsert>) =>
      db.insert(s.listingRevisions).values({ workspaceId: g.workspace.id, listingId: g.listing.id, revisionNumber: 1, productVersion: 1, payload: {}, schemaVersion: 1, payloadHash: 'd'.repeat(64), ...over })
    await expectDbError(rev({ approvedBy: user.id }), { code: PG.check, constraint: 'listing_revisions_approval_pair' })
    await expectDbError(rev({ approvedAt: new Date() }), { code: PG.check, constraint: 'listing_revisions_approval_pair' })
    await expect(rev({ approvedBy: user.id, approvedAt: new Date() })).resolves.toBeDefined()
  })
  it('names the foreign key that refuses a missing parent', async () => {
    const g = await newGraph(db)
    const none = '00000000-0000-4000-8000-000000000000'
    const user = await newUser(db)
    const w = g.workspace.id
    const [submission] = await db.insert(s.telegramSubmissions).values({ workspaceId: w, chatId: 1n, senderId: 2n }).returning()
    const cases: [string, () => PromiseLike<unknown>][] = [
      ['listings_product_id_products_id_fk', () => newListing(db, w, none, g.account.id)],
      ['listings_account_id_marketplace_accounts_id_fk', () => newListing(db, w, g.product.id, none)],
      ['order_lines_order_id_customer_orders_id_fk', () => newLine(db, w, none, g.product.id)],
      ['order_lines_product_id_products_id_fk', () => newLine(db, w, g.order.id, none)],
      ['customer_orders_account_id_marketplace_accounts_id_fk', () => newOrder(db, w, none)],
      ['inventory_movements_product_id_products_id_fk', () => newMovement(db, w, none)],
      ['inventory_movements_order_line_id_order_lines_id_fk', () => newMovement(db, w, g.product.id, { orderLineId: none })],
      ['inventory_movements_incoming_event_id_incoming_events_id_fk', () => newMovement(db, w, g.product.id, { incomingEventId: none })],
      ['product_images_product_id_products_id_fk', () => db.insert(s.productImages).values({ workspaceId: w, productId: none, storageKey: 'k', sha256: 'a'.repeat(64), mime: 'm', bytes: 1 })],
      ['listing_revisions_listing_id_listings_id_fk', () => db.insert(s.listingRevisions).values({ workspaceId: w, listingId: none, revisionNumber: 1, productVersion: 1, payload: {}, schemaVersion: 1, payloadHash: 'd'.repeat(64) })],
      ['listing_external_refs_listing_id_listings_id_fk', () => db.insert(s.listingExternalRefs).values({ workspaceId: w, listingId: none, accountId: g.account.id, refType: 'offer_id', reference: 'r' })],
      ['financial_entries_account_id_marketplace_accounts_id_fk', () => db.insert(s.financialEntries).values({ workspaceId: w, accountId: none, entryType: 'fee', currency: 'EUR', amountMinor: 1n, effectiveAt: new Date(), source: 's' })],
      ['financial_entries_order_id_customer_orders_id_fk', () => db.insert(s.financialEntries).values({ workspaceId: w, accountId: g.account.id, orderId: none, entryType: 'fee', currency: 'EUR', amountMinor: 1n, effectiveAt: new Date(), source: 's' })],
      ['order_conflicts_order_line_id_order_lines_id_fk', () => db.insert(s.orderConflicts).values({ workspaceId: w, orderId: g.order.id, orderLineId: none, requestedQuantity: 2, allocatedQuantity: 1, unfulfilledQuantity: 1 })],
      ['telegram_messages_submission_id_telegram_submissions_id_fk', () => db.insert(s.telegramMessages).values({ workspaceId: w, submissionId: none, updateId: 1n, chatId: 1n, messageId: 1n })],
      ['telegram_files_message_id_telegram_messages_id_fk', () => db.insert(s.telegramFiles).values({ workspaceId: w, messageId: none, fileId: 'f' })],
      ['telegram_files_product_image_id_product_images_id_fk', async () => {
        const [m] = await db.insert(s.telegramMessages).values({ workspaceId: w, submissionId: submission!.id, updateId: 9n, chatId: 1n, messageId: 9n }).returning()
        await db.insert(s.telegramFiles).values({ workspaceId: w, messageId: m!.id, fileId: 'f2', productImageId: none })
      }],
      ['memberships_user_id_user_id_fk', () => db.insert(s.memberships).values({ workspaceId: w, userId: none })],
      ['report_runs_requested_by_user_id_fk', () => db.insert(s.reportRuns).values({ workspaceId: w, requestedBy: none, metricVersion: 1 })],
      ['audit_logs_actor_user_id_user_id_fk', () => db.insert(s.auditLogs).values({ workspaceId: w, actorType: 'user', actorUserId: none, action: 'a', targetType: 't' })],
      ['operation_intents_listing_id_listings_id_fk', () => db.insert(s.operationIntents).values({ workspaceId: w, operationKey: 'k', operationType: 't', targetType: 'listing', listingId: none })],
      ['job_records_operation_intent_id_operation_intents_id_fk', () => db.insert(s.jobRecords).values({ workspaceId: w, jobType: 'j', operationIntentId: none })],
    ]
    for (const [constraint, run] of cases) await expectDbError(run, { code: PG.fk, constraint })
    void user
  })
  it('does NOT enforce that parent and child rows share a workspace (decision #11: one workspace; the application checks it)', async () => {
    const a = await newWorkspace(db)
    const b = await newWorkspace(db)
    const productInA = await newProduct(db, a.id)
    const accountInB = await newAccount(db, b.id)
    // A listing in workspace B pointing at a product of workspace A is accepted. This test documents the gap on purpose.
    await expect(newListing(db, b.id, productInA.id, accountInB.id)).resolves.toBeDefined()
  })
})

describe('review additions', () => {
  it('keeps an external listing ID and an offer ID unique per account, while NULLs are free', async () => {
    const g = await newGraph(db)
    const other = await newAccount(db, g.workspace.id)
    const p2 = await newProduct(db, g.workspace.id)
    const p3 = await newProduct(db, g.workspace.id)
    await db.update(s.listings).set({ externalListingId: 'L-1', externalOfferId: 'O-1', externalUrl: 'https://example.test/l/1', publishedAt: new Date() }).where(eq(s.listings.id, g.listing.id))
    await expectDbError(newListing(db, g.workspace.id, p2.id, g.account.id, { externalListingId: 'L-1' }), { code: PG.unique, constraint: 'listings_account_external_listing_unique' })
    await expectDbError(newListing(db, g.workspace.id, p2.id, g.account.id, { externalOfferId: 'O-1' }), { code: PG.unique, constraint: 'listings_account_external_offer_unique' })
    await expect(newListing(db, g.workspace.id, p2.id, other.id, { externalListingId: 'L-1', externalOfferId: 'O-1' })).resolves.toBeDefined() // another account
    await expect(newListing(db, g.workspace.id, p3.id, g.account.id)).resolves.toBeDefined() // NULL IDs never collide
    const p4 = await newProduct(db, g.workspace.id)
    await expect(newListing(db, g.workspace.id, p4.id, g.account.id)).resolves.toBeDefined()
  })
  it('pairs an order-line cost snapshot with its currency and keeps it non-negative', async () => {
    const g = await newGraph(db)
    const line = (over: Partial<typeof s.orderLines.$inferInsert>) => newLine(db, g.workspace.id, g.order.id, g.product.id, over)
    await expectDbError(line({ costSnapshotMinor: 100n }), { code: PG.check, constraint: 'order_lines_cost_snapshot_pair' })
    await expectDbError(line({ costSnapshotCurrency: 'EUR' }), { code: PG.check, constraint: 'order_lines_cost_snapshot_pair' })
    await expectDbError(line({ costSnapshotMinor: 100n, costSnapshotCurrency: 'eur' }), { code: PG.check, constraint: 'order_lines_cost_snapshot_currency_format' })
    await expectDbError(line({ costSnapshotMinor: -1n, costSnapshotCurrency: 'EUR' }), { code: PG.check, constraint: 'order_lines_cost_snapshot_nonnegative' })
    const ok = await line({ costSnapshotMinor: 100n, costSnapshotCurrency: 'EUR', skuSnapshot: 'S', categorySnapshot: 'c', externalSku: 'x', externalListingRef: 'y' })
    expect(ok.costSnapshotMinor).toBe(100n)
  })
  it('stores order external status and times', async () => {
    const g = await newGraph(db)
    const o = await newOrder(db, g.workspace.id, g.account.id, { externalStatus: 'PAID', externalUpdatedAt: new Date(), paidAt: new Date() })
    expect(o.externalStatus).toBe('PAID')
  })
  it('deduplicates financial entries per (account, source, source reference); NULL references are never deduplicated', async () => {
    const g = await newGraph(db)
    const other = await newAccount(db, g.workspace.id)
    const entry = (over: Partial<typeof s.financialEntries.$inferInsert> = {}) =>
      db.insert(s.financialEntries).values({ workspaceId: g.workspace.id, accountId: g.account.id, entryType: 'fee', currency: 'EUR', amountMinor: -1n, effectiveAt: new Date(), source: 'etsy', sourceRef: 'ref-1', ...over })
    await entry()
    await expectDbError(entry(), { code: PG.unique, constraint: 'financial_entries_source_ref_unique' })
    await expect(entry({ source: 'ebay' })).resolves.toBeDefined() // different source
    await expect(entry({ sourceRef: 'ref-2' })).resolves.toBeDefined() // different reference
    await expect(entry({ accountId: other.id })).resolves.toBeDefined() // different account
    await expect(entry({ sourceRef: null })).resolves.toBeDefined()
    await expect(entry({ sourceRef: null })).resolves.toBeDefined()
  })
  it('keeps financial entries append-only (trigger financial_entries_immutable; corrections are new adjustment entries)', async () => {
    const g = await newGraph(db)
    const [e] = await db.insert(s.financialEntries).values({ workspaceId: g.workspace.id, accountId: g.account.id, entryType: 'fee', currency: 'EUR', amountMinor: -100n, effectiveAt: new Date(), source: 'x' }).returning()
    await expectDbError(db.update(s.financialEntries).set({ amountMinor: -1n }).where(eq(s.financialEntries.id, e!.id)), { code: PG.restrict, message: /financial_entries is append-only: UPDATE/ })
    await expectDbError(db.delete(s.financialEntries).where(eq(s.financialEntries.id, e!.id)), { code: PG.restrict, message: /financial_entries is append-only: DELETE/ })
    await expect(db.insert(s.financialEntries).values({ workspaceId: g.workspace.id, accountId: g.account.id, entryType: 'adjustment', currency: 'EUR', amountMinor: 100n, effectiveAt: new Date(), source: 'correction' })).resolves.toBeDefined()
  })
  it('lets listing revisions be approved once (trigger listing_revisions_set_once), never deleted (listing_revisions_no_delete), and never re-pointed at another listing', async () => {
    const g = await newGraph(db)
    const other = await newListing(db, g.workspace.id, (await newProduct(db, g.workspace.id)).id, (await newAccount(db, g.workspace.id)).id)
    const [rev] = await db.insert(s.listingRevisions).values({ workspaceId: g.workspace.id, listingId: g.listing.id, revisionNumber: 1, productVersion: 1, payload: {}, schemaVersion: 1, payloadHash: 'd'.repeat(64) }).returning()
    const upd = (set: Partial<typeof s.listingRevisions.$inferInsert>) => db.update(s.listingRevisions).set(set).where(eq(s.listingRevisions.id, rev!.id))
    await expectDbError(upd({ listingId: other.id }), { code: PG.restrict, message: /listing_id is immutable/ })
    const first = await newUser(db)
    const when = new Date('2026-01-01T00:00:00Z')
    await upd({ approvedBy: first.id, approvedAt: when }) // NULL -> value: allowed once
    await expectDbError(upd({ approvedAt: new Date('2026-02-02T00:00:00Z') }), { code: PG.restrict, message: /approved_at can be set only once/ })
    await expectDbError(upd({ approvedBy: null, approvedAt: null }), { code: PG.restrict, message: /can be set only once/ })
    await expect(upd({ approvedBy: first.id, approvedAt: when })).resolves.toBeDefined() // unchanged is not a change
    await expectDbError(db.delete(s.listingRevisions).where(eq(s.listingRevisions.id, rev!.id)), { code: PG.restrict, message: /listing_revisions is append-only: DELETE/ })
  })
  it('keeps the product a product image belongs to immutable', async () => {
    const ws = await newWorkspace(db)
    const p1 = await newProduct(db, ws.id)
    const p2 = await newProduct(db, ws.id)
    const [img] = await db.insert(s.productImages).values({ workspaceId: ws.id, productId: p1.id, storageKey: 'k', sha256: 'a'.repeat(64), mime: 'image/png', bytes: 1 }).returning()
    await expectDbError(db.update(s.productImages).set({ productId: p2.id }).where(eq(s.productImages.id, img!.id)), { code: PG.restrict, message: /product_id is immutable/ })
  })
  it('stores report runs with a format, size and trigger; a manual run needs its requester, a scheduled one does not', async () => {
    const ws = await newWorkspace(db)
    const user = await newUser(db)
    const run = (over: Partial<typeof s.reportRuns.$inferInsert>) => db.insert(s.reportRuns).values({ workspaceId: ws.id, metricVersion: 1, ...over })
    await expectDbError(run({}), { code: PG.check, constraint: 'report_runs_manual_has_requester' })
    await expectDbError(run({ trigger: 'manual', requestedBy: null }), { code: PG.check, constraint: 'report_runs_manual_has_requester' })
    await expect(run({ trigger: 'schedule' })).resolves.toBeDefined()
    await expect(run({ requestedBy: user.id, format: 'xlsx', sizeBytes: 0, timezone: 'Europe/Helsinki', expiresAt: new Date() })).resolves.toBeDefined()
    await expectDbError(run({ trigger: 'cron' as never }), { code: PG.check, constraint: 'report_runs_trigger_valid' })
    await expectDbError(run({ requestedBy: user.id, format: 'docx' }), { code: PG.check, constraint: 'report_runs_format_valid' })
    await expectDbError(run({ requestedBy: user.id, sizeBytes: -1 }), { code: PG.check, constraint: 'report_runs_size_nonnegative' })
    for (const format of ['csv', 'pdf', 'html']) await run({ requestedBy: user.id, format })
  })
  it('stores telegram files per message: unique (message, file), valid download state, non-negative attempts', async () => {
    const ws = await newWorkspace(db)
    const [sub] = await db.insert(s.telegramSubmissions).values({ workspaceId: ws.id, chatId: 1n, senderId: 2n, quietUntil: new Date() }).returning()
    const [msg] = await db.insert(s.telegramMessages).values({ workspaceId: ws.id, submissionId: sub!.id, updateId: 1n, chatId: 1n, messageId: 1n }).returning()
    const file = (over: Partial<typeof s.telegramFiles.$inferInsert> = {}) => db.insert(s.telegramFiles).values({ workspaceId: ws.id, messageId: msg!.id, fileId: 'f1', ...over })
    await file()
    await expectDbError(file(), { code: PG.unique, constraint: 'telegram_files_message_file_unique' })
    await expectDbError(file({ fileId: 'f2', downloadState: 'lost' }), { code: PG.check, constraint: 'telegram_files_download_state_valid' })
    await expectDbError(file({ fileId: 'f3', attempts: -1 }), { code: PG.check, constraint: 'telegram_files_attempts_nonnegative' })
    const p = await newProduct(db, ws.id)
    const [img] = await db.insert(s.productImages).values({ workspaceId: ws.id, productId: p.id, storageKey: 'k', sha256: 'a'.repeat(64), mime: 'image/png', bytes: 1 }).returning()
    await expect(file({ fileId: 'f4', downloadState: 'downloaded', productImageId: img!.id, fileUniqueId: 'u' })).resolves.toBeDefined()
  })
  it('keeps the new job, outbox, intent and notification columns usable', async () => {
    const g = await newGraph(db)
    await db.insert(s.jobRecords).values({ workspaceId: g.workspace.id, jobType: 'sync', queueName: 'sync', entityType: 'listing', entityId: g.listing.id })
    await db.insert(s.outbox).values({ workspaceId: g.workspace.id, topic: 't', lastError: 'boom' })
    await db.insert(s.operationIntents).values({ workspaceId: g.workspace.id, operationKey: 'k', operationType: 't', targetType: 'listing', completedAt: new Date() })
    await db.insert(s.notifications).values({ workspaceId: g.workspace.id, kind: 'k', title: 't', entityType: 'order', entityId: g.order.id, channel: 'telegram' })
    const jobs = await pool.query(`select count(*)::int as n from pg_indexes where indexname = 'job_records_entity_idx'`)
    expect(jobs.rows[0].n).toBe(1)
  })
  it('validates the workspace default currency and accepts a time zone', async () => {
    await expectDbError(db.insert(s.workspaces).values({ name: 'c', defaultCurrency: 'eur' }), { code: PG.check, constraint: 'workspaces_default_currency_format' })
    await expectDbError(db.insert(s.workspaces).values({ name: 'c', defaultCurrency: 'EU' }), { code: PG.check, constraint: 'workspaces_default_currency_format' })
    const [ws] = await db.insert(s.workspaces).values({ name: 'ok', defaultCurrency: 'EUR', timezone: 'Europe/Helsinki' }).returning()
    expect(ws).toMatchObject({ defaultCurrency: 'EUR', timezone: 'Europe/Helsinki' })
  })
  it('scopes telegram media groups by chat and finalisation keys by workspace', async () => {
    const ws = await newWorkspace(db)
    const sub = (over: Partial<typeof s.telegramSubmissions.$inferInsert>) => db.insert(s.telegramSubmissions).values({ workspaceId: ws.id, chatId: 10n, senderId: 20n, ...over })
    await sub({ mediaGroupId: 'mg' })
    await expect(sub({ mediaGroupId: 'mg', chatId: 11n })).resolves.toBeDefined() // the same group id in another chat
    await expectDbError(sub({ mediaGroupId: 'mg' }), { code: PG.unique, constraint: 'telegram_submissions_media_group_unique' })
  })
})

describe('updated_at is maintained by the database', () => {
  it('sets updated_at on a raw UPDATE that does not mention it, on several tables', async () => {
    const g = await newGraph(db)
    const old = new Date('2020-01-01T00:00:00Z')
    for (const table of ['workspaces', 'products', 'marketplace_accounts', 'listings', 'customer_orders']) {
      await pool.query(`update ${table} set updated_at = $1`, [old]) // (the trigger overrides this too: see below)
    }
    await pool.query(`update products set title = 'edited' where id = $1`, [g.product.id])
    const { rows } = await pool.query(`select updated_at > now() - interval '1 minute' as fresh, updated_at > $2 as newer from products where id = $1`, [g.product.id, old])
    expect(rows[0]).toEqual({ fresh: true, newer: true })
    await pool.query(`update listings set last_error = 'x' where id = $1`, [g.listing.id])
    expect((await pool.query(`select updated_at > $2 as newer from listings where id = $1`, [g.listing.id, old])).rows[0].newer).toBe(true)
  })
})
