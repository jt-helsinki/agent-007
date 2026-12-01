// Listing commands (task M05), database side, on real PostgreSQL: preview, per-target request (one transaction each), idempotency, the claim and
// its fence, and the settlement. No adapter is involved (the worker tests drive the mock provider through these functions).
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { buildListingPayload, payloadHash, payloadToJson } from '@marketplace/domain'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  ListingCommandError, claimListingIntent, listBatchResults, markWriteStarted, previewListingCommand, readMaterialContent, recordRemoteObservation, requestListingCommands,
  settleListingIntent, type Db,
} from '../src/index.ts'
import { auditLogs, jobRecords, listingExternalRefs, listingRevisions, listings, operationIntents, products } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { allowSeveralWorkspaces, newAccount, newListing, newProduct, newUser, newWorkspace, openDb, restoreSingleWorkspace, withStockWrite } from './helpers.ts'
import { eq } from 'drizzle-orm'

const { db, pool } = openDb()
const actor = { type: 'system' } as const
let ws: Awaited<ReturnType<typeof newWorkspace>>
let userId: string

beforeAll(async () => {
  await restoreSingleWorkspace(pool)
})
afterAll(async () => {
  await restoreSingleWorkspace(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  ws = await newWorkspace(db)
  userId = (await newUser(db)).id
})

/** A product with a price, an account, a listing and an approved revision whose payload matches today's content. */
async function seed(over: { stock?: number; listing?: Partial<typeof listings.$inferInsert>; approve?: boolean; productOver?: Partial<typeof products.$inferInsert> } = {}) {
  const product = await newProduct(db, ws.id, { title: 'Secret lamp title', defaultPriceMinor: 1999n, category: 'cat-lamps', condition: 'used', onHand: over.stock ?? 2, ...over.productOver })
  const account = await newAccount(db, ws.id, { enabled: true })
  const listing = await newListing(db, ws.id, product.id, account.id, over.listing)
  const revisionId = over.approve === false ? null : await approve(listing.id, product.id)
  return { product, account, listing, revisionId }
}
async function approve(listingId: string, productId: string, n = 1): Promise<string> {
  const [product] = await db.select().from(products).where(eq(products.id, productId))
  const [listing] = await db.select().from(listings).where(eq(listings.id, listingId))
  const payload = buildListingPayload(await readMaterialContent(db, product!), listing!.overrides as Record<string, never>)
  const [row] = await db.insert(listingRevisions).values({
    workspaceId: ws.id, listingId, revisionNumber: n, productVersion: product!.version, payload: payloadToJson(payload), schemaVersion: 1, payloadHash: payloadHash(payload), approvedBy: userId, approvedAt: new Date(),
  }).returning()
  return row!.id
}
const row = async (id: string) => (await db.select().from(listings).where(eq(listings.id, id)))[0]!
const intents = () => db.select().from(operationIntents)
const jobsOf = (task: string) => pool.query(`select * from graphile_worker.jobs where task_identifier = $1`, [task]).then((r) => r.rows)
const live = { observedState: 'active', desiredState: 'active', externalListingId: 'L1', externalOfferId: 'OF1', remoteRevision: 'r1' } as const

describe('previewListingCommand', () => {
  it('says per target what would happen and why not, and writes nothing', async () => {
    const a = await seed()
    const b = await seed({ stock: 0 })
    const missing = randomUUID()
    const out = await previewListingCommand(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }, { listingId: b.listing.id }, { listingId: missing }] })
    expect(out.map((r) => r.decision)).toEqual(['would_queue', 'refused', 'refused'])
    expect(out[0]).toMatchObject({ action: 'create', revisionId: a.revisionId, accountId: a.account.id, productId: a.product.id, blocks: [] })
    expect(out[1]!.blocks).toEqual([{ code: 'no_stock_available' }])
    expect(out[2]!.blocks).toEqual([{ code: 'listing_not_found' }])
    expect(await intents()).toHaveLength(0)
    expect(await jobsOf('listing.publish')).toHaveLength(0)
    expect((await row(a.listing.id)).operationState).toBe('idle')
  })

  it('a listing without an approved revision is refused with no_revision plus the other reasons', async () => {
    const a = await seed({ approve: false, stock: 0 })
    const [r] = await previewListingCommand(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }] })
    expect(r!.blocks.map((b) => b.code)).toEqual(['no_revision', 'no_stock_available'])
  })

  it('refuses a revision of another listing and an unknown revision id', async () => {
    const a = await seed()
    const b = await seed()
    const out = await previewListingCommand(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id, revisionId: b.revisionId! }] })
    expect(out[0]!.blocks).toEqual([{ code: 'revision_not_for_listing' }])
    const bad = await previewListingCommand(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id, revisionId: 'not-a-uuid' }] })
    expect(bad[0]!.blocks).toEqual([{ code: 'revision_not_for_listing' }])
  })

  it('validates the batch: empty, too large, malformed, and collapses duplicates', async () => {
    const a = await seed()
    const run = (targets: never) => previewListingCommand(db, { workspaceId: ws.id, command: 'publish', targets })
    await expect(run([] as never)).rejects.toBeInstanceOf(ListingCommandError)
    await expect(run(Array.from({ length: 201 }, () => ({ listingId: randomUUID() })) as never)).rejects.toBeInstanceOf(ListingCommandError)
    await expect(run([{ listingId: 5 }] as never)).rejects.toBeInstanceOf(ListingCommandError)
    const out = await run([{ listingId: a.listing.id }, { listingId: a.listing.id.toUpperCase() }] as never)
    expect(out).toHaveLength(1)
    const garbage = await run([{ listingId: "x'; drop table listings;--" }] as never)
    expect(garbage[0]!.blocks).toEqual([{ code: 'listing_not_found' }])
  })

  it('does not see a listing of another workspace', async () => {
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    const a = await seed()
    const out = await previewListingCommand(db, { workspaceId: other.id, command: 'publish', targets: [{ listingId: a.listing.id }] })
    expect(out[0]!.blocks).toEqual([{ code: 'listing_not_found' }])
    const requested = await requestListingCommands(db, { workspaceId: other.id, command: 'publish', targets: [{ listingId: a.listing.id }], actor })
    expect(requested.results[0]!.decision).toBe('refused')
    expect(await intents()).toHaveLength(0)
    await truncateAllPublicTables(pool)
    await restoreSingleWorkspace(pool)
  })
})

describe('requestListingCommands', () => {
  it('queues one intent, the listing state, one job on the account queue and one audit event per target, with a durable batch id', async () => {
    const a = await seed()
    const { batchId, results } = await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }], actor })
    expect(results[0]).toMatchObject({ decision: 'queued', action: 'create', revisionId: a.revisionId })
    const [intent] = await intents()
    expect(intent).toMatchObject({ status: 'pending', operationType: 'listing.publish', listingId: a.listing.id, revisionId: a.revisionId, targetType: 'listing', priority: 0 })
    expect(intent!.operationKey).toBe(`op:v1:listing.publish:listing:${a.listing.id}:${a.revisionId}.c0`)
    expect(intent!.expectedProductVersion).toBe(a.product.version)
    expect(await row(a.listing.id)).toMatchObject({ desiredState: 'active', operationState: 'publishing', observedState: 'unknown' })
    const [job] = await jobsOf('listing.publish')
    const payloads = await pool.query(`select payload from graphile_worker._private_jobs where key = $1`, [job.key])
    expect(payloads.rows[0].payload).toEqual({ workspaceId: ws.id, intentId: intent!.id })
    expect(job.queue_name).toBe(`acct:${a.account.id}`)
    expect(job.key).toBe(`listing.publish:${intent!.operationKey}`)
    const [ledger] = await db.select().from(jobRecords)
    expect(ledger).toMatchObject({ jobType: 'listing.publish', operationIntentId: intent!.id, entityType: 'listing', entityId: a.listing.id, correlationId: batchId })
    const audit = await db.select().from(auditLogs).where(sql`${auditLogs.action} = 'listing.publish_requested'`)
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit[0]!.change)).not.toContain('Secret lamp title')
    expect(await listBatchResults(db, ws.id, batchId)).toMatchObject([{ intentId: intent!.id, listingId: a.listing.id, command: 'publish', status: 'pending', code: null }])
  })

  it('BULK: refused and queued targets are independent; results come back per target in input order', async () => {
    const ok1 = await seed()
    const noStock = await seed({ stock: 0 })
    const ok2 = await seed()
    const { results, batchId } = await requestListingCommands(db, {
      workspaceId: ws.id, command: 'publish', actor, targets: [{ listingId: ok1.listing.id }, { listingId: noStock.listing.id }, { listingId: randomUUID() }, { listingId: ok2.listing.id }],
    })
    expect(results.map((r) => r.decision)).toEqual(['queued', 'refused', 'refused', 'queued'])
    expect(results[1]!.blocks).toEqual([{ code: 'no_stock_available' }])
    expect(await intents()).toHaveLength(2)
    expect(await jobsOf('listing.publish')).toHaveLength(2)
    expect((await row(noStock.listing.id)).operationState).toBe('idle')
    expect(await listBatchResults(db, ws.id, batchId)).toHaveLength(2)
    expect(await listBatchResults(db, ws.id, 'nope')).toEqual([])
  })

  it('IDEMPOTENT: a double click and a repeated HTTP call give the same intent and ONE job', async () => {
    const a = await seed()
    const first = await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }], actor })
    const second = await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }], actor })
    const [third] = await Promise.all([requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }], actor })])
    expect(first.results[0]!.decision).toBe('queued')
    expect(second.results[0]).toMatchObject({ decision: 'already_requested', intentId: first.results[0]!.intentId })
    expect(third.results[0]!.decision).toBe('already_requested')
    expect(await intents()).toHaveLength(1)
    expect(await jobsOf('listing.publish')).toHaveLength(1)
  })

  it('concurrent requests for one listing serialise on the row lock: exactly one wins', async () => {
    const a = await seed()
    const runs = await Promise.all(Array.from({ length: 5 }, () => requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }], actor })))
    expect(runs.map((r) => r.results[0]!.decision).sort()).toEqual(['already_requested', 'already_requested', 'already_requested', 'already_requested', 'queued'])
    expect(await intents()).toHaveLength(1)
    expect(await jobsOf('listing.publish')).toHaveLength(1)
  })

  it('another command while one is open is refused (operation_in_progress), including an uncertain one', async () => {
    const a = await seed({ listing: live })
    await requestListingCommands(db, { workspaceId: ws.id, command: 'delist', targets: [{ listingId: a.listing.id }], actor })
    const [r] = (await requestListingCommands(db, { workspaceId: ws.id, command: 'update', targets: [{ listingId: a.listing.id }], actor })).results
    expect(r!.blocks).toEqual([{ code: 'operation_in_progress' }])
    const [intent] = await intents()
    await db.update(operationIntents).set({ status: 'uncertain' }).where(eq(operationIntents.id, intent!.id))
    const [again] = (await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }], actor })).results
    expect(again!.blocks).toEqual([{ code: 'operation_in_progress' }])
  })

  it('delist is critical priority, needs no approval and no stock, and records the reason', async () => {
    const a = await seed({ listing: live, approve: false, stock: 0 })
    const { results } = await requestListingCommands(db, { workspaceId: ws.id, command: 'delist', targets: [{ listingId: a.listing.id }], actor, reason: 'sold_elsewhere' })
    expect(results[0]).toMatchObject({ decision: 'queued', action: 'end' })
    const [intent] = await intents()
    expect(intent).toMatchObject({ priority: -10 })
    expect((intent!.result as { request: { reason: string } }).request.reason).toBe('sold_elsewhere')
    expect((await row(a.listing.id)).operationState).toBe('delisting')
    expect((await jobsOf('listing.delist'))[0].priority).toBe(-10)
    await expect(requestListingCommands(db, { workspaceId: ws.id, command: 'delist', targets: [{ listingId: a.listing.id }], actor, reason: 'bogus' as never })).rejects.toBeInstanceOf(ListingCommandError)
  })

  it('a failed intent of the same key is reopened by a new request (the owner asks again)', async () => {
    const a = await seed()
    await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }], actor })
    const [intent] = await intents()
    await db.update(operationIntents).set({ status: 'failed', lastError: 'validation_rejected' }).where(eq(operationIntents.id, intent!.id))
    const out = await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: a.listing.id }], actor })
    expect(out.results[0]).toMatchObject({ decision: 'queued', intentId: intent!.id })
    expect(await intents()).toHaveLength(1)
    expect((await intents())[0]).toMatchObject({ status: 'pending', lastError: null, attempts: 0 })
    expect(await jobsOf('listing.publish')).toHaveLength(1) // the job key replaced, not added
  })

  it('a rolled-back target leaves no trace and does not stop the others', async () => {
    const good = await seed()
    const broken = await seed()
    // An audit write that fails for this target only: its workspace id is not a uuid the database accepts at the enqueue step.
    await db.execute(sql.raw(`alter table job_records add constraint job_records_test_block check (entity_id <> '${broken.listing.id}'::uuid)`))
    try {
      const { results } = await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: broken.listing.id }, { listingId: good.listing.id }], actor })
      expect(results.map((r) => r.decision)).toEqual(['refused', 'queued'])
      expect(results[0]!.blocks).toEqual([{ code: 'request_failed' }])
      expect((await intents()).map((i) => i.listingId)).toEqual([good.listing.id])
      expect((await row(broken.listing.id)).operationState).toBe('idle')
      expect(await jobsOf('listing.publish')).toHaveLength(1)
    } finally {
      await db.execute(sql`alter table job_records drop constraint job_records_test_block`)
    }
  })
})

describe('claim and settlement', () => {
  const claimOf = async (id: string) => {
    const r = await claimListingIntent(db, ws.id, id)
    if (r.kind !== 'claimed') throw new Error(`expected a claim, got ${r.kind}`)
    return r.intent
  }
  const remote = (over = {}) => ({ state: 'active' as const, remoteRevision: 'r1', listingId: 'L1', offerId: 'OF1', quantity: 2, url: 'https://example.test/l/1', publishedAt: null, ...over })
  const success = { intentStatus: 'succeeded' as const, code: null, next: 'none' as const, listing: { operationState: 'idle' as const, desired: 'keep' as const, observedState: 'active' as const, drift: false, lastError: null } }

  async function queued(command: 'publish' | 'update' | 'delist', over: Parameters<typeof seed>[0] = {}) {
    const s = await seed(over)
    await requestListingCommands(db, { workspaceId: ws.id, command, targets: [{ listingId: s.listing.id }], actor })
    const [intent] = await intents()
    return { ...s, intentId: intent!.id }
  }

  it('claims a pending intent once; a second claim waits on the lease; settled intents are closed; unknown ids are not found', async () => {
    const q = await queued('publish')
    const first = await claimOf(q.intentId)
    expect(first).toMatchObject({ command: 'publish', attempts: 1, priorStatus: 'pending', writeMayHaveStarted: false, listingId: q.listing.id })
    expect((await claimListingIntent(db, ws.id, q.intentId)).kind).toBe('leased')
    expect((await claimListingIntent(db, ws.id, randomUUID())).kind).toBe('not_found')
    expect((await claimListingIntent(db, randomUUID(), q.intentId)).kind).toBe('not_found')
    await settleListingIntent(db, { intent: first, settlement: success, remote: remote() })
    expect(await claimListingIntent(db, ws.id, q.intentId)).toEqual({ kind: 'closed', status: 'succeeded' })
  })

  it('an expired lease is taken over, and then the earlier attempt can no longer write (fence)', async () => {
    const q = await queued('publish')
    const old = await claimOf(q.intentId)
    const takeover = await claimListingIntent(db, ws.id, q.intentId, 0) // a lease of zero length has always ended
    if (takeover.kind !== 'claimed') throw new Error('expected a takeover')
    const next = takeover.intent
    expect(next).toMatchObject({ attempts: 2, priorStatus: 'in_progress', writeMayHaveStarted: true })
    expect(await settleListingIntent(db, { intent: old, settlement: success, remote: remote() })).toEqual({ settled: false })
    expect((await row(q.listing.id)).observedState).toBe('unknown')
    expect(await markWriteStarted(db, old)).toBeNull()
    expect(await markWriteStarted(db, next)).toBeGreaterThan(next.fence)
  })

  it('SUCCESS of a publish: listing dimensions, remote ids and revision, published revision, refs, product LISTED, audit', async () => {
    const q = await queued('publish')
    const claim = await claimOf(q.intentId)
    const out = await settleListingIntent(db, { intent: claim, settlement: success, remote: remote({ publishedAt: '2026-01-02T03:04:05.000Z' }) })
    expect(out).toMatchObject({ settled: true, intentStatus: 'succeeded', delistIntentId: null })
    expect(await row(q.listing.id)).toMatchObject({
      desiredState: 'active', observedState: 'active', operationState: 'idle', drift: false, lastError: null, externalListingId: 'L1', externalOfferId: 'OF1', remoteRevision: 'r1',
      observedQuantity: 2, externalUrl: 'https://example.test/l/1', publishedRevisionId: q.revisionId,
    })
    expect((await row(q.listing.id)).publishedAt?.toISOString()).toBe('2026-01-02T03:04:05.000Z')
    expect((await row(q.listing.id)).lastObservedAt).not.toBeNull()
    expect((await db.select().from(listingExternalRefs)).map((r) => [r.refType, r.reference]).sort()).toEqual([['listing_id', 'L1'], ['offer_id', 'OF1']])
    expect((await db.select().from(products).where(eq(products.id, q.product.id)))[0]!.status).toBe('LISTED')
    expect((await intents())[0]).toMatchObject({ status: 'succeeded', lastError: null })
    expect((await intents())[0]!.completedAt).not.toBeNull()
    expect(await db.select().from(auditLogs).where(sql`${auditLogs.action} = 'listing.publish_succeeded'`)).toHaveLength(1)
  })

  it('SUCCESS of a delist ends the product LISTED state only when no other listing may be live', async () => {
    const q = await queued('delist', { listing: live, productOver: { status: 'LISTED' } })
    const other = await newAccount(db, ws.id, { enabled: true })
    await newListing(db, ws.id, q.product.id, other.id, { observedState: 'active', externalListingId: 'L9' })
    const claim = await claimOf(q.intentId)
    await settleListingIntent(db, { intent: claim, settlement: { ...success, listing: { ...success.listing, observedState: 'inactive' } }, remote: remote({ state: 'inactive', remoteRevision: 'r2' }) })
    expect(await row(q.listing.id)).toMatchObject({ desiredState: 'inactive', observedState: 'inactive', operationState: 'idle', remoteRevision: 'r2', publishedRevisionId: null })
    expect((await db.select().from(products).where(eq(products.id, q.product.id)))[0]!.status).toBe('LISTED')
  })

  it('the last delist moves a LISTED product to UNLISTED', async () => {
    const q = await queued('delist', { listing: live, productOver: { status: 'LISTED' } })
    const claim = await claimOf(q.intentId)
    await settleListingIntent(db, { intent: claim, settlement: { ...success, listing: { ...success.listing, observedState: 'inactive' } }, remote: remote({ state: 'inactive' }) })
    expect((await db.select().from(products).where(eq(products.id, q.product.id)))[0]!.status).toBe('UNLISTED')
  })

  it('ZERO STOCK late: a publish confirmed after the last unit sold queues a critical delist at once, in the same transaction', async () => {
    const q = await queued('publish')
    const claim = await claimOf(q.intentId)
    await withStockWrite(db, (tx) => tx.update(products).set({ onHand: 0 }).where(eq(products.id, q.product.id)))
    const out = await settleListingIntent(db, { intent: claim, settlement: success, remote: remote() })
    expect(out).toMatchObject({ settled: true })
    const delist = (await intents()).find((i) => i.operationType === 'listing.delist')!
    expect(out).toMatchObject({ delistIntentId: delist.id })
    expect(delist).toMatchObject({ status: 'pending', priority: -10 })
    expect((delist.result as { request: { reason: string } }).request.reason).toBe('out_of_stock')
    expect(await row(q.listing.id)).toMatchObject({ observedState: 'active', desiredState: 'inactive', operationState: 'delisting' })
    expect(await jobsOf('listing.delist')).toHaveLength(1)
  })

  it('FAILURE reverts the desired state, marks the operation failed with a code only, and the intent failed', async () => {
    const q = await queued('publish')
    const claim = await claimOf(q.intentId)
    await settleListingIntent(db, { intent: claim, settlement: { intentStatus: 'failed', code: 'validation_rejected', next: 'none', listing: { operationState: 'failed', desired: 'revert', observedState: null, drift: null, lastError: 'validation_rejected' } } })
    expect(await row(q.listing.id)).toMatchObject({ desiredState: 'inactive', operationState: 'failed', lastError: 'validation_rejected', observedState: 'unknown' })
    expect((await intents())[0]).toMatchObject({ status: 'failed', lastError: 'validation_rejected' })
    // the listing is free again: a new request reopens the same key
    const again = await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: q.listing.id }], actor })
    expect(again.results[0]!.decision).toBe('queued')
  })

  it('UNCERTAIN keeps the operation in flight, observed unknown, the intent open and marks that a write may have happened', async () => {
    const q = await queued('update', { listing: live })
    await db.update(listings).set({ publishedRevisionId: null }).where(eq(listings.id, q.listing.id))
    const claim = await claimOf(q.intentId)
    expect(await markWriteStarted(db, claim)).not.toBeNull()
    const fenced = { ...claim, fence: claim.fence + 1 }
    await settleListingIntent(db, { intent: fenced, settlement: { intentStatus: 'uncertain', code: 'timeout_after_write', next: 'reconcile', listing: { operationState: null, desired: 'keep', observedState: 'unknown', drift: null, lastError: null } } })
    expect(await row(q.listing.id)).toMatchObject({ operationState: 'updating', observedState: 'unknown', desiredState: 'active' })
    expect((await intents())[0]).toMatchObject({ status: 'uncertain', lastError: 'timeout_after_write' })
    const next = await claimOf(q.intentId)
    expect(next).toMatchObject({ priorStatus: 'uncertain', writeMayHaveStarted: true })
    const blocked = await requestListingCommands(db, { workspaceId: ws.id, command: 'delist', targets: [{ listingId: q.listing.id }], actor })
    expect(blocked.results[0]!.blocks).toEqual([{ code: 'operation_in_progress' }])
  })

  it('a pending (retry later) settlement keeps everything in flight', async () => {
    const q = await queued('publish')
    const claim = await claimOf(q.intentId)
    await settleListingIntent(db, { intent: claim, settlement: { intentStatus: 'pending', code: 'rate_limited', next: 'retry_later', listing: { operationState: null, desired: 'keep', observedState: null, drift: null, lastError: null } } })
    expect(await row(q.listing.id)).toMatchObject({ operationState: 'publishing', desiredState: 'active' })
    expect((await intents())[0]).toMatchObject({ status: 'pending', completedAt: null })
    expect((await claimOf(q.intentId)).attempts).toBe(2)
  })

  it('recordRemoteObservation stores what a read showed and nothing else', async () => {
    const a = await seed({ listing: { ...live, desiredState: 'inactive' } })
    await recordRemoteObservation(db, { workspaceId: ws.id, listingId: a.listing.id, remote: remote({ state: 'inactive', remoteRevision: 'r7', quantity: 0 }), drift: true })
    expect(await row(a.listing.id)).toMatchObject({ observedState: 'inactive', remoteRevision: 'r7', observedQuantity: 0, drift: true, desiredState: 'inactive', externalListingId: 'L1' })
    await recordRemoteObservation(db, { workspaceId: ws.id, listingId: a.listing.id, remote: null })
    expect((await row(a.listing.id)).observedState).toBe('unknown')
  })
})
