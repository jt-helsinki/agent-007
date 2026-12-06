// Order ingestion and the sync-machinery reads over the fixture (task H05). This file WRITES (new orders, sales, delist jobs), so it runs after the read files.
// Invariants are asserted after the batch: one sale movement per matched line, the ledger still sums to on_hand, a replay of the whole batch changes nothing.
import { afterAll, describe, expect, inject, it } from 'vitest'
import type { IngestOrder } from '@marketplace/domain'
import { findQuantityDrift, findStuckUncertainIntents, ingestOrder, listDifferences, loadReconcileSubject, readSyncHealth } from '../src/index.ts'
import { openAppDb, openOwnerPool } from './harness.ts'
import { measure, perfSkipped, report } from './measure.ts'

const fixture = inject('fixture')
const { db, close } = openAppDb()
const owner = openOwnerPool()
const ws = fixture.workspaceId
afterAll(async () => { await close(); await owner.end() })

const BATCH = 300
const orderAt = '2026-05-31T12:00:00.000Z'

describe.skipIf(perfSkipped)('order ingestion on the fixture', () => {
  it('a batch of orders: per-order latency, then a replay is all duplicates and changes nothing', async () => {
    const targets = (await owner.query(
      `select l.external_listing_id as ext, l.account_id, p.id as product_id from listings l join products p on p.id = l.product_id
       where l.observed_state = 'active' and p.on_hand >= 2 and p.archived_at is null order by l.id limit ${BATCH}`)).rows as { ext: string; account_id: string; product_id: string }[]
    expect(targets).toHaveLength(BATCH)
    const orders = targets.map((t, n): { accountId: string; order: IngestOrder } => ({
      accountId: t.account_id,
      order: { externalOrderId: `PERF-${n}`, payment: 'paid', cancellation: 'none', fulfilment: 'unfulfilled', placedAt: orderAt, paidAt: orderAt, updatedAt: orderAt,
        total: { minor: '2000', currency: 'EUR' }, buyer: { ref: `perf-buyer-${n}` },
        lines: [{ externalLineId: 'L-1', externalListingId: t.ext, sku: null, title: 'perf', quantity: 1, unitPrice: { minor: '2000', currency: 'EUR' } }] },
    }))
    const samples: number[] = []
    const started = performance.now()
    for (const o of orders) {
      const t = performance.now()
      const r = await ingestOrder(db, { workspaceId: ws, accountId: o.accountId, order: o.order, verified: true })
      samples.push(performance.now() - t)
      expect(r.outcome).toBe('ingested')
    }
    const totalMs = performance.now() - started
    report('db', `ingestion: one order (matched, sale committed), batch of ${BATCH}`, samples, 250)
    report('db', `ingestion: orders per second (batch of ${BATCH}, serial)`, [BATCH / (totalMs / 1000)], null, { unit: 'orders/s', note: 'informational' })

    const sales = (await owner.query(`select count(*)::int n from inventory_movements where idempotency_key like 'fx:sale:%' or order_line_id in (select id from order_lines where external_line_id = 'L-1' and order_id in (select id from customer_orders where external_order_id like 'PERF-%'))`)).rows[0].n as number
    expect(sales).toBeGreaterThan(16000)
    const perfSales = (await owner.query(`select count(*)::int n from inventory_movements m join order_lines l on l.id = m.order_line_id join customer_orders o on o.id = l.order_id where o.external_order_id like 'PERF-%' and m.reason = 'sale'`)).rows[0].n as number
    expect(perfSales, 'exactly one sale movement per ingested order').toBe(BATCH)
    const drift = (await owner.query(`select count(*)::int n from products p left join (select product_id, sum(on_hand_delta) s from inventory_movements group by 1) m on m.product_id = p.id where p.on_hand <> coalesce(m.s, 0)`)).rows[0].n as number
    expect(drift, 'every product ledger still sums to on_hand').toBe(0)

    const before = (await owner.query(`select (select count(*) from customer_orders)::int o, (select count(*) from inventory_movements)::int m`)).rows[0]
    const replay: number[] = []
    for (const o of orders) {
      const t = performance.now()
      const r = await ingestOrder(db, { workspaceId: ws, accountId: o.accountId, order: o.order, verified: true })
      replay.push(performance.now() - t)
      expect(r.outcome).toBe('duplicate')
    }
    report('db', 'ingestion: one duplicate delivery', replay, 250)
    expect((await owner.query(`select (select count(*) from customer_orders)::int o, (select count(*) from inventory_movements)::int m`)).rows[0]).toEqual(before)
  })

  it('reconciliation and sync reads over one account of 7,500 listings', async () => {
    const account = fixture.accountIds[0]!
    const subject = await loadReconcileSubject(db, ws, account)
    expect(subject!.listings.length).toBeGreaterThan(5000)
    await measure('db', 'reconcile: load one account (7.5k listings)', () => loadReconcileSubject(db, ws, account), { budgetMs: 1500, runs: 8 })
    await measure('db', 'reconcile: list differences page', () => listDifferences(db, { workspaceId: ws, limit: 50, offset: 0 }), { budgetMs: 500 })
    await measure('db', 'sync: quantity drift sweep (limit 200)', () => findQuantityDrift(db, ws, 200), { budgetMs: 1000 })
    await measure('db', 'sync: stuck uncertain intents', () => findStuckUncertainIntents(db, ws), { budgetMs: 500 })
    await measure('db', 'sync: health of every account', () => readSyncHealth(db, ws), { budgetMs: 500 })
  })
})
