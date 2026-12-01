// Quantity sync (task S03), database side, on real PostgreSQL: the request (decide, supersede, record the need), the claim and settlement with
// their fence, the sweep's candidate query and the stuck-intent finder. No adapter and no network: the worker tests drive the mock providers.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  claimQuantityIntent, findQuantityDrift, findStuckUncertainIntents, requestListingCommands, requestQuantitySyncInTransaction, requestQuantitySyncs, settleQuantityIntent,
  type QuantityRequestResult,
} from '../src/index.ts'
import { auditLogs, jobRecords, listings, operationIntents, products } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { allowSeveralWorkspaces, newAccount, newListing, newProduct, newWorkspace, openDb, restoreSingleWorkspace, withStockWrite } from './helpers.ts'

const { db, pool } = openDb(undefined, 10)
let ws: Awaited<ReturnType<typeof newWorkspace>>
const actor = { type: 'system' } as const

beforeAll(async () => {
  await restoreSingleWorkspace(pool)
})
afterAll(async () => {
  await truncateAllPublicTables(pool)
  await restoreSingleWorkspace(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await restoreSingleWorkspace(pool)
  await truncateGraphileTables(pool)
  ws = await newWorkspace(db)
})

const ledgerCaps = { operations: ['listing.create', 'listing.end', 'listing.set_quantity'], listing: { inventoryUpdate: true }, limits: { quantityMin: 1, quantityMax: 50 } }
const noInventoryCaps = { operations: ['listing.create', 'listing.end'], listing: { inventoryUpdate: false }, limits: { quantityMin: 0, quantityMax: 999 } }
const fullCaps = { operations: ['listing.create', 'listing.end', 'listing.set_quantity'], listing: { inventoryUpdate: true }, limits: { quantityMin: 0, quantityMax: 999 } }
const live = { observedState: 'active', desiredState: 'active', externalListingId: 'EXT-1', externalOfferId: 'OFF-1', remoteRevision: 'r1', observedQuantity: 5 } as const

async function world(opts: { onHand?: number; reserved?: number; caps?: Record<string, unknown>; listing?: Partial<typeof listings.$inferInsert>; workspaceId?: string } = {}) {
  const workspaceId = opts.workspaceId ?? ws.id
  const product = await newProduct(db, workspaceId, { onHand: opts.onHand ?? 3, title: 'Secret brass lamp', status: 'LISTED' })
  if (opts.reserved) await withStockWrite(db, (tx) => tx.update(products).set({ reserved: opts.reserved! }).where(eq(products.id, product.id)))
  const account = await newAccount(db, workspaceId, { enabled: true, capabilities: opts.caps ?? fullCaps })
  const listing = await newListing(db, workspaceId, product.id, account.id, { ...live, externalListingId: `EXT-${randomUUID().slice(0, 8)}`, externalOfferId: `OFF-${randomUUID().slice(0, 8)}`, ...opts.listing })
  return { product, account, listing }
}
const request = (listingId: string, extra: { generation?: number; reopenStanding?: boolean; batchId?: string; workspaceId?: string } = {}): Promise<QuantityRequestResult> =>
  db.transaction((tx) => requestQuantitySyncInTransaction(tx, { workspaceId: extra.workspaceId ?? ws.id, listingId, actor, ...extra }))
const intentsOf = (listingId: string) => db.select().from(operationIntents).where(eq(operationIntents.listingId, listingId))
const jobs = async (task = 'listing.sync_quantity') => (await pool.query(`select key, priority, queue_name from graphile_worker.jobs where task_identifier = $1 order by id`, [task])).rows
/** `operation_intents.updated_at` is set by a trigger: backdate it with the trigger off. */
async function backdate(intentId: string, ms: number): Promise<void> {
  await pool.query('alter table operation_intents disable trigger operation_intents_set_updated_at')
  await pool.query(`update operation_intents set updated_at = now() - make_interval(secs => $2) where id = $1`, [intentId, ms / 1000])
  await pool.query('alter table operation_intents enable trigger operation_intents_set_updated_at')
}
const listingOf = async (id: string) => (await db.select().from(listings).where(eq(listings.id, id)))[0]!

describe('requestQuantitySyncInTransaction', () => {
  it('queues ONE intent and one job on the account queue, records the need and audits with ids and counts only', async () => {
    const { listing, account } = await world({ onHand: 3 })
    const r = await request(listing.id)
    expect(r).toMatchObject({ decision: 'queued', code: null, quantity: 3 })
    const [intent] = await intentsOf(listing.id)
    expect(intent).toMatchObject({ operationType: 'listing.sync_quantity', status: 'pending', priority: -10, targetType: 'listing', targetId: listing.id, revisionId: null, operationKey: r.operationKey })
    expect(intent!.result).toMatchObject({ request: { command: 'sync_quantity', quantity: 3, expectedRevision: 'r1', generation: 0, observedBefore: 5 } })
    const [job] = await jobs()
    expect(job).toMatchObject({ key: `listing.sync_quantity:${r.operationKey}`, priority: -10, queue_name: `acct:${account.id}` })
    expect(await listingOf(listing.id)).toMatchObject({ desiredQuantity: 3, desiredState: 'active', operationState: 'idle', observedQuantity: 5 })
    const audit = (await db.select().from(auditLogs)).filter((a) => a.action === 'listing.sync_quantity_requested')
    expect(audit).toHaveLength(1)
    expect(JSON.stringify([audit, intent, job])).not.toContain('Secret brass lamp')
    const ledger = await db.select().from(jobRecords)
    expect(ledger.filter((l) => l.jobType === 'listing.sync_quantity' && l.operationIntentId === intent!.id)).toHaveLength(1)
  })

  it('an increase is normal priority; a reduction is critical', async () => {
    const { listing } = await world({ onHand: 8, listing: { observedQuantity: 2 } })
    await request(listing.id)
    expect((await jobs())[0]!.priority).toBe(0)
    expect((await intentsOf(listing.id))[0]!.priority).toBe(0)
  })

  it('a repeated request is the same intent and the same job (double click, redelivery, sweep overlap)', async () => {
    const { listing } = await world()
    const first = await request(listing.id)
    const second = await request(listing.id)
    expect(second).toMatchObject({ decision: 'already_requested', intentId: first.intentId, operationKey: first.operationKey })
    expect(await intentsOf(listing.id)).toHaveLength(1)
    expect(await jobs()).toHaveLength(1)
  })

  it('a listing that already offers the target is refused already_in_sync and nothing is written', async () => {
    const { listing } = await world({ onHand: 3, listing: { observedQuantity: 3 } })
    expect(await request(listing.id)).toMatchObject({ decision: 'refused', code: 'already_in_sync' })
    expect(await intentsOf(listing.id)).toHaveLength(0)
    expect(await jobs()).toHaveLength(0)
    expect((await listingOf(listing.id)).desiredQuantity).toBeNull()
  })

  it('reserved units are not available (A19): all reserved asks for quantity 0, and available again raises it', async () => {
    const { listing, product } = await world({ onHand: 2, reserved: 2, listing: { observedQuantity: 2 } })
    expect(await request(listing.id)).toMatchObject({ decision: 'queued', quantity: 0 })
    expect((await listingOf(listing.id)).desiredQuantity).toBe(0)
    // the sync settles; the reservations are cancelled; available is 2 again
    const [intent] = await intentsOf(listing.id)
    await db.update(operationIntents).set({ status: 'succeeded' }).where(eq(operationIntents.id, intent!.id))
    await db.update(listings).set({ observedQuantity: 0, remoteRevision: 'r2' }).where(eq(listings.id, listing.id))
    await withStockWrite(db, (tx) => tx.update(products).set({ reserved: 0 }).where(eq(products.id, product.id)))
    expect(await request(listing.id)).toMatchObject({ decision: 'queued', quantity: 2 })
    expect((await listingOf(listing.id)).desiredQuantity).toBe(2)
  })

  it('never blind: not active, unknown, drifted or ending listings are refused with a fixed code and no intent', async () => {
    const cases: [Partial<typeof listings.$inferInsert>, string][] = [
      [{ observedState: 'inactive' }, 'not_active'], [{ observedState: 'sold' }, 'not_active'], [{ desiredState: 'inactive' }, 'not_active'], [{ externalListingId: null, observedState: 'unknown' }, 'not_active'],
      [{ observedState: 'unknown' }, 'remote_state_unknown'], [{ drift: true }, 'drift_unresolved'], [{ operationState: 'delisting', desiredState: 'inactive' }, 'not_active'],
    ]
    for (const [listing, code] of cases) {
      const w = await world({ listing })
      expect(await request(w.listing.id)).toMatchObject({ decision: 'refused', code })
      expect(await intentsOf(w.listing.id)).toHaveLength(0)
    }
    expect(await jobs()).toHaveLength(0)
  })

  it('an account that needs to reconnect is refused', async () => {
    const { listing, account } = await world()
    await pool.query(`update marketplace_accounts set health = 'reauth_required' where id = $1`, [account.id])
    expect(await request(listing.id)).toMatchObject({ decision: 'refused', code: 'account_reauth_required' })
  })

  it('a provider whose stored manifest lacks inventory update is refused operation_unsupported, and the need stays visible (desired differs from observed)', async () => {
    const { listing } = await world({ caps: noInventoryCaps, onHand: 2 })
    expect(await request(listing.id)).toMatchObject({ decision: 'refused', code: 'operation_unsupported' })
    expect(await listingOf(listing.id)).toMatchObject({ desiredQuantity: 2, observedQuantity: 5 })
    expect(await intentsOf(listing.id)).toHaveLength(0)
  })

  it('an unknown stored manifest is left to the worker, which knows the adapter', async () => {
    const { listing } = await world({ caps: {} })
    expect(await request(listing.id)).toMatchObject({ decision: 'queued', quantity: 3 })
  })

  it('offers at most the provider maximum, and nothing more once it is there', async () => {
    const { listing } = await world({ caps: ledgerCaps, onHand: 80, listing: { observedQuantity: 10 } })
    expect(await request(listing.id)).toMatchObject({ decision: 'queued', quantity: 50 })
    const { listing: capped } = await world({ caps: ledgerCaps, onHand: 80, listing: { observedQuantity: 50 } })
    expect(await request(capped.id)).toMatchObject({ decision: 'refused', code: 'already_in_sync' })
  })

  it('zero on a provider that cannot hold it: ENDS the listing when nothing is on hand (a critical delist), refuses and keeps the need when units are only reserved', async () => {
    const sold = await world({ caps: ledgerCaps, onHand: 0 })
    const ended = await request(sold.listing.id)
    expect(ended).toMatchObject({ decision: 'ended', quantity: 0 })
    const [delist] = await intentsOf(sold.listing.id)
    expect(delist).toMatchObject({ operationType: 'listing.delist', priority: -10, status: 'pending' })
    expect((delist!.result as { request: { reason: string } }).request.reason).toBe('out_of_stock')
    expect(await listingOf(sold.listing.id)).toMatchObject({ desiredState: 'inactive', operationState: 'delisting', desiredQuantity: 0 })
    expect(await jobs('listing.delist')).toHaveLength(1)
    expect(await jobs()).toHaveLength(0)

    const reserved = await world({ caps: ledgerCaps, onHand: 2, reserved: 2 })
    expect(await request(reserved.listing.id)).toMatchObject({ decision: 'refused', code: 'quantity_below_minimum' })
    expect(await intentsOf(reserved.listing.id)).toHaveLength(0)
    expect(await listingOf(reserved.listing.id)).toMatchObject({ desiredQuantity: 0, desiredState: 'active', observedQuantity: 5 })
  })

  it('a new target supersedes a PENDING sync (the old intent is cancelled with a fixed code, its job finds a closed intent)', async () => {
    const { listing, product } = await world({ onHand: 3 })
    const first = await request(listing.id)
    await withStockWrite(db, (tx) => tx.update(products).set({ onHand: 2 }).where(eq(products.id, product.id)))
    const second = await request(listing.id)
    expect(second).toMatchObject({ decision: 'queued', quantity: 2 })
    expect(second.operationKey).not.toBe(first.operationKey)
    const rows = await intentsOf(listing.id)
    expect(rows.find((i) => i.id === first.intentId)).toMatchObject({ status: 'cancelled', lastError: 'superseded' })
    expect(rows.find((i) => i.id === second.intentId)).toMatchObject({ status: 'pending' })
  })

  it('a sync in progress or uncertain blocks a new one and every publish or update; a PENDING one does not block a delist and is cancelled by it', async () => {
    const { listing, product } = await world({ onHand: 3 })
    const first = await request(listing.id)
    await db.update(operationIntents).set({ status: 'in_progress' }).where(eq(operationIntents.id, first.intentId!))
    await withStockWrite(db, (tx) => tx.update(products).set({ onHand: 2 }).where(eq(products.id, product.id)))
    expect(await request(listing.id)).toMatchObject({ decision: 'refused', code: 'operation_in_progress' })
    expect((await listingOf(listing.id)).desiredQuantity).toBe(2) // the need is recorded even though nothing is queued

    // a delist goes past the in-progress sync (the account queue serialises the two jobs)
    const delist = await requestListingCommands(db, { workspaceId: ws.id, command: 'delist', targets: [{ listingId: listing.id }], actor })
    expect(delist.results[0]!.decision).toBe('queued')
    expect((await intentsOf(listing.id)).find((i) => i.id === first.intentId)!.status).toBe('in_progress')

    // and a PENDING sync is cancelled by a delist
    const other = await world({ onHand: 3 })
    const pending = await request(other.listing.id)
    const delisted = await requestListingCommands(db, { workspaceId: ws.id, command: 'delist', targets: [{ listingId: other.listing.id }], actor })
    expect(delisted.results[0]!.decision).toBe('queued')
    expect((await intentsOf(other.listing.id)).find((i) => i.id === pending.intentId)).toMatchObject({ status: 'cancelled', lastError: 'superseded' })
  })

  it('an open publish, update or delist blocks the sync with operation_in_progress and the need stays recorded', async () => {
    const { listing } = await world({ onHand: 3 })
    await requestListingCommands(db, { workspaceId: ws.id, command: 'delist', targets: [{ listingId: listing.id }], actor })
    // the delist made the listing not-active; a listing that is merely mid-publish is the other case
    const mid = await world({ onHand: 3 })
    await db.insert(operationIntents).values({ workspaceId: ws.id, operationKey: `op:v1:listing.publish:listing:${mid.listing.id}:x.c0`, operationType: 'listing.publish', listingId: mid.listing.id, targetType: 'listing', targetId: mid.listing.id, status: 'pending' })
    expect(await request(mid.listing.id)).toMatchObject({ decision: 'refused', code: 'operation_in_progress' })
    expect((await listingOf(mid.listing.id)).desiredQuantity).toBe(3)
    expect(await jobs()).toHaveLength(0)
  })

  it('a standing refusal of the same key is not reopened by the sweep, but a transient failure is, and a deliberate request reopens anything', async () => {
    const { listing } = await world()
    const first = await request(listing.id)
    await db.update(operationIntents).set({ status: 'failed', lastError: 'validation_rejected' }).where(eq(operationIntents.id, first.intentId!))
    expect(await request(listing.id)).toMatchObject({ decision: 'refused', code: 'validation_rejected', intentId: first.intentId })
    expect(await request(listing.id, { reopenStanding: true })).toMatchObject({ decision: 'queued', intentId: first.intentId })
    await db.update(operationIntents).set({ status: 'failed', lastError: 'rate_limited' }).where(eq(operationIntents.id, first.intentId!))
    const reopened = await request(listing.id)
    expect(reopened).toMatchObject({ decision: 'queued', intentId: first.intentId })
    expect(await intentsOf(listing.id)).toHaveLength(1)
    expect((await intentsOf(listing.id))[0]).toMatchObject({ status: 'pending', attempts: 0, lastError: null })
  })

  it('a moved remote revision builds a new key (the old key is never reused with other input)', async () => {
    const { listing } = await world()
    const first = await request(listing.id)
    await db.update(operationIntents).set({ status: 'failed', lastError: 'stale_revision' }).where(eq(operationIntents.id, first.intentId!))
    await db.update(listings).set({ remoteRevision: 'r9' }).where(eq(listings.id, listing.id))
    const second = await request(listing.id)
    expect(second.decision).toBe('queued')
    expect(second.operationKey).not.toBe(first.operationKey)
    expect(await intentsOf(listing.id)).toHaveLength(2)
  })

  it('a later cycle (an intent succeeded) builds a new key for the same target and revision', async () => {
    const { listing } = await world({ onHand: 3 })
    const first = await request(listing.id)
    await db.update(operationIntents).set({ status: 'succeeded' }).where(eq(operationIntents.id, first.intentId!))
    await db.update(listings).set({ observedQuantity: 9 }).where(eq(listings.id, listing.id))
    const second = await request(listing.id)
    expect(second.decision).toBe('queued')
    expect(second.operationKey).not.toBe(first.operationKey)
  })

  it('stops chasing a remote that keeps moving: too many stale generations', async () => {
    const { listing } = await world()
    expect(await request(listing.id, { generation: 4 })).toMatchObject({ decision: 'refused', code: 'too_many_stale' })
    expect(await request(listing.id, { generation: 3 })).toMatchObject({ decision: 'queued' })
  })

  it('is workspace scoped: a listing of another workspace, a malformed id and an unknown id are refused listing_not_found', async () => {
    const { listing } = await world()
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    expect(await request(listing.id, { workspaceId: other.id })).toMatchObject({ decision: 'refused', code: 'listing_not_found' })
    expect(await request('not-a-uuid')).toMatchObject({ decision: 'refused', code: 'listing_not_found' })
    expect(await request(randomUUID())).toMatchObject({ decision: 'refused', code: 'listing_not_found' })
    expect(await intentsOf(listing.id)).toHaveLength(0)
  })

  it('rolls back with the caller: a failure after the request leaves no intent, no job and no recorded need', async () => {
    const { listing } = await world()
    await expect(db.transaction(async (tx) => {
      await requestQuantitySyncInTransaction(tx, { workspaceId: ws.id, listingId: listing.id, actor })
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(await intentsOf(listing.id)).toHaveLength(0)
    expect(await jobs()).toHaveLength(0)
    expect((await listingOf(listing.id)).desiredQuantity).toBeNull()
  })

  it('requestQuantitySyncs: one transaction per listing, one failing listing never touches another', async () => {
    const a = await world()
    const b = await world({ listing: { observedState: 'inactive' } })
    const results = await requestQuantitySyncs(db, { workspaceId: ws.id, listingIds: [b.listing.id, a.listing.id], actor })
    expect(results.map((r) => r.decision)).toEqual(['refused', 'queued'])
  })
})

describe('claim and settle', () => {
  async function claimed() {
    const w = await world({ onHand: 2 })
    const r = await request(w.listing.id)
    const claim = await claimQuantityIntent(db, ws.id, r.intentId!)
    if (claim.kind !== 'claimed') throw new Error('expected a claim')
    return { ...w, r, intent: claim.intent }
  }

  it('claims once (a live lease refuses a second claim), carries the request and the critical flag', async () => {
    const { r, intent } = await claimed()
    expect(intent).toMatchObject({ id: r.intentId, quantity: 2, expectedRevision: 'r1', generation: 0, attempts: 1, priorStatus: 'pending', writeMayHaveStarted: false, critical: true })
    expect(await claimQuantityIntent(db, ws.id, r.intentId!)).toEqual({ kind: 'leased' })
  })

  it('a closed, unknown, foreign or malformed intent is not claimable', async () => {
    const { r, intent } = await claimed()
    await db.update(operationIntents).set({ status: 'succeeded' }).where(eq(operationIntents.id, intent.id))
    expect(await claimQuantityIntent(db, ws.id, r.intentId!)).toEqual({ kind: 'closed', status: 'succeeded' })
    expect(await claimQuantityIntent(db, ws.id, randomUUID())).toEqual({ kind: 'not_found' })
    expect(await claimQuantityIntent(db, ws.id, 'nope')).toEqual({ kind: 'not_found' })
    // a listing command is not a quantity intent
    const w = await world()
    const publish = await db.insert(operationIntents).values({ workspaceId: ws.id, operationKey: `k-${randomUUID()}`, operationType: 'listing.delist', listingId: w.listing.id, targetType: 'listing', targetId: w.listing.id, status: 'pending' }).returning()
    expect(await claimQuantityIntent(db, ws.id, publish[0]!.id)).toEqual({ kind: 'not_found' })
  })

  it('an expired lease can be taken over, and a late settlement of the old claim writes nothing (the fence)', async () => {
    const { r, intent } = await claimed()
    await backdate(intent.id, 10 * 60_000)
    const second = await claimQuantityIntent(db, ws.id, r.intentId!)
    expect(second.kind).toBe('claimed')
    const late = await settleQuantityIntent(db, { intent, settlement: { intentStatus: 'succeeded', code: null, next: 'none', drift: null, remoteGone: false }, remote: { state: 'active', remoteRevision: 'r2', listingId: 'EXT', offerId: null, quantity: 2, url: null, publishedAt: null } })
    expect(late).toEqual({ settled: false })
    expect((await intentsOf(intent.listingId))[0]!.status).toBe('in_progress')
  })

  it('success records the observed quantity and revision, leaves desired and operation state alone, and audits ids only', async () => {
    const { intent, listing } = await claimed()
    const done = await settleQuantityIntent(db, { intent, settlement: { intentStatus: 'succeeded', code: null, next: 'none', drift: null, remoteGone: false }, remote: { state: 'active', remoteRevision: 'r2', listingId: 'EXT', offerId: null, quantity: 2, url: 'https://mock.example.test/l/1', publishedAt: null } })
    expect(done).toEqual({ settled: true })
    expect(await listingOf(listing.id)).toMatchObject({ observedQuantity: 2, remoteRevision: 'r2', desiredState: 'active', operationState: 'idle', desiredQuantity: 2, drift: false, externalUrl: 'https://mock.example.test/l/1' })
    expect((await intentsOf(listing.id))[0]).toMatchObject({ status: 'succeeded', lastError: null })
    expect((await intentsOf(listing.id))[0]!.completedAt).not.toBeNull()
    const audit = (await db.select().from(auditLogs)).filter((a) => a.action === 'listing.sync_quantity_succeeded')
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit)).not.toContain('Secret')
  })

  it('a provider that does not report a quantity leaves the target as the observed one (no endless re-sync)', async () => {
    const { intent, listing } = await claimed()
    await settleQuantityIntent(db, { intent, settlement: { intentStatus: 'succeeded', code: null, next: 'none', drift: null, remoteGone: false }, remote: { state: 'active', remoteRevision: 'r2', listingId: 'EXT', offerId: null, quantity: null, url: null, publishedAt: null } })
    expect((await listingOf(listing.id)).observedQuantity).toBe(2)
  })

  it('a settlement that arrives after a delist ended the listing does not rewrite its observed state', async () => {
    const { intent, listing } = await claimed()
    await db.update(listings).set({ observedState: 'inactive', desiredState: 'inactive', observedQuantity: 5, remoteRevision: 'r5' }).where(eq(listings.id, listing.id))
    await settleQuantityIntent(db, { intent, settlement: { intentStatus: 'succeeded', code: null, next: 'none', drift: null, remoteGone: false }, remote: { state: 'active', remoteRevision: 'r2', listingId: 'EXT', offerId: null, quantity: 2, url: null, publishedAt: null } })
    expect(await listingOf(listing.id)).toMatchObject({ observedState: 'inactive', observedQuantity: 5, remoteRevision: 'r5' })
  })

  it('uncertain keeps writeStarted and the observed state; the listing is NOT marked unknown by a quantity write', async () => {
    const { intent, listing, r } = await claimed()
    await settleQuantityIntent(db, { intent, settlement: { intentStatus: 'uncertain', code: 'timeout_after_write', next: 'reconcile', drift: null, remoteGone: false } })
    expect(await listingOf(listing.id)).toMatchObject({ observedState: 'active', observedQuantity: 5 })
    const claim = await claimQuantityIntent(db, ws.id, r.intentId!)
    expect(claim.kind === 'claimed' && claim.intent).toMatchObject({ priorStatus: 'uncertain', writeMayHaveStarted: true })
  })

  it('a vanished remote listing flags drift and marks the observed state unknown', async () => {
    const { intent, listing } = await claimed()
    await settleQuantityIntent(db, { intent, settlement: { intentStatus: 'failed', code: 'not_found', next: 'none', drift: true, remoteGone: true } })
    expect(await listingOf(listing.id)).toMatchObject({ observedState: 'unknown', drift: true })
  })

  it('pending (the intent goes back to the queue) clears writeStarted', async () => {
    const { intent, r } = await claimed()
    await settleQuantityIntent(db, { intent, settlement: { intentStatus: 'pending', code: 'rate_limited', next: 'retry_later', drift: null, remoteGone: false } })
    const row = (await db.select().from(operationIntents).where(eq(operationIntents.id, r.intentId!)))[0]!
    expect(row).toMatchObject({ status: 'pending', lastError: 'rate_limited', completedAt: null })
    expect((row.result as { writeStarted?: boolean }).writeStarted).toBe(false)
  })
})

describe('findQuantityDrift (the sweep)', () => {
  it('finds active, idle listings whose observed quantity differs, most urgent (least stock) first, and skips everything else', async () => {
    const low = await world({ onHand: 1 })
    const high = await world({ onHand: 9 })
    await world({ onHand: 5 }) // in sync
    await db.update(listings).set({ observedQuantity: 5 }).where(eq(listings.productId, (await db.select().from(listings).where(eq(listings.accountId, (await db.select().from(listings)).at(-1)!.accountId)))[0]!.productId))
    await world({ onHand: 2, listing: { observedState: 'inactive' } })
    await world({ onHand: 2, listing: { desiredState: 'inactive' } })
    await world({ onHand: 2, listing: { drift: true } })
    await world({ onHand: 2, listing: { operationState: 'publishing' } })
    await world({ onHand: 2, listing: { externalListingId: null } })
    expect(await findQuantityDrift(db, ws.id)).toEqual([low.listing.id, high.listing.id])
  })

  it('never blind: a listing with ANY open operation (pending, in progress or uncertain) is skipped; a closed one is not', async () => {
    const w = await world({ onHand: 2 })
    const intent = (await db.insert(operationIntents).values({ workspaceId: ws.id, operationKey: `k-${randomUUID()}`, operationType: 'listing.sync_quantity', listingId: w.listing.id, targetType: 'listing', targetId: w.listing.id, status: 'pending' }).returning())[0]!
    for (const status of ['pending', 'in_progress', 'uncertain']) {
      await db.update(operationIntents).set({ status }).where(eq(operationIntents.id, intent.id))
      expect(await findQuantityDrift(db, ws.id)).toEqual([])
    }
    for (const status of ['failed', 'succeeded', 'cancelled']) {
      await db.update(operationIntents).set({ status }).where(eq(operationIntents.id, intent.id))
      expect(await findQuantityDrift(db, ws.id)).toEqual([w.listing.id])
    }
  })

  it('skips an account that must reconnect and a provider whose stored manifest lacks set_quantity; an unknown manifest stays in', async () => {
    const reauth = await world({ onHand: 2 })
    await pool.query(`update marketplace_accounts set health = 'reauth_required' where id = $1`, [reauth.account.id])
    await world({ onHand: 2, caps: noInventoryCaps })
    const unknown = await world({ onHand: 2, caps: {} })
    expect(await findQuantityDrift(db, ws.id)).toEqual([unknown.listing.id])
  })

  it('compares against the stored provider maximum (a capped listing is in sync) and a null observed quantity is a difference', async () => {
    await world({ onHand: 80, caps: ledgerCaps, listing: { observedQuantity: 50 } })
    const unknown = await world({ onHand: 3, listing: { observedQuantity: null } })
    expect(await findQuantityDrift(db, ws.id)).toEqual([unknown.listing.id])
  })

  it('reserved stock counts: available zero against an observed 2 is a difference', async () => {
    const w = await world({ onHand: 2, reserved: 2, listing: { observedQuantity: 2 } })
    expect(await findQuantityDrift(db, ws.id)).toEqual([w.listing.id])
  })

  it('honours the limit and is workspace scoped', async () => {
    for (let i = 0; i < 3; i++) await world({ onHand: i + 1 })
    expect(await findQuantityDrift(db, ws.id, 2)).toHaveLength(2)
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    expect(await findQuantityDrift(db, other.id)).toEqual([])
  })
})

describe('findStuckUncertainIntents', () => {
  const uncertain = async (over: { age?: number; type?: string } = {}) => {
    const w = await world()
    const [intent] = await db.insert(operationIntents).values({
      workspaceId: ws.id, operationKey: `k-${randomUUID()}`, operationType: over.type ?? 'listing.delist', listingId: w.listing.id, targetType: 'listing', targetId: w.listing.id, status: 'uncertain',
    }).returning()
    await backdate(intent!.id, over.age ?? 10 * 60_000)
    return { ...w, intent: intent! }
  }

  it('lists uncertain intents nobody follows up any more, oldest first, both kinds', async () => {
    const newer = await uncertain({ age: 5 * 60_000, type: 'listing.sync_quantity' })
    const older = await uncertain({ age: 30 * 60_000 })
    expect(await findStuckUncertainIntents(db, ws.id)).toEqual([
      { id: older.intent.id, operationType: 'listing.delist', listingId: older.listing.id },
      { id: newer.intent.id, operationType: 'listing.sync_quantity', listingId: newer.listing.id },
    ])
  })

  it('leaves out intents that are recent, that a queued job still follows, or that are not uncertain', async () => {
    await uncertain({ age: 10_000 })
    const followed = await uncertain()
    await db.insert(jobRecords).values({ workspaceId: ws.id, jobType: 'listing.delist', operationIntentId: followed.intent.id, status: 'queued' })
    const done = await uncertain()
    await db.insert(jobRecords).values({ workspaceId: ws.id, jobType: 'listing.delist', operationIntentId: done.intent.id, status: 'failed' })
    const closed = await uncertain()
    await db.update(operationIntents).set({ status: 'failed' }).where(and(eq(operationIntents.id, closed.intent.id)))
    expect((await findStuckUncertainIntents(db, ws.id)).map((i) => i.id)).toEqual([done.intent.id])
  })

  it('is workspace scoped and honours the limit', async () => {
    await uncertain()
    await uncertain()
    expect(await findStuckUncertainIntents(db, ws.id, 1)).toHaveLength(1)
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    expect(await findStuckUncertainIntents(db, other.id)).toEqual([])
  })
})
