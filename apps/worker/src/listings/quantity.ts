// Quantity sync in the worker (task S03): `listing.sync_quantity`. One job carries out ONE quantity intent (one target quantity on one listing at one
// remote revision, see `@marketplace/domain` `listing-quantity.ts`). Every adapter call goes through `callOperation` (capability gate, shape checks, no
// throwing). It follows the M05 pattern (`execute.ts`) step by step, so every step is safe to repeat:
//  1. CLAIM the intent (lease). Closed intents (succeeded, failed, cancelled) end here: a redelivered job does nothing.
//  2. RE-PLAN with fresh stock and the ADAPTER'S manifest (`planQuantitySync`). A target that moved, or a remote revision that moved, SUPERSEDES the
//     intent (it never writes a stale number) and a fresh request follows; a provider without inventory update or a quantity below its minimum is
//     refused with a fixed code (the need stays visible: desired differs from observed); a provider that cannot hold 0 ends the listing instead when
//     nothing is on hand (a delist).
//  3. If an earlier attempt may have written without learning the outcome, READ the remote listing (`reconcile.listings`) and judge it
//     (`judgeUnknownQuantityWrite`): already applied -> success without writing; not applied -> write again with the SAME key and revision;
//     the remote moved -> close the intent and ask again with the new revision (a new key); the listing is not active any more -> superseded.
//  4. WRITE `listing.set_quantity` with `expectedRemoteRevision`: a mismatch is `stale_revision`, never overwritten; the remote is re-read and a fresh intent follows.
//  5. SETTLE in one transaction (`settleQuantityIntent`, conditional on the claim).
// Logs carry ids and fixed codes only.
import {
  NonRetryableError, claimQuantityIntent, enqueueJob, listingQueueName, loadQuantityTarget, markWriteStarted, recordRemoteObservation, requestListingCommands, requestQuantitySyncs,
  settleQuantityIntent, toQuantitySnapshot, type ClaimedQuantityIntent, type Db, type LoadedQuantityTarget,
} from '@marketplace/db'
import {
  MAX_STALE_GENERATIONS, QUANTITY_ADAPTER_OPERATION, QUANTITY_OPERATION_TYPE, judgeUnknownQuantityWrite, planQuantitySync, settleQuantity,
  type CommandOutcome, type QuantityProvider, type QuantitySettlement, type RemoteObservation,
} from '@marketplace/domain'
import { callOperation, type AccountContext, type CapabilityManifest, type MarketplaceAdapter } from '@marketplace/integrations'
import { holdIfRecovery } from '../recovery/hold.ts'
import { noteProviderAnswered, rateLimitDelayMs } from '../reliability/rate-limit.ts'
import type { TaskContext } from '../tasks/types.ts'
import { LISTING_CALL_TIMEOUT_MS, LISTING_MAX_ATTEMPTS, RECONCILE_FOLLOW_UP_MS, observationOf } from './execute.ts'
import type { AccountInfo } from './resolver.ts'

type Job = { workspaceId: string; intentId: string }

/** What the adapter's own manifest says about quantity (authoritative: the stored copy only serves the request). */
export const providerOfManifest = (manifest: CapabilityManifest): QuantityProvider => ({
  known: true,
  inventoryUpdate: manifest.listing.inventoryUpdate && manifest.operations.includes(QUANTITY_ADAPTER_OPERATION),
  quantityMin: manifest.limits.quantityMin,
  quantityMax: manifest.limits.quantityMax,
  canEnd: manifest.operations.includes('listing.end'),
})

const accountInfoOf = (account: LoadedQuantityTarget['account']): AccountInfo => ({
  id: account.id, workspaceId: account.workspaceId, providerKey: account.providerKey, externalAccountId: account.externalAccountId, region: account.region,
  environment: account.environment as AccountInfo['environment'], credentialRef: account.credentialRef,
})
const refOf = (listing: LoadedQuantityTarget['listing']): { listingId: string; offerId: string | null } | null =>
  listing.externalListingId === null ? null : { listingId: listing.externalListingId, offerId: listing.externalOfferId }

const settlementOf = (intentStatus: QuantitySettlement['intentStatus'], code: string | null, over: Partial<QuantitySettlement> = {}): QuantitySettlement => ({ intentStatus, code, next: 'none', drift: null, remoteGone: false, ...over })
const settle = (db: Db, intent: ClaimedQuantityIntent, settlement: QuantitySettlement, remote?: RemoteObservation | null) =>
  settleQuantityIntent(db, { intent, settlement, ...(remote === undefined ? {} : { remote }) })

/** A fresh request for the same listing (the target, the revision or the stock moved): decided again from scratch, with a bounded number of immediate follow-ups. */
async function requestAgain(db: Db, intent: ClaimedQuantityIntent): Promise<void> {
  await requestQuantitySyncs(db, { workspaceId: intent.workspaceId, listingIds: [intent.listingId], actor: { type: 'worker' }, ...(intent.batchId ? { batchId: intent.batchId } : {}), generation: intent.generation + 1 })
}

/** A follow-up job for the same intent at a later time (same job key: at most one pending job per intent). */
export async function scheduleQuantity(db: Db, intent: ClaimedQuantityIntent, accountId: string, delayMs: number): Promise<void> {
  await db.transaction((tx) =>
    enqueueJob(tx, {
      workspaceId: intent.workspaceId, task: QUANTITY_OPERATION_TYPE, payload: { workspaceId: intent.workspaceId, intentId: intent.id }, priority: intent.critical ? 'critical' : 'normal',
      jobKey: intent.operationKey, queueName: listingQueueName(accountId), runAt: new Date(Date.now() + delayMs), operationIntentId: intent.id,
      entity: { type: 'listing', id: intent.listingId }, ...(intent.batchId ? { correlationId: intent.batchId } : {}),
    }))
}

export async function executeQuantitySync(job: Job, context: TaskContext): Promise<void> {
  const { db, services, log } = context
  const claim = await claimQuantityIntent(db, job.workspaceId, job.intentId)
  if (claim.kind === 'not_found') throw new NonRetryableError('operation intent not found')
  if (claim.kind === 'closed') {
    log(`quantity: intent ${job.intentId} is ${claim.status}, nothing to do`)
    return
  }
  if (claim.kind === 'leased') throw new Error('operation intent is leased by another attempt')
  const intent = claim.intent
  const lastAttempt = intent.attempts >= LISTING_MAX_ATTEMPTS

  const loaded = await loadQuantityTarget(db, intent.workspaceId, intent.listingId)
  if (!loaded) {
    await settle(db, intent, settlementOf('failed', 'listing_not_found'))
    return
  }
  // H03: with recovery mode on nothing reaches a marketplace; the claim is given back and the job comes again later.
  if (await holdIfRecovery(db, intent, (ms) => scheduleQuantity(db, intent, loaded.account.id, ms), log)) return
  const resolved = (await services.marketplace?.resolve(accountInfoOf(loaded.account))) ?? null
  if (!resolved) return void (await finish(db, intent, loaded, { kind: 'refused', code: 'adapter_unavailable' }, lastAttempt, context))
  const { adapter } = resolved
  const ctx: AccountContext = {
    ...resolved.ctx, ...(context.correlationId ? { requestId: context.correlationId } : {}),
    signal: AbortSignal.any([context.abortSignal, AbortSignal.timeout(LISTING_CALL_TIMEOUT_MS)]),
  }
  return runIntent(context, intent, loaded, adapter, ctx, lastAttempt)
}

async function runIntent(context: TaskContext, intent: ClaimedQuantityIntent, loaded: LoadedQuantityTarget, adapter: MarketplaceAdapter, ctx: AccountContext, lastAttempt: boolean): Promise<void> {
  const { db, log } = context
  const provider = providerOfManifest(adapter.manifest)

  // 3. an earlier attempt may have written: read first (before planning: the plan would see the stale observed quantity)
  if (intent.writeMayHaveStarted) {
    const ref = refOf(loaded.listing)
    if (ref === null) return void (await finish(db, intent, loaded, { kind: 'refused', code: 'not_active' }, lastAttempt, context))
    const read = await callOperation(adapter, 'reconcile.listings', ctx, { refs: [ref] })
    const item = read.ok ? read.value.items[0] : undefined
    if (!read.ok || !item || item.outcome === 'error') {
      const done = await settle(db, intent, settlementOf('uncertain', 'reconcile_failed', { next: 'reconcile' }))
      if (!done.settled) return
      log(`quantity: intent ${intent.id} could not be reconciled yet${lastAttempt ? ', left for the next reconcile run' : ''}`)
      if (!lastAttempt) await scheduleQuantity(db, intent, loaded.account.id, Math.max(RECONCILE_FOLLOW_UP_MS, read.ok || !read.error.retryAfterSeconds ? 0 : await rateLimitDelayMs(db, { workspaceId: intent.workspaceId, accountId: loaded.account.id, code: 'rate_limited', hintSeconds: read.error.retryAfterSeconds })))
      return
    }
    if (item.outcome === 'missing') return void (await finish(db, intent, loaded, { kind: 'adapter_error', code: 'not_found', retryable: false, outcomeUnknown: false }, lastAttempt, context))
    const remote = observationOf(item.listing)
    const judged = judgeUnknownQuantityWrite(intent.quantity, loaded.listing.remoteRevision, remote)
    if (judged === 'applied') return void (await finish(db, intent, loaded, { kind: 'success', remote }, lastAttempt, context))
    await recordRemoteObservation(db, { workspaceId: intent.workspaceId, listingId: intent.listingId, remote })
    if (judged === 'gone') {
      await settle(db, intent, settlementOf('cancelled', 'superseded'))
      log(`quantity: intent ${intent.id} superseded, the listing is no longer active`)
      return
    }
    if (judged === 'changed') {
      const done = await settle(db, intent, settlementOf('failed', 'remote_changed'))
      if (done.settled && intent.generation < MAX_STALE_GENERATIONS) await requestAgain(db, intent)
      log(`quantity: intent ${intent.id} closed, the remote listing changed during an unknown outcome`)
      return
    }
    // not applied: the revision is unchanged, so the same key and revision are safe; the plan below runs against what the remote showed (just recorded)
  }

  // 2. re-plan with fresh data and the adapter's manifest
  const fresh = await loadQuantityTarget(db, intent.workspaceId, intent.listingId)
  if (!fresh) return void (await settle(db, intent, settlementOf('failed', 'listing_not_found')))
  const plan = planQuantitySync(toQuantitySnapshot(fresh.listing, fresh.account, fresh.product, provider))
  if (!plan.ok) {
    if (plan.code === 'already_in_sync') return void (await settleAndLog(context, intent, settlementOf('succeeded', 'already_in_sync')))
    if (plan.code === 'not_active') return void (await settleAndLog(context, intent, settlementOf('cancelled', 'not_active')))
    return void (await finish(db, intent, loaded, { kind: 'refused', code: plan.code }, lastAttempt, context))
  }
  if (plan.action === 'end') {
    // The provider cannot hold 0 and nothing is on hand: the listing is withdrawn instead (the delist path takes over, with its own notification).
    const done = await settle(db, intent, settlementOf('cancelled', 'ended_instead'))
    if (done.settled) await requestListingCommands(db, { workspaceId: intent.workspaceId, command: 'delist', targets: [{ listingId: intent.listingId }], actor: { type: 'worker' }, reason: 'out_of_stock', ...(intent.batchId ? { batchId: intent.batchId } : {}) })
    log(`quantity: intent ${intent.id} ended the listing instead (the provider cannot hold zero)`)
    return
  }
  const expected = fresh.listing.remoteRevision
  if (plan.quantity !== intent.quantity || expected !== intent.expectedRevision) {
    // The stock or the remote revision moved since the request: this intent's key no longer describes the write. Close it and decide again.
    const done = await settle(db, intent, settlementOf('cancelled', 'superseded'))
    if (done.settled) await requestAgain(db, intent)
    log(`quantity: intent ${intent.id} superseded, the target or the remote revision moved`)
    return
  }
  const ref = refOf(fresh.listing)
  if (ref === null || expected === null) return void (await finish(db, intent, loaded, { kind: 'refused', code: 'remote_revision_unknown' }, lastAttempt, context))

  // 4. the write
  // Again at the last moment: recovery mode may have been switched on while this attempt was reading and planning.
  if (await holdIfRecovery(db, intent, (ms) => scheduleQuantity(db, intent, fresh.account.id, ms), log)) return
  const started = await markWriteStarted(db, { id: intent.id, workspaceId: intent.workspaceId, fence: intent.fence })
  if (started === null) {
    log(`quantity: intent ${intent.id} was taken over by another attempt`)
    return
  }
  const fenced = { ...intent, fence: started }
  const result = await callOperation(adapter, QUANTITY_ADAPTER_OPERATION, ctx, { idempotencyKey: intent.operationKey, ref, expectedRemoteRevision: expected, quantity: plan.quantity })
  const outcome: CommandOutcome = result.ok
    ? { kind: 'success', remote: observationOf(result.value.listing) }
    : { kind: 'adapter_error', code: result.error.code, retryable: result.error.retryable, outcomeUnknown: result.error.outcomeUnknown, ...(result.error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: result.error.retryAfterSeconds }) }
  await finish(db, fenced, fresh, outcome, lastAttempt, context, { adapter, ctx, retryAfterSeconds: result.ok ? undefined : result.error.retryAfterSeconds })
}

async function settleAndLog(context: TaskContext, intent: ClaimedQuantityIntent, settlement: QuantitySettlement, remote?: RemoteObservation | null): Promise<void> {
  const done = await settle(context.db, intent, settlement, remote)
  context.log(done.settled ? `quantity: intent ${intent.id} -> ${settlement.intentStatus}${settlement.code ? ` (${settlement.code})` : ''}` : `quantity: intent ${intent.id} was taken over by another attempt; nothing written`)
}

type Extra = { adapter: MarketplaceAdapter; ctx: AccountContext; retryAfterSeconds: number | undefined }

/** Maps the outcome (domain `settleQuantity`), writes it, then does the next step the settlement asks for. */
export async function finish(db: Db, intent: ClaimedQuantityIntent, loaded: LoadedQuantityTarget, outcome: CommandOutcome, lastAttempt: boolean, context: TaskContext, extra?: Extra): Promise<void> {
  const settlement = settleQuantity(outcome, lastAttempt)
  const done = await settle(db, intent, settlement, outcome.kind === 'success' ? outcome.remote : undefined)
  if (!done.settled) {
    context.log(`quantity: intent ${intent.id} was taken over by another attempt; nothing written`)
    return
  }
  context.log(`quantity: intent ${intent.id} -> ${settlement.intentStatus}${settlement.code ? ` (${settlement.code})` : ''}`)
  if (!extra) return
  if (outcome.kind === 'success') await noteProviderAnswered(db, intent.workspaceId, loaded.account.id)
  if (settlement.next === 'retry_later') await scheduleQuantity(db, intent, loaded.account.id, await rateLimitDelayMs(db, { workspaceId: intent.workspaceId, accountId: loaded.account.id, code: outcome.kind === 'adapter_error' ? outcome.code : 'unavailable', hintSeconds: extra.retryAfterSeconds, job: context }))
  else if (settlement.next === 'reconcile' && !lastAttempt) await scheduleQuantity(db, intent, loaded.account.id, RECONCILE_FOLLOW_UP_MS)
  else if (settlement.next === 'read_remote') {
    // The remote moved under us (a stale revision): read it, store what it shows (no drift flag for a quantity), and ask again with the new revision.
    const ref = refOf(loaded.listing)
    if (ref) {
      const read = await callOperation(extra.adapter, 'listing.get', extra.ctx, { ref })
      if (read.ok) {
        await recordRemoteObservation(db, { workspaceId: intent.workspaceId, listingId: intent.listingId, remote: observationOf(read.value) })
        if (intent.generation < MAX_STALE_GENERATIONS) await requestAgain(db, intent)
      }
    }
  }
}

/**
 * RECONCILE one `uncertain` quantity intent that nobody follows up any more (the `listing.reconcile_uncertain` job): read the remote listing and settle.
 * Applied -> succeeded; the listing is gone or not active -> cancelled; the revision moved -> closed and asked again; NOT applied -> back to `pending`
 * with a job at once (the normal handler writes again with the SAME key and revision); unreadable -> stays `uncertain` for the next run.
 */
export async function reconcileUncertainQuantity(context: TaskContext, workspaceId: string, intentId: string): Promise<'settled' | 'requeued' | 'unreadable' | 'skipped'> {
  const { db, services } = context
  const claim = await claimQuantityIntent(db, workspaceId, intentId)
  if (claim.kind !== 'claimed') return 'skipped'
  const intent = claim.intent
  const loaded = await loadQuantityTarget(db, workspaceId, intent.listingId)
  const resolved = loaded ? ((await services.marketplace?.resolve(accountInfoOf(loaded.account))) ?? null) : null
  const ref = loaded ? refOf(loaded.listing) : null
  const leave = async (): Promise<'unreadable'> => {
    await settle(db, intent, settlementOf('uncertain', 'reconcile_failed'))
    return 'unreadable'
  }
  if (!loaded || !resolved || ref === null) return leave()
  const ctx: AccountContext = { ...resolved.ctx, signal: AbortSignal.any([context.abortSignal, AbortSignal.timeout(LISTING_CALL_TIMEOUT_MS)]) }
  const read = await callOperation(resolved.adapter, 'reconcile.listings', ctx, { refs: [ref] })
  const item = read.ok ? read.value.items[0] : undefined
  if (!read.ok || !item || item.outcome === 'error') return leave()
  if (item.outcome === 'missing') {
    await settle(db, intent, settlementOf('failed', 'not_found', { drift: true, remoteGone: true }))
    return 'settled'
  }
  const remote = observationOf(item.listing)
  const judged = judgeUnknownQuantityWrite(intent.quantity, loaded.listing.remoteRevision, remote)
  if (judged === 'applied') {
    await settle(db, intent, settlementOf('succeeded', null), remote)
    return 'settled'
  }
  await recordRemoteObservation(db, { workspaceId, listingId: intent.listingId, remote })
  if (judged === 'gone') {
    await settle(db, intent, settlementOf('cancelled', 'superseded'))
    return 'settled'
  }
  if (judged === 'changed') {
    const done = await settle(db, intent, settlementOf('failed', 'remote_changed'))
    if (done.settled && intent.generation < MAX_STALE_GENERATIONS) await requestAgain(db, intent)
    return 'settled'
  }
  const done = await settle(db, intent, settlementOf('pending', 'reconcile_not_applied', { next: 'retry_later' }))
  if (done.settled) await scheduleQuantity(db, intent, loaded.account.id, 0)
  return 'requeued'
}
