import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { expect } from 'vitest'
import { schema } from '../src/index.ts'
import { truncateAllPublicTables } from '../src/testing.ts'

export type TestDb = ReturnType<typeof openDb>['db']

/** OWNER connection to the test database (the URL vitest.config.ts provides). */
export function openDb(url: string | undefined = process.env.DATABASE_URL, max = 10) {
  const pool = new Pool({ connectionString: url, max })
  return { pool, db: drizzle(pool, { schema }), close: () => pool.end() }
}

/**
 * Runs `fn` in a transaction with the stock guard (migration 0007, products_stock_guard) opened, for tests that change
 * products.on_hand or reserved directly on purpose (for example to prove a CHECK). Application code never does this.
 */
export const withStockWrite = <T>(db: TestDb, fn: (tx: Parameters<Parameters<TestDb['transaction']>[0]>[0]) => PromiseLike<T>): Promise<T> =>
  db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.stock_write', 'on', true)`)
    return fn(tx)
  })

export const resetTables = (pool: Pool) => truncateAllPublicTables(pool)

export const PG = {
  notNull: '23502',
  fk: '23503',
  unique: '23505',
  check: '23514',
  restrict: '23001',
  /** Deleting a row that other rows reference with ON DELETE RESTRICT: Postgres 17 reports 23503, Postgres 18 reports 23001 (restrict_violation). */
  deleteRestricted: ['23503', '23001'],
  badEnum: '22P02',
  overflow: '22003',
  tooLong: '22001',
} as const

type Expected = { code: string | readonly string[]; constraint?: string | string[]; message?: RegExp }

/**
 * Asserts that the DATABASE refused the statement (not TypeScript, not application code): the pg error carries the expected
 * SQLSTATE and, for constraints, the constraint name. If the constraint were dropped the statement would succeed and this fails.
 */
export async function expectDbError(run: PromiseLike<unknown> | (() => PromiseLike<unknown>), expected: Expected): Promise<void> {
  let caught: unknown
  try {
    await (typeof run === 'function' ? run() : run)
  } catch (error) {
    caught = error
  }
  expect(caught, 'the database accepted a statement it must refuse').toBeDefined()
  const pg = ((caught as { cause?: unknown }).cause ?? caught) as { code?: string; constraint?: string; message?: string }
  if (typeof expected.code === 'string') expect(pg.code, `unexpected error: ${pg.message}`).toBe(expected.code)
  else expect(expected.code, `unexpected error: ${pg.message}`).toContain(pg.code)
  if (typeof expected.constraint === 'string') expect(pg.constraint, `unexpected error: ${pg.message}`).toBe(expected.constraint)
  else if (expected.constraint) expect(expected.constraint, `unexpected error: ${pg.message}`).toContain(pg.constraint)
  if (expected.message) expect(pg.message).toMatch(expected.message)
}

const uniq = () => randomUUID().slice(0, 8)

export async function newWorkspace(db: TestDb, name = `ws-${uniq()}`) {
  const [row] = await db.insert(schema.workspaces).values({ name }).returning()
  return row!
}

export async function newUser(db: TestDb) {
  const [row] = await db.insert(schema.user).values({ name: 'Owner', email: `owner-${uniq()}@example.test` }).returning()
  return row!
}

export async function newProduct(db: TestDb, workspaceId: string, over: Partial<typeof schema.products.$inferInsert> = {}) {
  const [row] = await db
    .insert(schema.products)
    .values({ workspaceId, sku: `SKU-${uniq()}`, originalTitle: 'Vintage lamp', currency: 'EUR', onHand: 5, ...over })
    .returning()
  return row!
}

export async function newAccount(db: TestDb, workspaceId: string, over: Partial<typeof schema.marketplaceAccounts.$inferInsert> = {}) {
  const [row] = await db
    .insert(schema.marketplaceAccounts)
    .values({ workspaceId, providerKey: 'mock', displayName: 'Mock shop', externalAccountId: `acct-${uniq()}`, ...over })
    .returning()
  return row!
}

export async function newListing(db: TestDb, workspaceId: string, productId: string, accountId: string, over: Partial<typeof schema.listings.$inferInsert> = {}) {
  const [row] = await db.insert(schema.listings).values({ workspaceId, productId, accountId, ...over }).returning()
  return row!
}

export async function newOrder(db: TestDb, workspaceId: string, accountId: string, over: Partial<typeof schema.customerOrders.$inferInsert> = {}) {
  const [row] = await db
    .insert(schema.customerOrders)
    .values({ workspaceId, accountId, externalOrderId: `ord-${uniq()}`, orderedAt: new Date(), currency: 'EUR', ...over })
    .returning()
  return row!
}

export async function newLine(db: TestDb, workspaceId: string, orderId: string, productId: string | null, over: Partial<typeof schema.orderLines.$inferInsert> = {}) {
  const [row] = await db
    .insert(schema.orderLines)
    .values({ workspaceId, orderId, productId, externalLineId: `line-${uniq()}`, quantity: 1, unitPriceMinor: 1500n, currency: 'EUR', ...over })
    .returning()
  return row!
}

export async function newMovement(db: TestDb, workspaceId: string, productId: string, over: Partial<typeof schema.inventoryMovements.$inferInsert> = {}) {
  const [row] = await db
    .insert(schema.inventoryMovements)
    .values({ workspaceId, productId, onHandDelta: 1, reason: 'manual_adjustment', idempotencyKey: `mv-${uniq()}`, ...over })
    .returning()
  return row!
}

/** A workspace with one product, one account, one listing, one order and one matched line: the usual graph. */
export async function newGraph(db: TestDb) {
  const workspace = await newWorkspace(db)
  const product = await newProduct(db, workspace.id)
  const account = await newAccount(db, workspace.id)
  const listing = await newListing(db, workspace.id, product.id, account.id)
  const order = await newOrder(db, workspace.id, account.id)
  const line = await newLine(db, workspace.id, order.id, product.id)
  return { workspace, product, account, listing, order, line }
}

export const unique = uniq

/** Allows several workspaces in a test (the single-workspace index would refuse the second one). Restored by `restoreSingleWorkspace`. */
export const allowSeveralWorkspaces = (pool: Pool) => pool.query('drop index if exists workspaces_single')
export const restoreSingleWorkspace = (pool: Pool) => pool.query('create unique index if not exists workspaces_single on workspaces ((true))')
