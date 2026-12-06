// Failure injection (task H05) on real PostgreSQL as the app role, with the M02 mock provider: the database CONNECTION is killed mid-transaction
// (`pg_terminate_backend` from a trigger, which is what a crash, a restart or a network drop looks like to the process: no ROLLBACK is ever sent), a provider
// times out after applying a write, and the same delivery arrives more than once, even at the same time. After every injection the invariants are asserted:
// no stock decremented twice, no second remote write, no lost (or doubled) notification, and the ledger sums to on_hand. Storage write failure is in
// media-download.test.ts ('io_error'); the S06 files cover raised errors, replays and redelivery of every task (reliability-*.test.ts).
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { ingestOrder, runCommitSale, type Db } from '@marketplace/db'
import type { IngestOrder } from '@marketplace/domain'
import { pollAccountOrders } from '../src/orders/poll.ts'
import { listingSyncQuantity } from '../src/tasks/listing-maintenance.ts'
import { openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'
import { makeContext } from '../test-support/media.ts'
import { createWorld, SEC, type World } from '../test-support/reliability.ts'

let h: Handles
let w: World
before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
  // a killed backend makes pg emit 'error' on the client (checked out, so no pool listener) as well as reject the query; the rejection is what the tests assert on
  h.app.on('connect', (client) => client.on('error', () => undefined))
  h.app.on('error', () => undefined)
})
after(async () => {
  await dropKill()
  await h?.close()
})
beforeEach(async () => {
  if (skipDb) return
  await dropKill()
  await h.reset()
  w = await createWorld(h)
})

const arm = (name: string) => h.owner.query(`insert into settings (workspace_id, key, value) values ($1, $2, 'true'::jsonb) on conflict do nothing`, [w.workspaceId, `h05.${name}`])
const disarm = (name: string) => h.owner.query(`delete from settings where key = $1`, [`h05.${name}`])
/** A trigger that KILLS the connection of the statement's own session (when armed and `when` holds): the transaction is aborted by the server, the client sees a dropped connection. */
async function killTrigger(table: string, key: string, event: 'insert' | 'update', when = 'true') {
  await h.owner.query(`create or replace function h05_kill_${key}() returns trigger language plpgsql as $$ begin if ${when} and exists (select 1 from settings where key = 'h05.${key}') then perform pg_terminate_backend(pg_backend_pid()); perform pg_sleep(5); end if; return new; end $$`)
  await h.owner.query(`drop trigger if exists h05_kill_${key} on ${table}`)
  await h.owner.query(`create trigger h05_kill_${key} before ${event} on ${table} for each row execute function h05_kill_${key}()`)
}
async function dropKill() {
  if (!h) return
  for (const [table, key] of [['inventory_movements', 'sale'], ['notifications', 'note'], ['operation_intents', 'settle']] as const) {
    await h.owner.query(`drop trigger if exists h05_kill_${key} on ${table}`)
    await h.owner.query(`drop function if exists h05_kill_${key}()`)
  }
}
// The shared fixture sets on_hand directly; the ledger check needs the opening stock as an initial_stock movement, like createProduct writes it.
const liveProduct = async (stock: number, accountId: string) => {
  const p = await w.liveProduct(stock, accountId)
  await h.owner.query(`insert into inventory_movements (workspace_id, product_id, on_hand_delta, reason, idempotency_key) values ($1, $2, $3, 'initial_stock', $4)`, [w.workspaceId, p.productId, stock, `initial_stock:${p.productId}`])
  return p
}
const sale = async (accountId: string, productId: string, quantity = 1) => {
  const lineId = await w.orderLine(accountId, productId, quantity)
  return { lineId, run: () => runCommitSale(w.db() as Db, { workspaceId: w.workspaceId, orderLineId: lineId }) }
}
const ledgerConsistent = async () => assert.equal((await h.owner.query(`select count(*)::int n from products p left join (select product_id, sum(on_hand_delta) s from inventory_movements group by 1) m on m.product_id = p.id where p.on_hand <> coalesce(m.s, 0)`)).rows[0].n, 0)

describe('database connection dropped mid-transaction', { skip: skipDb }, () => {
  test('order ingestion: the connection dies while the sale is written: nothing is stored, the cursor stays, the replay stores one order and decrements stock once', async () => {
    const a = await w.connected()
    const { productId, remoteId } = await liveProduct(3, a)
    w.seed({ listing: remoteId })
    await killTrigger('inventory_movements', 'sale', 'insert')
    await arm('sale')
    const poll = () => pollAccountOrders({ db: w.db(), resolver: w.resolver, now: () => w.mock.clock.now(), random: () => 0 }, { workspaceId: w.workspaceId, accountId: a })
    await assert.rejects(poll(), 'a dropped connection is an error the caller sees, never a silent success')
    assert.equal(await w.count('customer_orders'), 0)
    assert.equal(await w.count('incoming_events'), 0)
    assert.equal(await w.count('inventory_movements', `reason = 'sale'`), 0)
    assert.equal(await w.onHand(productId), 3)
    await disarm('sale')
    // the lease the dead run held: a fresh poll must not be blocked for ever (expire it as the clock would)
    w.clock.advance(60 * 60 * SEC)
    const replay = await poll()
    assert.equal(replay.kind, 'completed')
    assert.equal(await w.count('customer_orders'), 1)
    assert.equal(await w.count('inventory_movements', `reason = 'sale'`), 1)
    assert.equal(await w.onHand(productId), 2)
    assert.equal(await w.ledgerSum(productId), 2, 'opening 3 plus one sale')
    await ledgerConsistent()
  })

  test('a sale that overshoots stock: the connection dies while the critical conflict notification is queued: no half state, then ONE conflict, ONE notification, ONE job', async () => {
    const a = await w.connected()
    const { productId } = await liveProduct(1, a)
    const { lineId, run } = await sale(a, productId, 2) // two wanted, one in stock: a conflict (R19)
    await killTrigger('notifications', 'note', 'insert')
    await arm('note')
    await assert.rejects(run())
    assert.equal(await w.onHand(productId), 1, 'the unit was not taken')
    assert.equal(await w.count('inventory_movements', `reason = 'sale'`), 0)
    assert.equal(await w.count('order_conflicts'), 0)
    assert.equal(await w.count('notifications'), 0)
    assert.equal((await w.queued('notifications.send')).length, 0, 'no orphan job without its row')
    await disarm('note')
    const first = await run()
    assert.equal(first.status, 'conflict')
    const again = await run() // a duplicate delivery of the same line
    assert.notEqual(again.status, 'failed')
    assert.equal(await w.count('order_conflicts', `order_line_id = '${lineId}'`), 1)
    assert.equal(await w.count('notifications', `kind = 'order_conflict'`), 1, 'the owner is told exactly once')
    assert.equal((await w.queued('notifications.send')).length, 1)
    assert.equal(await w.onHand(productId), 0)
    assert.equal(await w.ledgerSum(productId), 0, 'opening 1 plus the one unit that was available')
    await ledgerConsistent()
  })

  test('quantity sync: the connection dies after the provider APPLIED the write and before the result was saved: the replay settles from the remote and the quantity ends right, with no different second write', async () => {
    const a = await w.connected()
    const { productId, remoteId } = await liveProduct(5, a)
    const { run } = await sale(a, productId)
    assert.equal((await run()).status, 'committed')
    const intentId = (await h.owner.query(`select id from operation_intents where operation_type = 'listing.sync_quantity'`)).rows[0].id as string
    const handle = () => listingSyncQuantity({ workspaceId: w.workspaceId, intentId }, makeContext(w.db(), w.services()))
    const remoteQuantity = () => w.mock.remote.listings().find((l) => l.ref.listingId === remoteId)?.quantity
    await killTrigger('operation_intents', 'settle', 'update', `NEW.status = 'succeeded'`)
    await arm('settle')
    await assert.rejects(handle())
    await disarm('settle')
    assert.equal(remoteQuantity(), 4, 'the provider applied it')
    assert.equal(w.mock.scenarios.callCount('listing.set_quantity'), 1)
    // after the lease of the dead attempt, the redelivery settles it
    await h.owner.query('alter table operation_intents disable trigger operation_intents_set_updated_at')
    await h.owner.query(`update operation_intents set updated_at = now() - interval '1 hour' where id = $1`, [intentId])
    await h.owner.query('alter table operation_intents enable trigger operation_intents_set_updated_at')
    await handle()
    assert.equal((await h.owner.query('select status from operation_intents where id = $1', [intentId])).rows[0].status, 'succeeded')
    assert.equal(remoteQuantity(), 4)
    assert.ok(w.mock.scenarios.callCount('listing.set_quantity') <= 2, 'at most the same write repeated (same key and value), never a different quantity')
    await handle() // another redelivery: nothing more
    assert.equal(remoteQuantity(), 4)
    assert.equal(await w.onHand(productId), 4)
    await ledgerConsistent()
  })
})

describe('provider timeout and duplicate delivery', { skip: skipDb }, () => {
  test('a quantity write that times out AFTER applying: no second write, the intent settles from a read of the remote', async () => {
    const a = await w.connected()
    const { productId, remoteId } = await liveProduct(5, a)
    await (await sale(a, productId)).run()
    const intentId = (await h.owner.query(`select id from operation_intents where operation_type = 'listing.sync_quantity'`)).rows[0].id as string
    w.mock.scenarios.next('listing.set_quantity', { kind: 'timeout_after_write' })
    const handle = () => listingSyncQuantity({ workspaceId: w.workspaceId, intentId }, makeContext(w.db(), w.services(), { attempt: 1, maxAttempts: 5 }))
    await handle().catch(() => undefined) // a retryable outcome may reject: the next call settles it (asserted below)
    for (let i = 0; i < 3; i++) await handle().catch((e) => assert.match(String((e as Error).message), /./))
    assert.equal(w.mock.remote.listings().find((l) => l.ref.listingId === remoteId)?.quantity, 4)
    assert.equal(w.mock.scenarios.callCount('listing.set_quantity'), 1, 'the applied write was found by reading, never written again')
    assert.equal((await h.owner.query('select status from operation_intents where id = $1', [intentId])).rows[0].status, 'succeeded')
  })

  test('the same order delivered by six concurrent ingestors: one order, one sale movement, stock decremented once, one event', async () => {
    const a = await w.connected()
    const { productId, remoteId } = await liveProduct(4, a)
    const at = new Date(w.mock.clock.now()).toISOString()
    const order: IngestOrder = {
      externalOrderId: 'DUP-1', payment: 'paid', cancellation: 'none', fulfilment: 'unfulfilled', placedAt: at, paidAt: at, updatedAt: at, total: { minor: '2000', currency: 'EUR' }, buyer: { ref: 'b' },
      lines: [{ externalLineId: 'L-1', externalListingId: remoteId, sku: null, title: 'x', quantity: 1, unitPrice: { minor: '2000', currency: 'EUR' } }],
    }
    const results = await Promise.all(Array.from({ length: 6 }, () => ingestOrder(w.db(), { workspaceId: w.workspaceId, accountId: a, order, verified: true })))
    assert.equal(results.filter((r) => r.outcome === 'ingested').length, 1, 'exactly one delivery wins')
    assert.ok(results.every((r) => r.outcome === 'ingested' || r.outcome === 'duplicate'))
    assert.equal(await w.count('customer_orders'), 1)
    assert.equal(await w.count('incoming_events'), 1)
    assert.equal(await w.count('inventory_movements', `reason = 'sale'`), 1)
    assert.equal(await w.onHand(productId), 3)
    assert.equal(await w.ledgerSum(productId), 3, 'opening 4 plus one sale')
    await ledgerConsistent()
  })

  test('the provider is unavailable for the whole poll: the cursor does not move, nothing is stored, and the next poll after recovery ingests the order once', async () => {
    const a = await w.connected()
    const { productId, remoteId } = await liveProduct(2, a)
    w.seed({ listing: remoteId })
    w.mock.scenarios.next('orders.list', { kind: 'unavailable', retryAfterSeconds: 30 })
    const poll = () => pollAccountOrders({ db: w.db(), resolver: w.resolver, now: () => w.mock.clock.now(), random: () => 0 }, { workspaceId: w.workspaceId, accountId: a })
    const first = await poll()
    assert.notEqual(first.kind, 'completed')
    assert.equal(await w.count('customer_orders'), 0)
    w.clock.advance(5 * 60 * SEC)
    assert.equal((await poll()).kind, 'completed')
    assert.equal(await w.count('customer_orders'), 1)
    assert.equal(await w.onHand(productId), 1)
    await ledgerConsistent()
  })
})
