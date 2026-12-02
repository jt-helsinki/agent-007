// The read cases of the perf suite (task H05), shared by the timing file (10-reads) and the EXPLAIN sweep (40-explain): one list, so a query
// that is timed is also planned. Each case runs ONE read path as the app role.
import { getSaleDetailRow, listConflictRows, listProductFacets, listProducts, listSaleRows, readFlatListings, readListingMatrix, type Db, type ListProductsQuery } from '../src/index.ts'
import { FIXTURE_ORDER_RANGE } from '../test-support/perf-fixture.ts'

export type ReadCase = { readonly name: string; readonly run: (db: Db) => Promise<unknown>; /** Budget in ms when it differs from N11's 500 (see docs/performance.md). */ readonly budgetMs?: number }

/** `lineId`: any order line of the workspace (the sale detail case). */
export function readCases(ws: string, accountIds: readonly string[], lineId: string): ReadCase[] {
  const accountA = accountIds[0]!
  const products: [string, ListProductsQuery][] = [
    ['default page (newest first, 25)', {}],
    ['page of 100', { pageSize: 100 }],
    ['deep page (offset 9,750)', { page: 391 }],
    ['sort by sku', { sort: 'sku', direction: 'asc' }],
    ['sort by title', { sort: 'title', direction: 'asc' }],
    ['sort by price descending', { sort: 'price', direction: 'desc' }],
    ['sort by available stock', { sort: 'stock', direction: 'desc' }],
    ['filter status LISTED', { statuses: ['LISTED'] }],
    ['filter category + condition + review status', { categories: ['lighting', 'decor'], conditions: ['good'], reviewStatuses: ['approved'] }],
    ['archived only', { archived: 'only' }],
    ['search one word (title)', { search: 'brass' }],
    ['search two words', { search: 'vintage lamp' }],
    ['search a SKU', { search: 'P-7777' }],
    ['search with no match', { search: 'zzzznomatch' }],
    ['search + filter + sort', { search: 'walnut', statuses: ['LISTED', 'UNLISTED'], sort: 'price', direction: 'asc' }],
  ]
  const from = new Date(`${FIXTURE_ORDER_RANGE.from}T00:00:00Z`)
  const to = new Date('2025-12-01T00:00:00Z')
  const sales: [string, Parameters<typeof listSaleRows>[2]][] = [
    ['default page (newest first)', {}],
    ['page of 100', { pageSize: 100 }],
    ['deep page', { page: 150, pageSize: 100 }],
    ['one account + date range', { accountIds: [accountA], from, to }],
    ['payment state + fulfilment state', { paymentStates: ['paid'], fulfilmentStates: ['shipped'] }],
    ['open conflicts', { conflict: 'open' }],
    ['search a SKU', { search: 'P-123' }],
    ['sort by sku', { sort: 'sku', direction: 'asc' }],
    ['sort by order id', { sort: 'order', direction: 'asc' }],
    ['unmatched lines', { match: 'unmatched' }],
  ]
  return [
    ...products.map(([name, query]): ReadCase => ({ name: `products: ${name}`, run: (db) => listProducts(db, ws, query) })),
    { name: 'products: facets', run: (db) => listProductFacets(db, ws) },
    { name: 'matrix: default page (25 x 4)', run: (db) => readListingMatrix(db, ws, {}) },
    { name: 'matrix: page of 50', run: (db) => readListingMatrix(db, ws, { pageSize: 50 }) },
    { name: 'matrix: deep page (offset 9,750)', run: (db) => readListingMatrix(db, ws, { page: 196, pageSize: 50 }) },
    { name: 'matrix: filter listing state published', run: (db) => readListingMatrix(db, ws, { listingStates: ['published'] }) },
    { name: 'matrix: filter drifted', run: (db) => readListingMatrix(db, ws, { drift: 'drifted' }) },
    { name: 'matrix: search + sort by title', run: (db) => readListingMatrix(db, ws, { search: 'vintage', sort: 'title' }) },
    { name: 'flat listings: default page (25)', run: (db) => readFlatListings(db, ws, {}) },
    { name: 'flat listings: page of 100', run: (db) => readFlatListings(db, ws, { pageSize: 100 }) },
    { name: 'flat listings: one account', run: (db) => readFlatListings(db, ws, { accountIds: [accountA] }) },
    { name: 'flat listings: drifted', run: (db) => readFlatListings(db, ws, { drift: 'drifted' }) },
    { name: 'flat listings: sort by account, deep page', run: (db) => readFlatListings(db, ws, { sort: 'account', page: 150, pageSize: 100 }), budgetMs: 1500 },
    ...sales.map(([name, query]): ReadCase => ({ name: `sales: ${name}`, run: (db) => listSaleRows(db, ws, query) })),
    { name: 'sales: open conflicts list', run: (db) => listConflictRows(db, ws, { status: 'open' }) },
    { name: 'sales: one sale detail', run: (db) => getSaleDetailRow(db, ws, lineId) },
  ]
}
