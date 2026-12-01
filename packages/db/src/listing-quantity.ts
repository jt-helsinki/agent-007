// Quantity sync (task S03): the database side of `listing.sync_quantity`. The rules are pure and live in `@marketplace/domain`
// (`listing-quantity.ts`); this file loads the snapshot they need, queues ONE operation intent plus one job per listing in the caller's
// transaction, and writes the settlement of the worker's `listing.set_quantity` call. It calls no adapter and no network.
//
// It follows M05's machinery (`listing-commands.ts`): `operation_intents` rows (unique `operation_key` = idempotency key = job key), a
// claim lease with a fence, `writeStarted` before the remote write, a settlement conditional on the fence. What differs:
//  - the listing's `operation_state` and `desired_state` are NOT touched (a quantity change is not a publication; the listing stays `idle`);
//  - an intent holds ONE target quantity at ONE remote revision (see the key), and `listings.desired_quantity` records the quantity the
//    listing should offer (what S02 writes on a sale, what this request writes when it finds a difference);
//  - the sweep (`findQuantityDrift`) never queues blind: it skips every listing with an open operation.
// Authorisation is the CALLER's job; every query here is scoped by `workspaceId`.
import { randomUUID } from 'node:crypto'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import {
  MAX_STALE_GENERATIONS, OPEN_INTENT_STATUSES, QUANTITY_OPERATION_TYPE, availableQuantity, isRetryableQuantityCode, planQuantitySync, quantityIntentKey, quantityPriority, readAccountCapabilities,
  type QuantityProvider, type QuantitySettlement, type QuantitySnapshot, type RemoteObservation,
} from '@marketplace/domain'
import type { Db, DbOrTx, Tx } from './client.ts'
import { recordAudit, type AuditActor } from './audit.ts'
import { enqueueJob } from './jobs/enqueue.ts'
import { LISTING_COMMAND_LEASE_MS, listingQueueName, requestDelistInTransaction } from './listing-commands.ts'
import { listings, marketplaceAccounts, operationIntents, products } from './schema/index.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type IntentRow = typeof operationIntents.$inferSelect
type ListingRow = typeof listings.$inferSelect
type AccountRow = typeof marketplaceAccounts.$inferSelect
type ProductRow = typeof products.$inferSelect

/** What the stored copy of the provider's manifest says about quantity. Unknown manifest: the request lets the worker decide (it always has the real manifest). */
export function providerOfStoredCapabilities(stored: unknown): QuantityProvider {
  const caps = readAccountCapabilities(stored)
  return { known: caps.known, inventoryUpdate: caps.inventoryUpdate, quantityMin: caps.limits.quantityMin, quantityMax: caps.limits.quantityMax, canEnd: caps.known ? caps.operations.includes('listing.end') : true }
}

export const toQuantitySnapshot = (listing: ListingRow, account: Pick<AccountRow, 'health'>, product: Pick<ProductRow, 'onHand' | 'reserved'>, provider: QuantityProvider): QuantitySnapshot => ({
  listing: {
    desiredState: listing.desiredState, observedState: listing.observedState, operationState: listing.operationState, externalListingId: listing.externalListingId,
    remoteRevision: listing.remoteRevision, observedQuantity: listing.observedQuantity, drift: listing.drift,
  },
  account: { health: account.health },
  product: { onHand: product.onHand, reserved: product.reserved },
  provider,
})

export type QuantityRequestDecision = 'queued' | 'already_requested' | 'ended' | 'refused'
export type QuantityRequestResult = {
  readonly listingId: string
  readonly decision: QuantityRequestDecision
  /** Why nothing was queued (a `QuantityBlockCode`, or the standing failure code of the intent that was not reopened). Null when queued. */
  readonly code: string | null
  readonly quantity: number | null
  readonly intentId: string | null
  readonly operationKey: string | null
}

const result = (listingId: string, decision: QuantityRequestDecision, over: Partial<QuantityRequestResult> = {}): QuantityRequestResult => ({ listingId, decision, code: null, quantity: null, intentId: null, operationKey: null, ...over })

export type RequestQuantitySyncInput = {
  workspaceId: string
  listingId: string
  actor: AuditActor
  /** The durable batch id (a sale passes its order line id so the jobs carry the sale as their correlation id). Default: a new one. */
  batchId?: string
  /** How many stale-revision re-requests led here (0 for a fresh request). */
  generation?: number
  /** Reopen a failed intent of the same key even when its code is a standing refusal. The sweep passes false; a deliberate request passes true. Default false. */
  reopenStanding?: boolean
}

async function succeededCount(tx: DbOrTx, workspaceId: string, listingId: string): Promise<number> {
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(operationIntents)
    .where(and(eq(operationIntents.workspaceId, workspaceId), eq(operationIntents.listingId, listingId), eq(operationIntents.status, 'succeeded')))
  return row?.n ?? 0
}

/**
 * ONE quantity sync inside the CALLER'S transaction (the sale transaction of S02, a sweep, a stale-revision follow-up): lock the listing, decide again
 * with fresh stock, then intent + job + audit, or nothing. Refusals are returned, never thrown; a real database error propagates so that the caller's
 * commit and this job stay atomic. The need (`listings.desired_quantity`) is recorded even when nothing can be queued, so it stays visible.
 */
export async function requestQuantitySyncInTransaction(tx: Tx, input: RequestQuantitySyncInput): Promise<QuantityRequestResult> {
  const { workspaceId, listingId } = input
  if (typeof listingId !== 'string' || !UUID.test(listingId)) return result(String(listingId).slice(0, 40), 'refused', { code: 'listing_not_found' })
  const generation = input.generation ?? 0
  const batchId = input.batchId ?? randomUUID()
  if (!UUID.test(batchId)) throw new Error('batchId must be a uuid')
  if (generation > MAX_STALE_GENERATIONS) return result(listingId, 'refused', { code: 'too_many_stale' })

  const [listing] = await tx.select().from(listings).where(and(eq(listings.id, listingId), eq(listings.workspaceId, workspaceId))).for('update')
  if (!listing) return result(listingId, 'refused', { code: 'listing_not_found' })
  const [account] = await tx.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, listing.accountId), eq(marketplaceAccounts.workspaceId, workspaceId)))
  const [product] = await tx.select().from(products).where(and(eq(products.id, listing.productId), eq(products.workspaceId, workspaceId)))
  if (!account || !product) return result(listingId, 'refused', { code: 'listing_not_found' })

  const available = availableQuantity(product)
  const plan = planQuantitySync(toQuantitySnapshot(listing, account, product, providerOfStoredCapabilities(account.capabilities)))
  const live = listing.desiredState === 'active' && listing.observedState === 'active' && listing.externalListingId !== null
  const recordNeed = async (): Promise<void> => {
    if (live && listing.desiredQuantity !== available) {
      await tx.update(listings).set({ desiredQuantity: available, version: sql`${listings.version} + 1` }).where(and(eq(listings.id, listingId), eq(listings.workspaceId, workspaceId)))
    }
  }

  if (!plan.ok) {
    if (plan.code !== 'already_in_sync') await recordNeed()
    return result(listingId, 'refused', { code: plan.code })
  }

  if (plan.action === 'end') {
    await recordNeed()
    const ended = await requestDelistInTransaction(tx, { workspaceId, listingId, actor: input.actor, reason: 'out_of_stock', batchId })
    if (ended.decision === 'queued' || ended.decision === 'already_requested') return result(listingId, 'ended', { intentId: ended.intentId, operationKey: ended.operationKey, quantity: 0 })
    return result(listingId, 'refused', { code: ended.blocks[0]?.code ?? 'request_failed' })
  }

  const key = quantityIntentKey({ listingId, quantity: plan.quantity, expectedRevision: listing.remoteRevision, cycle: await succeededCount(tx, workspaceId, listingId) })
  const open = await tx.select().from(operationIntents)
    .where(and(eq(operationIntents.workspaceId, workspaceId), eq(operationIntents.listingId, listingId), inArray(operationIntents.status, [...OPEN_INTENT_STATUSES])))
    .orderBy(asc(operationIntents.createdAt))
  const same = open.find((i) => i.operationKey === key)
  if (same) return result(listingId, 'already_requested', { quantity: plan.quantity, intentId: same.id, operationKey: key })
  // A different PENDING quantity sync is superseded below (nothing was sent); anything else open (a publish, a delist, a sync in progress or uncertain) must finish first.
  if (open.some((i) => !(i.operationType === QUANTITY_OPERATION_TYPE && i.status === 'pending'))) {
    await recordNeed()
    return result(listingId, 'refused', { code: 'operation_in_progress', quantity: plan.quantity, operationKey: key })
  }

  const [closed] = await tx.select().from(operationIntents).where(and(eq(operationIntents.workspaceId, workspaceId), eq(operationIntents.operationKey, key)))
  if (closed && closed.status === 'failed' && !input.reopenStanding && !isRetryableQuantityCode(closed.lastError)) {
    await recordNeed()
    return result(listingId, 'refused', { code: closed.lastError ?? 'request_failed', quantity: plan.quantity, intentId: closed.id, operationKey: key })
  }

  await tx.update(operationIntents)
    .set({ status: 'cancelled', lastError: 'superseded', completedAt: sql`now()`, result: sql`coalesce(${operationIntents.result}, '{}'::jsonb) || '{"outcome": {"code": "superseded"}}'::jsonb`, version: sql`${operationIntents.version} + 1` })
    .where(and(eq(operationIntents.workspaceId, workspaceId), eq(operationIntents.listingId, listingId), eq(operationIntents.operationType, QUANTITY_OPERATION_TYPE), eq(operationIntents.status, 'pending')))

  const request = { command: 'sync_quantity', quantity: plan.quantity, expectedRevision: listing.remoteRevision, batchId, generation, observedBefore: listing.observedQuantity }
  const priority = quantityPriority(plan.quantity, listing.observedQuantity)
  let intent: IntentRow
  if (closed) {
    const [reopened] = await tx.update(operationIntents)
      .set({ status: 'pending', attempts: 0, lastError: null, completedAt: null, result: { request }, version: sql`${operationIntents.version} + 1` })
      .where(and(eq(operationIntents.id, closed.id), eq(operationIntents.workspaceId, workspaceId), inArray(operationIntents.status, ['failed', 'cancelled'])))
      .returning()
    if (!reopened) return result(listingId, 'already_requested', { quantity: plan.quantity, intentId: closed.id, operationKey: key })
    intent = reopened
  } else {
    const [created] = await tx.insert(operationIntents).values({
      workspaceId, operationKey: key, operationType: QUANTITY_OPERATION_TYPE, listingId, revisionId: null, targetType: 'listing', targetId: listingId,
      expectedProductVersion: product.version, status: 'pending', priority: priority === 'critical' ? -10 : 0, result: { request },
    }).returning()
    intent = created!
  }
  await tx.update(listings).set({ desiredQuantity: available, version: sql`${listings.version} + 1` }).where(and(eq(listings.id, listingId), eq(listings.workspaceId, workspaceId)))
  await enqueueJob(tx, {
    workspaceId, task: QUANTITY_OPERATION_TYPE, payload: { workspaceId, intentId: intent.id }, priority, jobKey: key, queueName: listingQueueName(account.id),
    operationIntentId: intent.id, entity: { type: 'listing', id: listingId }, correlationId: batchId,
  })
  await recordAudit(tx, {
    workspaceId, actor: input.actor, source: input.actor.type === 'user' ? 'ui' : 'worker', action: 'listing.sync_quantity_requested', targetType: 'listing', targetId: listingId,
    change: { intentId: intent.id, quantity: plan.quantity, observedQuantity: listing.observedQuantity, generation }, correlationId: batchId,
  })
  return result(listingId, 'queued', { quantity: plan.quantity, intentId: intent.id, operationKey: key })
}

/** One quantity sync per listing, each in its own transaction (a failure on one never touches another). An unexpected error is reported as a refusal `request_failed`. */
export async function requestQuantitySyncs(db: Db, input: Omit<RequestQuantitySyncInput, 'listingId'> & { listingIds: readonly string[] }): Promise<QuantityRequestResult[]> {
  const out: QuantityRequestResult[] = []
  for (const listingId of input.listingIds) {
    try {
      out.push(await db.transaction((tx) => requestQuantitySyncInTransaction(tx, { ...input, listingId })))
    } catch {
      out.push(result(listingId, 'refused', { code: 'request_failed' }))
    }
  }
  return out
}

/**
 * The sweep's candidates: listings that are active (desired and observed), idle and not drifted, whose observed quantity differs from what should be
 * offered (the available stock, within the provider's stored maximum) and that have NO open operation (never blind). Most urgent first (least stock).
 * A provider whose stored manifest lacks `listing.set_quantity` is left out: nothing can be done and the need stays visible (desired vs observed).
 */
export async function findQuantityDrift(db: Db, workspaceId: string, limit = 200): Promise<string[]> {
  const rows = await db.execute<{ id: string }>(sql`
    select l.id from listings l
    join products p on p.id = l.product_id and p.workspace_id = l.workspace_id
    join marketplace_accounts a on a.id = l.account_id and a.workspace_id = l.workspace_id
    where l.workspace_id = ${workspaceId}
      and l.desired_state = 'active' and l.observed_state = 'active' and l.operation_state = 'idle' and l.drift = false
      and l.external_listing_id is not null
      and a.health <> 'reauth_required'
      and (coalesce(jsonb_array_length(case when jsonb_typeof(a.capabilities -> 'operations') = 'array' then a.capabilities -> 'operations' end), 0) = 0 or a.capabilities -> 'operations' @> '"listing.set_quantity"'::jsonb)
      and l.observed_quantity is distinct from least(
        greatest(p.on_hand - p.reserved, 0),
        coalesce(case when a.capabilities #>> '{limits,quantityMax}' ~ '^[0-9]{1,7}$' then (a.capabilities #>> '{limits,quantityMax}')::int end, 1000000),
        1000000)
      and not exists (
        select 1 from operation_intents i
        where i.workspace_id = l.workspace_id and i.listing_id = l.id and i.status in ('pending', 'in_progress', 'uncertain'))
    order by (p.on_hand - p.reserved) asc, l.updated_at asc, l.id asc
    limit ${limit}`)
  return rows.rows.map((r) => r.id)
}

/**
 * Intents stuck `uncertain`: no queued or running job refers to them any more (M05 stops following up after its last claim) and they were last touched
 * a while ago. Oldest first. Both listing commands and quantity syncs.
 */
export async function findStuckUncertainIntents(db: Db, workspaceId: string, limit = 50, quietMs = 120_000): Promise<{ id: string; operationType: string; listingId: string }[]> {
  const rows = await db.execute<{ id: string; operation_type: string; listing_id: string }>(sql`
    select i.id, i.operation_type, i.listing_id from operation_intents i
    where i.workspace_id = ${workspaceId} and i.status = 'uncertain' and i.listing_id is not null
      and i.updated_at < now() - make_interval(secs => ${quietMs / 1000})
      and not exists (select 1 from job_records j where j.workspace_id = i.workspace_id and j.operation_intent_id = i.id and j.status in ('queued', 'running'))
    order by i.updated_at asc, i.id asc
    limit ${limit}`)
  return rows.rows.map((r) => ({ id: r.id, operationType: r.operation_type, listingId: r.listing_id }))
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The worker's side

export type ClaimedQuantityIntent = {
  readonly id: string
  readonly workspaceId: string
  readonly operationKey: string
  readonly listingId: string
  readonly attempts: number
  readonly fence: number
  readonly priorStatus: 'pending' | 'uncertain' | 'in_progress'
  /** An earlier attempt got as far as the remote write without learning the outcome: READ the remote state before writing. */
  readonly writeMayHaveStarted: boolean
  /** The ONE target of this intent and the revision its key was built from. */
  readonly quantity: number
  readonly expectedRevision: string | null
  readonly generation: number
  readonly batchId: string | null
  /** The request reduced the quantity (or the observed one was unknown): its retries stay critical. */
  readonly critical: boolean
}

export type QuantityClaimResult =
  | { readonly kind: 'claimed'; readonly intent: ClaimedQuantityIntent }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'closed'; readonly status: string }
  | { readonly kind: 'leased' }

type QuantityResult = { request?: { quantity?: number; expectedRevision?: string | null; generation?: number; batchId?: string; observedBefore?: number | null }; writeStarted?: boolean }
const resultOf = (row: Pick<IntentRow, 'result'>): QuantityResult => (row.result && typeof row.result === 'object' ? (row.result as QuantityResult) : {})

/** Takes the intent for one attempt (the same lease as the listing commands). `pending` and `uncertain` are claimable; `in_progress` only after its lease ended. */
export async function claimQuantityIntent(db: Db, workspaceId: string, intentId: string, leaseMs: number = LISTING_COMMAND_LEASE_MS): Promise<QuantityClaimResult> {
  if (!UUID.test(intentId)) return { kind: 'not_found' }
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(operationIntents).where(and(eq(operationIntents.id, intentId), eq(operationIntents.workspaceId, workspaceId))).for('update')
    if (!row || row.operationType !== QUANTITY_OPERATION_TYPE || row.listingId === null) return { kind: 'not_found' }
    if (row.status === 'succeeded' || row.status === 'failed' || row.status === 'cancelled') return { kind: 'closed', status: row.status }
    if (row.status === 'in_progress') {
      const [live] = await tx.select({ live: sql<boolean>`${operationIntents.updatedAt} > clock_timestamp() - (${leaseMs} * interval '1 millisecond')` }).from(operationIntents).where(eq(operationIntents.id, intentId))
      if (live?.live) return { kind: 'leased' }
    }
    const stored = resultOf(row)
    if (typeof stored.request?.quantity !== 'number') return { kind: 'not_found' }
    const [claimed] = await tx.update(operationIntents)
      .set({ status: 'in_progress', attempts: sql`${operationIntents.attempts} + 1`, version: sql`${operationIntents.version} + 1` })
      .where(eq(operationIntents.id, intentId)).returning({ version: operationIntents.version, attempts: operationIntents.attempts })
    return {
      kind: 'claimed',
      intent: {
        id: row.id, workspaceId, operationKey: row.operationKey, listingId: row.listingId, attempts: claimed!.attempts, fence: claimed!.version,
        priorStatus: row.status as ClaimedQuantityIntent['priorStatus'], writeMayHaveStarted: row.status !== 'pending' || stored.writeStarted === true,
        quantity: stored.request.quantity, expectedRevision: stored.request.expectedRevision ?? null, generation: stored.request.generation ?? 0, batchId: stored.request.batchId ?? null,
        critical: quantityPriority(stored.request.quantity, stored.request.observedBefore ?? null) === 'critical',
      },
    }
  })
}

export type LoadedQuantityTarget = { readonly listing: ListingRow; readonly account: AccountRow; readonly product: ProductRow }

/** The listing, its account and its product (workspace-scoped, no lock). Null: not found. */
export async function loadQuantityTarget(executor: DbOrTx, workspaceId: string, listingId: string): Promise<LoadedQuantityTarget | null> {
  if (!UUID.test(listingId)) return null
  const [listing] = await executor.select().from(listings).where(and(eq(listings.id, listingId), eq(listings.workspaceId, workspaceId)))
  if (!listing) return null
  const [account] = await executor.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, listing.accountId), eq(marketplaceAccounts.workspaceId, workspaceId)))
  const [product] = await executor.select().from(products).where(and(eq(products.id, listing.productId), eq(products.workspaceId, workspaceId)))
  return account && product ? { listing, account, product } : null
}

export type SettleQuantityInput = {
  readonly intent: Pick<ClaimedQuantityIntent, 'id' | 'workspaceId' | 'listingId' | 'quantity' | 'batchId' | 'fence'>
  readonly settlement: QuantitySettlement
  /** The remote listing as confirmed by the marketplace after the write (success only). */
  readonly remote?: RemoteObservation | null
}

/**
 * Writes the outcome in ONE transaction, conditional on the fence: intent status and code, and on success the listing's observed quantity, remote
 * revision and observation time (only while the listing is still active: a delist that overtook the sync keeps its own state). The listing's
 * desired and operation state are never changed here. `settled: false`: another delivery owns the intent now and nothing was written.
 */
export async function settleQuantityIntent(db: Db, input: SettleQuantityInput): Promise<{ settled: boolean }> {
  const { intent, settlement, remote } = input
  return db.transaction(async (tx) => {
    const [locked] = await tx.select().from(listings).where(and(eq(listings.id, intent.listingId), eq(listings.workspaceId, intent.workspaceId))).for('update')
    const [row] = await tx.select().from(operationIntents).where(and(eq(operationIntents.id, intent.id), eq(operationIntents.workspaceId, intent.workspaceId)))
    if (!locked || !row || row.version !== intent.fence || row.status !== 'in_progress') return { settled: false }
    const terminal = settlement.intentStatus === 'succeeded' || settlement.intentStatus === 'failed' || settlement.intentStatus === 'cancelled'
    await tx.update(operationIntents).set({
      status: settlement.intentStatus, lastError: settlement.code, completedAt: terminal ? sql`now()` : null,
      result: sql`coalesce(${operationIntents.result}, '{}'::jsonb) || ${JSON.stringify({ writeStarted: settlement.intentStatus === 'uncertain', outcome: { code: settlement.code } })}::jsonb`,
      version: sql`${operationIntents.version} + 1`,
    }).where(eq(operationIntents.id, intent.id))

    const stillOpen = locked.observedState === 'active' || locked.observedState === 'unknown'
    const patch: Partial<typeof listings.$inferInsert> = {}
    if (settlement.intentStatus === 'succeeded' && remote && stillOpen) {
      patch.observedQuantity = remote.quantity ?? intent.quantity
      patch.remoteRevision = remote.remoteRevision
      patch.lastObservedAt = sql`now()` as never
      if (remote.url) patch.externalUrl = remote.url
    }
    if (settlement.remoteGone) patch.observedState = 'unknown'
    if (settlement.drift !== null && stillOpen) patch.drift = settlement.drift
    if (Object.keys(patch).length > 0) await tx.update(listings).set({ ...patch, version: sql`${listings.version} + 1` as never }).where(eq(listings.id, intent.listingId))
    await recordAudit(tx, {
      workspaceId: intent.workspaceId, actor: { type: 'worker' }, source: 'worker', action: `listing.sync_quantity_${settlement.intentStatus}`, targetType: 'listing', targetId: intent.listingId,
      change: { intentId: intent.id, code: settlement.code, quantity: intent.quantity }, correlationId: intent.batchId,
    })
    return { settled: true }
  })
}
