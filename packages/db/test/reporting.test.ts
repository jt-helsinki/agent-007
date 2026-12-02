// Metric catalog on real PostgreSQL (task RPT01): known financial fixtures with refunds, mixed currencies, missing cost and fees,
// partial data, time zones, exact decimals (no float), workspace isolation and the version stamp on every result.
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { METRIC_CATALOG, toWire, type MetricId } from '@marketplace/domain'
import { REPORT_IMPLEMENTATIONS, ReportError, runReport } from '../src/index.ts'
import { aiGenerations, financialEntries, jobRecords, products, workspaces } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { allowSeveralWorkspaces, newAccount, newLine, newListing, newMovement, newOrder, newProduct, newWorkspace, openDb, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb(undefined, 10)
let ws: Awaited<ReturnType<typeof newWorkspace>>
let acctA: Awaited<ReturnType<typeof newAccount>>
let acctB: Awaited<ReturnType<typeof newAccount>>

beforeAll(async () => { await restoreSingleWorkspace(pool) })
afterAll(async () => {
  await truncateAllPublicTables(pool)
  await restoreSingleWorkspace(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  await restoreSingleWorkspace(pool)
  ws = await newWorkspace(db)
  acctA = await newAccount(db, ws.id, { enabled: true, displayName: 'Shop A' })
  acctB = await newAccount(db, ws.id, { enabled: true, displayName: 'Shop B', providerKey: 'mock_ledger' })
})

const MAY = { from: '2026-05-01', to: '2026-05-31' }
type EntryOver = Partial<typeof financialEntries.$inferInsert>
const entry = (orderId: string, accountId: string, entryType: string, amountMinor: bigint, over: EntryOver = {}) =>
  db.insert(financialEntries).values({ workspaceId: ws.id, accountId, orderId, entryType, currency: 'EUR', amountMinor, effectiveAt: new Date('2026-05-15T00:00:00Z'), source: 'orders.poll', completeness: 'complete', ...over })

type OrderSpec = { at: string; unit: bigint; qty?: number; pay?: string; cancel?: string; currency?: string; cost?: [bigint, string] | null; account?: typeof acctA }
async function order(spec: OrderSpec) {
  const account = spec.account ?? acctA
  const currency = spec.currency ?? 'EUR'
  const o = await newOrder(db, ws.id, account.id, { orderedAt: new Date(spec.at), paidAt: new Date(spec.at), paymentState: spec.pay ?? 'paid', cancellationState: spec.cancel ?? 'none', currency })
  const cost = spec.cost === undefined ? null : spec.cost
  const l = await newLine(db, ws.id, o.id, null, {
    quantity: spec.qty ?? 1, unitPriceMinor: spec.unit, currency,
    ...(cost ? { costSnapshotMinor: cost[0], costSnapshotCurrency: cost[1] } : {}),
  })
  return { o, l, account }
}

/**
 * The known fixture (all May 2026, Europe/Helsinki). EUR orders in range: O1 O2 O3 O5 O9 O10; USD: O4. Out: O6 cancelled, O7 pending, O8 June,
 * O11 on 2026-05-31T21:30Z which is 1 June in Helsinki. O10 (2026-04-30T21:30Z) is 1 May in Helsinki: in.
 */
async function fixture() {
  const o1 = await order({ at: '2026-05-10T10:00:00Z', unit: 10000n, cost: [4000n, 'EUR'] })
  await entry(o1.o.id, acctA.id, 'fee', -1000n)
  await entry(o1.o.id, acctA.id, 'shipping', 500n)
  await entry(o1.o.id, acctA.id, 'shipping', -300n)
  await entry(o1.o.id, acctA.id, 'tax', -2400n) // pass-through: never in any figure

  const o2 = await order({ at: '2026-05-11T10:00:00Z', unit: 5000n, qty: 2, pay: 'partially_refunded', cost: [1500n, 'EUR'] })
  await entry(o2.o.id, acctA.id, 'fee', -800n)
  await entry(o2.o.id, acctA.id, 'refund', 0n, { completeness: 'incomplete', sourceRef: 'refund:o2:partial' }) // the contract has no amount
  await entry(o2.o.id, acctA.id, 'shipping', 100n)

  const o3 = await order({ at: '2026-05-12T10:00:00Z', unit: 3000n, pay: 'refunded', cost: null })
  await entry(o3.o.id, acctA.id, 'fee', -300n, { completeness: 'estimated' })
  await entry(o3.o.id, acctA.id, 'refund', -3000n)

  const o4 = await order({ at: '2026-05-13T10:00:00Z', unit: 8000n, currency: 'USD', cost: [2000n, 'USD'], account: acctB })
  await entry(o4.o.id, acctB.id, 'fee', -500n, { currency: 'USD' })
  await entry(o4.o.id, acctB.id, 'shipping', 100n, { currency: 'USD' })

  await order({ at: '2026-05-14T10:00:00Z', unit: 2500n, cost: [2500n, 'USD'] }) // O5: cost in another currency, no fee, no shipping

  await order({ at: '2026-05-15T10:00:00Z', unit: 999n, cancel: 'cancelled' }) // O6
  await order({ at: '2026-05-16T10:00:00Z', unit: 999n, pay: 'pending' }) // O7
  await order({ at: '2026-06-02T10:00:00Z', unit: 4000n, cost: [1000n, 'EUR'] }) // O8: June

  const o9 = await order({ at: '2026-05-20T10:00:00Z', unit: 6000n, pay: 'partially_refunded', cost: [1000n, 'EUR'] })
  await entry(o9.o.id, acctA.id, 'fee', -400n)
  await entry(o9.o.id, acctA.id, 'refund', 0n, { completeness: 'incomplete', sourceRef: 'refund:o9:partial' })
  await entry(o9.o.id, acctA.id, 'refund', -2000n, { source: 'manual', sourceRef: 'adj:v1:o9' }) // the owner settled the placeholder

  const o10 = await order({ at: '2026-04-30T21:30:00Z', unit: 1000n, cost: [300n, 'EUR'] })
  await entry(o10.o.id, acctA.id, 'fee', -100n)
  await entry(o10.o.id, acctA.id, 'shipping', 50n)

  await order({ at: '2026-05-31T21:30:00Z', unit: 777n }) // O11: June in Helsinki
}

const sales = async (over: Parameters<typeof runReport>[2] = MAY) => (await runReport(db, ws.id, over, ['sales.revenue', 'sales.contribution', 'finance.fees_refunds'])).metrics

describe('sales metrics on the known fixture', () => {
  beforeEach(fixture)

  it('sales.revenue: gross before refunds, refunds with their status, net incomplete while a refund is missing', async () => {
    const m = await sales()
    const rows = m['sales.revenue']!.rows
    expect(rows.map((r) => r.currency)).toEqual(['EUR', 'USD']) // never summed across currencies
    const eur = rows[0]!
    expect(eur).toMatchObject({ orders: 6, lines: 6, units: 7, gross: { minor: 32500n, currency: 'EUR' } })
    expect(eur.refunds).toMatchObject({ status: 'incomplete', amountMinor: -5000n, counts: { known: 5, incomplete: 1, unknown: 0 } })
    expect(eur.netItem).toMatchObject({ status: 'incomplete', amountMinor: 27500n })
    const usd = rows[1]!
    expect(usd).toMatchObject({ orders: 1, gross: { minor: 8000n, currency: 'USD' } })
    expect(usd.refunds).toMatchObject({ status: 'known', amountMinor: 0n }) // paid and never refunded: a known zero
    expect(usd.netItem).toMatchObject({ status: 'known', amountMinor: 8000n })
  })

  it('sales.contribution: missing fee, shipping and cost are unknown components, never zero', async () => {
    const rows = (await sales())['sales.contribution']!.rows
    const eur = rows.find((r) => r.currency === 'EUR')!
    expect(eur.components.fees).toMatchObject({ status: 'incomplete', amountMinor: -2600n, counts: { known: 4, estimated: 1, unknown: 1 } })
    expect(eur.components.shipping).toMatchObject({ status: 'incomplete', amountMinor: 350n, collected: { minor: 650n }, expense: { minor: -300n }, counts: { known: 3, unknown: 3 } })
    expect(eur.components.adjustments).toMatchObject({ status: 'known', amountMinor: 0n })
    expect(eur.components.costOfGoodsSold).toMatchObject({ status: 'incomplete', amountMinor: 8300n, counts: { known: 4, unknown: 2 } }) // missing cost and a cost in another currency
    expect(eur.components.refunds).toMatchObject({ status: 'incomplete', amountMinor: -5000n })
    expect(eur.contribution).toEqual({ amount: { minor: 16950n, currency: 'EUR' }, status: 'incomplete' })
    const usd = rows.find((r) => r.currency === 'USD')!
    expect(usd.contribution).toEqual({ amount: { minor: 5600n, currency: 'USD' }, status: 'known' }) // 8000 - 500 + 100 - 2000
  })

  it('tax is excluded and the settled manual refund replaces its imported placeholder', async () => {
    const eur = (await sales())['sales.revenue']!.rows[0]!
    // O9: placeholder (0, incomplete) superseded by the manual complete -2000, so the order counts as known; only O2 stays incomplete.
    expect(eur.refunds.counts.incomplete).toBe(1)
    expect(eur.refunds.amountMinor).toBe(-3000n + -2000n)
    const all = JSON.stringify(toWire(await sales()))
    expect(all).not.toContain('2400')
  })

  it('finance.fees_refunds: rates only when the figure is usable, exact to 4 places', async () => {
    const rows = (await sales())['finance.fees_refunds']!.rows
    const eur = rows.find((r) => r.currency === 'EUR')!
    expect(eur).toMatchObject({ orders: 6, refundedOrders: 2, feeRate: null, refundRate: null }) // fees and refunds are incomplete: no rate
    const usd = rows.find((r) => r.currency === 'USD')!
    expect(usd).toMatchObject({ feeRate: '0.0625', refundRate: '0.0000', refundedOrders: 0 })
    expect(usd.fees).toMatchObject({ status: 'known', amountMinor: -500n })
  })

  it('currency, account and date-basis filters', async () => {
    const usd = await sales({ ...MAY, currency: 'USD' })
    expect(usd['sales.revenue']!.rows.map((r) => r.currency)).toEqual(['USD'])
    const b = await sales({ ...MAY, accountIds: [acctB.id] })
    expect(b['sales.revenue']!.rows).toHaveLength(1)
    expect(b['sales.revenue']!.rows[0]).toMatchObject({ currency: 'USD', orders: 1 })
    expect((await sales({ ...MAY, accountIds: [randomUUID()] }))['sales.revenue']!.rows).toEqual([])
    const paid = await runReport(db, ws.id, { ...MAY, dateBasis: 'paid' }, ['sales.revenue'])
    expect(paid.metrics['sales.revenue']!.rows[0]).toMatchObject({ orders: 6 })
    await pool.query('update customer_orders set paid_at = null where workspace_id = $1 and ordered_at = $2', [ws.id, '2026-05-10T10:00:00Z'])
    const undated = await runReport(db, ws.id, { ...MAY, dateBasis: 'paid' }, ['sales.revenue'])
    expect(undated.metrics['sales.revenue']!.rows[0]).toMatchObject({ orders: 5 })
    expect(undated.metrics['sales.revenue']!.excluded.undatedOrders).toBe(1)
  })

  it('groups by month in the report time zone and by account', async () => {
    const m = await sales({ from: '2026-05-01', to: '2026-06-30', groupBy: 'month' })
    const eur = m['sales.revenue']!.rows.filter((r) => r.currency === 'EUR')
    expect(eur.map((r) => [r.bucket, r.orders])).toEqual([['2026-05', 6], ['2026-06', 2]]) // O8 and O11 (1 June in Helsinki)
    const byAccount = await sales({ ...MAY, groupBy: 'account' })
    expect(byAccount['sales.revenue']!.rows.map((r) => [r.currency, r.bucket])).toEqual([['EUR', acctA.id], ['USD', acctB.id]].sort())
  })

  it('the time zone moves the day boundary and is configurable on the workspace', async () => {
    const helsinki = await sales()
    expect(helsinki['sales.revenue']!.rows[0]!.orders).toBe(6)
    const utc = await sales({ ...MAY, timezone: 'UTC' })
    // O10 (21:30Z on 30 April) leaves and O11 (21:30Z on 31 May) joins: same count, different set.
    expect(utc['sales.revenue']!.rows[0]).toMatchObject({ orders: 6, gross: { minor: 32500n - 1000n + 777n } })
    expect(helsinki['sales.revenue']!.rows[0]!.gross.minor).toBe(32500n)
    await db.update(workspaces).set({ timezone: 'UTC' }).where(eq(workspaces.id, ws.id))
    const configured = await runReport(db, ws.id, MAY, ['sales.revenue'])
    expect(configured.scope.timezone).toBe('UTC')
    expect(configured.interval).toEqual({ from: '2026-05-01T00:00:00Z', to: '2026-06-01T00:00:00Z' })
  })

  it('resolves the interval in Helsinki (UTC+3 in summer)', async () => {
    const run = await runReport(db, ws.id, MAY, ['sales.revenue'])
    expect(run.interval).toEqual({ from: '2026-04-30T21:00:00Z', to: '2026-05-31T21:00:00Z' })
  })
})

describe('exactness and edges', () => {
  it('sums beyond 64 bits exactly and never goes through a float', async () => {
    const big = 4_000_000_000_000_000_000n // three of these overflow a bigint column sum
    for (let i = 0; i < 3; i++) await order({ at: `2026-05-0${i + 1}T10:00:00Z`, unit: big })
    const eur = (await sales())['sales.revenue']!.rows[0]!
    expect(eur.gross.minor).toBe(12_000_000_000_000_000_000n)
    expect(eur.gross.minor > 2n ** 63n - 1n).toBe(true)
    expect(JSON.stringify(toWire(eur))).toContain('"12000000000000000000"')
  })

  it('an empty selection is empty rows, not zero rows', async () => {
    const m = await sales()
    expect(m['sales.revenue']!.rows).toEqual([])
    const s = (await runReport(db, ws.id, MAY, ['inventory.sell_through'])).metrics['inventory.sell_through']!.rows[0]!
    expect(s).toMatchObject({ openingUnits: 0, additions: 0, denominator: 0, sellThrough: null }) // undefined, not 0
  })

  it('refuses a bad scope with a code', async () => {
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof ReportError ? e.code : `other:${String(e)}`))
    expect(await code(runReport(db, ws.id, { ...MAY, timezone: 'Nowhere/Land' }))).toBe('invalid_timezone')
    expect(await code(runReport(db, ws.id, { from: '2026-05-31', to: '2026-05-01' }))).toBe('range_reversed')
    expect(await code(runReport(db, randomUUID(), MAY))).toBe('workspace_not_found')
  })

  it('never reads another workspace', async () => {
    await fixture()
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    const acct = await newAccount(db, other.id, { enabled: true })
    const o = await newOrder(db, other.id, acct.id, { orderedAt: new Date('2026-05-10T10:00:00Z'), paymentState: 'paid' })
    await newLine(db, other.id, o.id, null, { unitPriceMinor: 123456n })
    await newProduct(db, other.id, { onHand: 9, costMinor: 1n })
    const mine = await runReport(db, ws.id, MAY)
    expect(JSON.stringify(toWire(mine))).not.toContain('123456')
    expect(mine.metrics['sales.revenue']!.rows[0]!.gross.minor).toBe(32500n)
    const theirs = await runReport(db, other.id, MAY)
    expect(theirs.metrics['sales.revenue']!.rows[0]!.gross.minor).toBe(123456n)
    await restoreSingleWorkspace(pool).catch(() => undefined)
  })
})

describe('inventory metrics', () => {
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000)
  beforeEach(async () => {
    await newProduct(db, ws.id, { onHand: 3, reserved: 1, costMinor: 1000n, createdAt: daysAgo(10) })
    await newProduct(db, ws.id, { onHand: 2, costMinor: null, createdAt: daysAgo(60) })
    await newProduct(db, ws.id, { onHand: 4, costMinor: 500n, createdAt: daysAgo(400) })
    await newProduct(db, ws.id, { onHand: 0, costMinor: 9999n }) // no stock: out
    await newProduct(db, ws.id, { onHand: 5, costMinor: 9999n, archivedAt: new Date() }) // archived: out
    await newProduct(db, ws.id, { onHand: 1, costMinor: 2500n, currency: 'USD', createdAt: daysAgo(5) })
  })

  it('valuation: units times recorded cost per currency, unknown cost counted and never valued at zero', async () => {
    const rows = (await runReport(db, ws.id, MAY, ['inventory.valuation'])).metrics['inventory.valuation']!.rows
    const eur = rows.find((r) => r.currency === 'EUR')!
    expect(eur).toMatchObject({ products: 3, units: 9, reservedUnits: 1, unknownCost: { products: 1, units: 2 } })
    expect(eur.value).toMatchObject({ status: 'incomplete', amountMinor: 5000n }) // 3x1000 + 4x500
    const usd = rows.find((r) => r.currency === 'USD')!
    expect(usd.value).toMatchObject({ status: 'known', amountMinor: 2500n })
  })

  it('valuation honours the currency filter', async () => {
    const rows = (await runReport(db, ws.id, { ...MAY, currency: 'USD' }, ['inventory.valuation'])).metrics['inventory.valuation']!.rows
    expect(rows.map((r) => r.currency)).toEqual(['USD'])
  })

  it('age: five buckets per currency, empty buckets are known zeros, unknown cost stays unknown', async () => {
    const rows = (await runReport(db, ws.id, MAY, ['inventory.age'])).metrics['inventory.age']!.rows
    const eur = rows.find((r) => r.currency === 'EUR')!
    expect(eur.buckets.map((b) => b.bucket)).toEqual(['0-30', '31-90', '91-180', '181-365', '366+'])
    expect(eur.buckets.map((b) => b.units)).toEqual([3, 2, 0, 0, 4])
    expect(eur.buckets[0]!.value).toMatchObject({ status: 'known', amountMinor: 3000n })
    expect(eur.buckets[1]!.value).toMatchObject({ status: 'unknown', amountMinor: null }) // only an unknown cost: not zero
    expect(eur.buckets[2]!.value).toMatchObject({ status: 'known', amountMinor: 0n })
    expect(eur.buckets[4]!.value).toMatchObject({ status: 'known', amountMinor: 2000n })
    expect(rows.find((r) => r.currency === 'USD')!.buckets[0]!.units).toBe(1)
  })
})

describe('sell-through', () => {
  it('opening + additions as denominator; reversals reduce sold; write-offs are reported, not in the ratio', async () => {
    const p = await newProduct(db, ws.id, { onHand: 0, category: 'lamps' })
    const q = await newProduct(db, ws.id, { onHand: 0, category: 'chairs' })
    const { l } = await order({ at: '2026-05-05T10:00:00Z', unit: 100n })
    const mv = (productId: string, over: Parameters<typeof newMovement>[3]) => newMovement(db, ws.id, productId, over)
    await mv(p.id, { onHandDelta: 10, reason: 'initial_stock', createdAt: new Date('2026-04-15T10:00:00Z') })
    await mv(p.id, { onHandDelta: -1, reason: 'sale', orderLineId: l.id, createdAt: new Date('2026-04-20T10:00:00Z') }) // opening 9
    await mv(p.id, { onHandDelta: 5, reason: 'initial_stock', createdAt: new Date('2026-05-02T10:00:00Z') })
    await mv(p.id, { onHandDelta: 2, reason: 'manual_adjustment', createdAt: new Date('2026-05-03T10:00:00Z') })
    await mv(p.id, { onHandDelta: -1, reason: 'manual_adjustment', createdAt: new Date('2026-05-04T10:00:00Z') })
    await mv(p.id, { onHandDelta: -4, reason: 'sale', orderLineId: l.id, createdAt: new Date('2026-05-05T10:00:00Z') })
    await mv(p.id, { onHandDelta: -2, reason: 'sale', orderLineId: l.id, createdAt: new Date('2026-05-06T10:00:00Z') })
    await mv(p.id, { onHandDelta: 1, reason: 'return_restock', createdAt: new Date('2026-05-07T10:00:00Z') })
    await mv(p.id, { onHandDelta: -3, reason: 'sale', orderLineId: l.id, createdAt: new Date('2026-06-01T10:00:00Z') }) // after the interval
    await mv(p.id, { reservedDelta: 1, onHandDelta: 0, reason: 'reservation', createdAt: new Date('2026-05-08T10:00:00Z') }) // reservations do not move on-hand
    await mv(q.id, { onHandDelta: 100, reason: 'initial_stock', createdAt: new Date('2026-05-02T10:00:00Z') })

    const all = (await runReport(db, ws.id, MAY, ['inventory.sell_through'])).metrics['inventory.sell_through']!.rows[0]!
    expect(all).toMatchObject({ openingUnits: 9, additions: 107, unitsSold: 6, reversals: 1, netUnitsSold: 5, writtenOff: 1, denominator: 116 })
    expect(all.sellThrough).toBe('0.0431') // 5 / 116
    const lamps = (await runReport(db, ws.id, { ...MAY, category: 'lamps' }, ['inventory.sell_through'])).metrics['inventory.sell_through']!.rows[0]!
    expect(lamps).toMatchObject({ openingUnits: 9, additions: 7, denominator: 16, netUnitsSold: 5, sellThrough: '0.3125' })
  })
})

describe('listing coverage', () => {
  it('live, pending, inactive and none per enabled account; the manual and disabled accounts are out', async () => {
    const pa = await newProduct(db, ws.id, { onHand: 1, status: 'LISTED' })
    const pb = await newProduct(db, ws.id, { onHand: 2 })
    await newProduct(db, ws.id, { onHand: 1, status: 'SOLD' })
    await newProduct(db, ws.id, { onHand: 0 })
    await newProduct(db, ws.id, { onHand: 1, archivedAt: new Date() })
    const disabled = await newAccount(db, ws.id, { enabled: false })
    const manual = await newAccount(db, ws.id, { enabled: true, providerKey: 'manual', externalAccountId: 'manual-sales' })
    await newListing(db, ws.id, pa.id, acctA.id, { desiredState: 'active', observedState: 'active' })
    await newListing(db, ws.id, pa.id, acctB.id, { desiredState: 'active', observedState: 'unknown' })
    await newListing(db, ws.id, pb.id, acctA.id, { desiredState: 'inactive', observedState: 'inactive' })
    await newListing(db, ws.id, pb.id, disabled.id, { desiredState: 'active', observedState: 'active' })
    await newListing(db, ws.id, pb.id, manual.id, { desiredState: 'active', observedState: 'active' })

    const data = (await runReport(db, ws.id, MAY, ['listings.coverage'])).metrics['listings.coverage']!.rows[0]!
    expect(data).toMatchObject({ eligibleProducts: 2, uncoveredEverywhere: 1 })
    expect(data.accounts.map((a) => [a.displayName, a.eligible, a.live, a.pending, a.inactive, a.none, a.coverage])).toEqual([
      ['Shop A', 2, 1, 0, 1, 0, '0.5000'],
      ['Shop B', 2, 0, 1, 0, 1, '0.0000'],
    ])
    const only = (await runReport(db, ws.id, { ...MAY, accountIds: [acctB.id] }, ['listings.coverage'])).metrics['listings.coverage']!.rows[0]!
    expect(only.accounts.map((a) => a.displayName)).toEqual(['Shop B'])
  })

  it('no eligible product: the ratio is null, not zero', async () => {
    const data = (await runReport(db, ws.id, MAY, ['listings.coverage'])).metrics['listings.coverage']!.rows[0]!
    expect(data.accounts.map((a) => a.coverage)).toEqual([null, null])
  })
})

describe('operations', () => {
  it('jobs by status and type, AI cost per currency with unknown cost counted, never zero', async () => {
    const product = await newProduct(db, ws.id)
    const at = new Date('2026-05-10T10:00:00Z')
    const job = (jobType: string, status: string) => db.insert(jobRecords).values({ workspaceId: ws.id, jobType, status, createdAt: at })
    await job('media.derive_image', 'succeeded')
    await job('media.derive_image', 'failed')
    await job('orders.poll', 'succeeded')
    await job('orders.poll', 'succeeded').then(() => db.insert(jobRecords).values({ workspaceId: ws.id, jobType: 'orders.poll', status: 'succeeded', createdAt: new Date('2026-07-01T00:00:00Z') })) // outside
    const gen = (status: string, costMicros: bigint | null, hash: string) => db.insert(aiGenerations).values({
      workspaceId: ws.id, productId: product.id, inputHash: hash, provider: 'fixture', model: 'fixture', promptVersion: 'v1', schemaVersion: 1, status, createdAt: at,
      ...(status === 'succeeded' ? { validatedSuggestions: {} } : {}), ...(costMicros === null ? {} : { costMicros, costCurrency: 'EUR' }),
    })
    await gen('succeeded', 1500n, 'h1')
    await gen('succeeded', 2500n, 'h2')
    await gen('succeeded', null, 'h3')
    await gen('failed', null, 'h4')
    await gen('pending', null, 'h5')

    const d = (await runReport(db, ws.id, MAY, ['operations.automation'])).metrics['operations.automation']!.rows[0]!
    expect(d.jobs.byStatus).toEqual([{ status: 'failed', count: 1 }, { status: 'succeeded', count: 3 }])
    expect(d.jobs.byType).toEqual([{ jobType: 'media.derive_image', total: 2, failed: 1 }, { jobType: 'orders.poll', total: 2, failed: 0 }])
    expect(d.ai.generations).toEqual([{ status: 'failed', count: 1 }, { status: 'pending', count: 1 }, { status: 'succeeded', count: 3 }])
    expect(d.ai.unknownCostGenerations).toBe(1)
    expect(d.ai.cost).toEqual([{ currency: 'EUR', micros: 4000n, status: 'incomplete', counts: { known: 2, estimated: 0, incomplete: 0, unknown: 1 } }])
  })
})

describe('version stamp, as-of and wire format', () => {
  it('the SQL implements exactly the catalog version of every metric', () => {
    for (const m of METRIC_CATALOG) expect(REPORT_IMPLEMENTATIONS[m.id], m.id).toBe(m.version)
    expect(Object.keys(REPORT_IMPLEMENTATIONS).sort()).toEqual(METRIC_CATALOG.map((m) => m.id).sort())
  })

  it('every metric carries its id, version, the same as-of and the scope; snapshot metrics carry no interval', async () => {
    const run = await runReport(db, ws.id, MAY)
    expect(Object.keys(run.metrics).sort()).toEqual(METRIC_CATALOG.map((m) => m.id).sort())
    for (const m of METRIC_CATALOG) {
      const stamp = run.metrics[m.id as MetricId]!.stamp
      expect(stamp).toMatchObject({ metricId: m.id, metricVersion: m.version, asOf: run.asOf, scope: run.scope })
      expect(stamp.interval).toEqual(m.time === 'interval' ? run.interval : null)
    }
    expect(Number.isNaN(Date.parse(run.asOf))).toBe(false)
    expect(run.displayCurrency).toBe('EUR')
  })

  it('the whole report serialises with no bigint left and no float for money', async () => {
    await fixture()
    const run = await runReport(db, ws.id, MAY)
    const text = JSON.stringify(toWire(run))
    expect(JSON.parse(text).metrics['sales.revenue'].rows[0].gross).toEqual({ minor: '32500', currency: 'EUR' })
    expect(() => JSON.stringify(run)).toThrow() // raw bigint: the wire function is mandatory
  })

  it('uses the workspace default currency only as a display default', async () => {
    await db.update(workspaces).set({ defaultCurrency: 'SEK' }).where(eq(workspaces.id, ws.id))
    const run = await runReport(db, ws.id, MAY, ['sales.revenue'])
    expect(run.displayCurrency).toBe('SEK')
    expect(run.metrics['sales.revenue']!.rows).toEqual([]) // no conversion, no invented SEK row
  })

  it('is read only: a report writes nothing', async () => {
    await fixture()
    const before = (await pool.query('select (select count(*) from financial_entries) + (select count(*) from customer_orders) + (select count(*) from audit_logs) as n')).rows[0].n
    await runReport(db, ws.id, MAY)
    const after = (await pool.query('select (select count(*) from financial_entries) + (select count(*) from customer_orders) + (select count(*) from audit_logs) as n')).rows[0].n
    expect(after).toBe(before)
    await expect(db.transaction((tx) => tx.update(products).set({ location: 'x' }), { accessMode: 'read only' })).rejects.toThrow()
  })
})
