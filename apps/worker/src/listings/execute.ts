// Listing commands in the worker (task M05): `listing.publish`, `listing.update`, `listing.delist`. One job carries out ONE operation intent (one
// command on one listing of one account). Every adapter call goes through `callOperation` (capability gate, shape checks, no throwing); the adapter
// comes from the `ListingAdapterResolver` (M03 fills it for real; tests use the M02 mock). No network of its own, no secret read here.
//
// AT-LEAST-ONCE, so every step is safe to repeat:
//  1. CLAIM the intent (lease). `succeeded`, `failed` and `cancelled` are closed: a redelivered job ends here. A live lease by another attempt waits (retry).
//  2. RE-PLAN with fresh data (`planListingCommand`: stock, approval, account, state). A refusal here is final for this intent and nothing is called.
//  3. If an earlier attempt may have written without learning the outcome (`writeMayHaveStarted`: a timeout after the write, a crash, an expired lease),
//     READ the remote state first (`reconcile.listings`) and judge it (`judgeUnknownWrite`): already applied -> settle as success without writing;
//     otherwise repeat the write with the SAME idempotency key (the intent's operation key), so the provider cannot act twice. A create has no remote id to read:
//     a provider with native idempotency replays the key (that IS its reconcile); one without is left `uncertain` for the owner (it can never be retried blindly).
//  4. WRITE with `expectedRemoteRevision` (the revision we last observed): a mismatch is `stale_revision`, never overwritten; the remote state is re-read and the
//     listing flagged as drifted.
//  5. SETTLE in one transaction (`settleListingIntent`, conditional on the claim): intent, listing dimensions, remote ids, product status, audit, and, if the
//     last unit sold while a publish was in flight, the delist that withdraws it at once.
// Rate limits and outages re-schedule the job at the provider's hint (bounded); an unknown outcome schedules a follow-up that reconciles. After
// `LISTING_MAX_ATTEMPTS` claims a still-failing intent is failed (retryable errors) or left `uncertain` (unknown outcome) for the owner.
// Logs and errors carry ids and fixed codes only: never a title, a description, a token, an e-mail or a provider message.
import {
  NonRetryableError, claimListingIntent, enqueueJob, listingQueueName, loadCommandTarget, markWriteStarted, readDraftMedia, recordRemoteObservation, settleListingIntent,
  type ClaimedIntent, type Db, type LoadedTarget, type TaskName,
} from '@marketplace/db'
import {
  LISTING_COMMAND_TYPES, delistBackoffMs, judgeUnknownWrite, planListingCommand, settleCommand,
  type CommandOutcome, type CommandSnapshot, type ListingCommand, type RemoteObservation, type Settlement,
} from '@marketplace/domain'
import { callOperation, type AccountContext, type MarketplaceAdapter, type RemoteListing } from '@marketplace/integrations'
import { holdIfRecovery } from '../recovery/hold.ts'
import { noteProviderAnswered, rateLimitDelayMs } from '../reliability/rate-limit.ts'
import type { TaskContext } from '../tasks/types.ts'
import { buildDraft, draftToPatch, requiredFieldsOfManifest } from './draft.ts'
import type { AccountInfo } from './resolver.ts'

export const LISTING_MAX_ATTEMPTS = 6
export const LISTING_CALL_TIMEOUT_MS = 60_000
export const RECONCILE_FOLLOW_UP_MS = 30_000

export const observationOf = (l: RemoteListing): RemoteObservation => ({
  state: l.state, remoteRevision: l.remoteRevision, listingId: l.ref.listingId, offerId: l.ref.offerId, quantity: l.quantity, url: l.url, publishedAt: l.publishedAt,
})

type Job = { workspaceId: string; intentId: string }

export async function executeListingCommand(job: Job, context: TaskContext): Promise<void> {
  const { db, services, log } = context
  const claim = await claimListingIntent(db, job.workspaceId, job.intentId)
  if (claim.kind === 'not_found') throw new NonRetryableError('operation intent not found')
  if (claim.kind === 'closed') {
    log(`listing: intent ${job.intentId} is ${claim.status}, nothing to do`)
    return
  }
  if (claim.kind === 'leased') throw new Error('operation intent is leased by another attempt')
  const intent = claim.intent
  const lastAttempt = intent.attempts >= LISTING_MAX_ATTEMPTS

  const loaded = await loadCommandTarget(db, { workspaceId: intent.workspaceId, listingId: intent.listingId, command: intent.command, ...(intent.revisionId ? { revisionId: intent.revisionId } : {}) })
  if (!loaded) {
    await settle(db, intent, { intentStatus: 'failed', code: 'listing_not_found', next: 'none', listing: { operationState: null, desired: 'keep', observedState: null, drift: null, lastError: null } })
    return
  }
  // H03: with recovery mode on nothing reaches a marketplace; the claim is given back and the job comes again later.
  if (await holdIfRecovery(db, intent, (ms) => schedule(db, intent, loaded, ms), log)) return
  const account = loaded.account
  const info: AccountInfo = {
    id: account.id, workspaceId: account.workspaceId, providerKey: account.providerKey, externalAccountId: account.externalAccountId, region: account.region,
    environment: account.environment as AccountInfo['environment'], credentialRef: account.credentialRef,
  }
  const resolved = (await services.marketplace?.resolve(info)) ?? null
  if (!resolved) return void (await settleOutcome(db, intent, { kind: 'refused', code: 'adapter_unavailable' }, lastAttempt, context))
  const { adapter } = resolved
  const ctx: AccountContext = {
    ...resolved.ctx, ...(context.correlationId ? { requestId: context.correlationId } : {}),
    signal: AbortSignal.any([context.abortSignal, AbortSignal.timeout(LISTING_CALL_TIMEOUT_MS)]),
  }
  const requiredFields = requiredFieldsOfManifest(adapter.manifest)
  let snapshot: CommandSnapshot = { ...loaded.snapshot, account: { ...loaded.snapshot.account, requiredFields } }
  let fence = intent.fence
  let remoteBefore: RemoteObservation | null = null

  // 3. an earlier attempt may have written: read first
  if (intent.writeMayHaveStarted) {
    const ref = refOf(loaded)
    if (ref === null) {
      // A create has no remote id to read. Native idempotency: repeating the SAME key is the provider's own reconcile.
      if (!adapter.manifest.listing.nativeIdempotency) {
        await settle(db, intent, { intentStatus: 'uncertain', code: 'reconcile_required', next: 'none', listing: { operationState: null, desired: 'keep', observedState: 'unknown', drift: null, lastError: null } })
        log(`listing: intent ${intent.id} outcome unknown and the provider cannot be asked by key: left for the owner`)
        return
      }
      // Planning below must not trip over the `unknown` state the uncertain outcome left: a create has no remote state.
      snapshot = { ...snapshot, listing: { ...snapshot.listing, observedState: 'inactive' } }
    } else {
      const read = await callOperation(adapter, 'reconcile.listings', ctx, { refs: [ref] })
      const item = read.ok ? read.value.items[0] : undefined
      if (!read.ok || !item || item.outcome === 'error') {
        await followUpOrStop(db, intent, loaded, lastAttempt, RECONCILE_FOLLOW_UP_MS, read.ok ? undefined : read.error.retryAfterSeconds, context)
        return
      }
      if (item.outcome === 'missing') return void (await settleOutcome(db, intent, { kind: 'adapter_error', code: 'not_found', retryable: false, outcomeUnknown: false }, lastAttempt, context))
      remoteBefore = observationOf(item.listing)
      const judged = judgeUnknownWrite(intent.command, loaded.listing.remoteRevision, remoteBefore)
      if (judged === 'applied') return void (await settleOutcome(db, intent, { kind: 'success', remote: remoteBefore }, lastAttempt, context))
      if (judged === 'changed' && !adapter.manifest.listing.nativeIdempotency) {
        await recordRemoteObservation(db, { workspaceId: intent.workspaceId, listingId: intent.listingId, remote: remoteBefore, drift: true })
        return void (await settleOutcome(db, intent, { kind: 'refused', code: 'remote_changed_unknown_outcome' }, lastAttempt, context))
      }
      if (judged === 'not_applied') await recordRemoteObservation(db, { workspaceId: intent.workspaceId, listingId: intent.listingId, remote: remoteBefore })
      // plan against what the remote showed, not against the `unknown` the uncertain outcome left
      snapshot = { ...snapshot, listing: { ...snapshot.listing, observedState: remoteBefore.state } }
    }
  }

  // 2. re-plan with fresh data
  const plan = planListingCommand(intent.command, snapshot)
  if (!plan.ok) {
    // S03: a delist whose listing is already ended or sold has nothing to withdraw: that is a confirmed withdrawal, not a failure that would revert the desired state.
    if (intent.command === 'delist' && plan.blocks[0]?.code === 'not_active' && (loaded.listing.observedState === 'inactive' || loaded.listing.observedState === 'sold')) {
      return void (await settleOutcome(db, intent, { kind: 'adapter_error', code: 'not_found', retryable: false, outcomeUnknown: false }, lastAttempt, context))
    }
    // S03: a create whose outcome is unknown and cannot be read back (no remote id) may exist remotely: whatever refuses it now (a sale emptied the stock), flag the listing for the reconciliation.
    const mayExist = intent.command !== 'delist' && intent.writeMayHaveStarted && refOf(loaded) === null
    return void (await settleOutcome(db, intent, { kind: 'refused', code: plan.blocks[0]?.code ?? 'refused', ...(mayExist ? { flagDrift: true } : {}) }, lastAttempt, context))
  }

  // 4. the write
  const key = intent.operationKey
  const expected = loaded.listing.remoteRevision
  const remoteRef = refOf(loaded)
  let call: () => Promise<{ ok: true; listing: RemoteListing } | { ok: false; error: { code: string; retryable: boolean; outcomeUnknown: boolean; retryAfterSeconds?: number | undefined } }>
  if (plan.action === 'create' || plan.action === 'update') {
    const revision = snapshot.revision
    if (!revision) return void (await settleOutcome(db, intent, { kind: 'refused', code: 'no_revision' }, lastAttempt, context))
    const ids = revision.payload.images.map((i) => i.id)
    const media = await readDraftMedia(db, intent.workspaceId, loaded.product.id, ids)
    const built = buildDraft({ productId: loaded.product.id, sku: loaded.product.sku, payload: revision.payload, manifest: adapter.manifest, available: snapshot.product.available, media })
    if (!built.ok) return void (await settleOutcome(db, intent, { kind: 'refused', code: built.code }, lastAttempt, context))
    if (plan.action === 'create') call = async () => unwrap(await callOperation(adapter, 'listing.create', ctx, { idempotencyKey: key, draft: built.draft, publish: true }))
    else {
      if (remoteRef === null || expected === null) return void (await settleOutcome(db, intent, { kind: 'refused', code: 'remote_revision_unknown' }, lastAttempt, context))
      call = async () => unwrap(await callOperation(adapter, 'listing.update', ctx, { idempotencyKey: key, ref: remoteRef, expectedRemoteRevision: expected, patch: draftToPatch(built.draft) }))
    }
  } else {
    if (remoteRef === null || expected === null) return void (await settleOutcome(db, intent, { kind: 'refused', code: 'remote_revision_unknown' }, lastAttempt, context))
    if (plan.action === 'relist') call = async () => unwrap(await callOperation(adapter, 'listing.relist', ctx, { idempotencyKey: key, ref: remoteRef, expectedRemoteRevision: expected }))
    else call = async () => unwrap(await callOperation(adapter, 'listing.end', ctx, { idempotencyKey: key, ref: remoteRef, expectedRemoteRevision: expected, reason: intent.reason ?? 'owner_request' }))
  }

  // Again at the last moment: recovery mode may have been switched on while this attempt was reading and planning.
  if (await holdIfRecovery(db, { ...intent, fence }, (ms) => schedule(db, intent, loaded, ms), log)) return
  const started = await markWriteStarted(db, { id: intent.id, workspaceId: intent.workspaceId, fence })
  if (started === null) {
    log(`listing: intent ${intent.id} was taken over by another attempt`)
    return
  }
  fence = started
  const result = await call()
  const outcome: CommandOutcome = result.ok
    ? { kind: 'success', remote: observationOf(result.listing) }
    : { kind: 'adapter_error', code: result.error.code, retryable: result.error.retryable, outcomeUnknown: result.error.outcomeUnknown, ...(result.error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: result.error.retryAfterSeconds }) }
  await settleOutcome(db, { ...intent, fence }, outcome, lastAttempt, context, { loaded, adapter, ctx, retryAfterSeconds: result.ok ? undefined : result.error.retryAfterSeconds })
}

export const refOf = (loaded: LoadedTarget): { listingId: string; offerId: string | null } | null =>
  loaded.listing.externalListingId === null ? null : { listingId: loaded.listing.externalListingId, offerId: loaded.listing.externalOfferId }

function unwrap(r: Awaited<ReturnType<typeof callOperation<'listing.create'>>>) {
  return r.ok ? ({ ok: true, listing: r.value.listing } as const) : ({ ok: false, error: r.error } as const)
}

export const settle = (db: Db, intent: ClaimedIntent, settlement: Settlement, remote?: RemoteObservation | null) =>
  settleListingIntent(db, { intent, settlement, ...(remote === undefined ? {} : { remote }) })

export type Extra = { loaded: LoadedTarget; adapter: MarketplaceAdapter; ctx: AccountContext; retryAfterSeconds: number | undefined }

/** Maps the outcome (domain `settleCommand`), writes it, then does the next step the settlement asks for. */
export async function settleOutcome(db: Db, intent: ClaimedIntent, outcome: CommandOutcome, lastAttempt: boolean, context: TaskContext, extra?: Extra): Promise<void> {
  const final = lastAttempt
  // An unknown outcome on the last attempt stays `uncertain` (never failed: a failed intent would let a blind retry through) and gets no follow-up.
  const settlement = settleCommand(intent.command, outcome, final)
  const done = await settleListingIntent(db, { intent, settlement, ...(outcome.kind === 'success' ? { remote: outcome.remote } : {}) })
  if (!done.settled) {
    context.log(`listing: intent ${intent.id} was taken over by another attempt; nothing written`)
    return
  }
  context.log(`listing: ${intent.command} intent ${intent.id} -> ${settlement.intentStatus}${settlement.code ? ` (${settlement.code})` : ''}`)
  if (!extra) return
  if (outcome.kind === 'success') await noteProviderAnswered(db, intent.workspaceId, extra.loaded.account.id)
  if (settlement.next === 'retry_later') {
    // A delist (the remedy for an oversell) never gives up: beyond the normal budget it only slows down (`delistBackoffMs`).
    const hint = await rateLimitDelayMs(db, { workspaceId: intent.workspaceId, accountId: extra.loaded.account.id, code: outcome.kind === 'adapter_error' ? outcome.code : 'unavailable', hintSeconds: extra.retryAfterSeconds, job: context })
    await schedule(db, intent, extra.loaded, intent.command === 'delist' ? delistBackoffMs(intent.attempts, LISTING_MAX_ATTEMPTS, hint) : hint)
  }
  else if (settlement.next === 'reconcile' && !final) await schedule(db, intent, extra.loaded, RECONCILE_FOLLOW_UP_MS)
  else if (settlement.next === 'read_remote') {
    const ref = refOf(extra.loaded)
    if (ref) {
      const read = await callOperation(extra.adapter, 'listing.get', extra.ctx, { ref })
      if (read.ok) await recordRemoteObservation(db, { workspaceId: intent.workspaceId, listingId: intent.listingId, remote: observationOf(read.value), drift: true })
      // A delist that was refused as stale stays pending: run it again now, with the revision just read (a read that failed leaves the retry to the job's own backoff).
      if (settlement.intentStatus === 'pending') await schedule(db, intent, extra.loaded, read.ok ? 0 : RECONCILE_FOLLOW_UP_MS)
    }
  }
}

/** The read of a reconcile failed or was not conclusive: stay `uncertain` and come back, or stop for the owner after the last attempt. */
async function followUpOrStop(db: Db, intent: ClaimedIntent, loaded: LoadedTarget, lastAttempt: boolean, delayMs: number, retryAfterSeconds: number | undefined, context: TaskContext): Promise<void> {
  const done = await settle(db, intent, { intentStatus: 'uncertain', code: 'reconcile_failed', next: 'reconcile', listing: { operationState: null, desired: 'keep', observedState: 'unknown', drift: null, lastError: null } })
  if (!done.settled) return
  context.log(`listing: intent ${intent.id} could not be reconciled yet${lastAttempt ? ', left for the owner' : ''}`)
  if (!lastAttempt) await schedule(db, intent, loaded, Math.max(delayMs, retryAfterSeconds ? await rateLimitDelayMs(db, { workspaceId: intent.workspaceId, accountId: loaded.account.id, code: 'rate_limited', hintSeconds: retryAfterSeconds }) : 0))
}

/** A follow-up job for the same intent at a later time (same job key: at most one pending job per intent). */
export async function schedule(db: Db, intent: ClaimedIntent, loaded: LoadedTarget, delayMs: number): Promise<void> {
  const task = LISTING_COMMAND_TYPES[intent.command satisfies ListingCommand] as TaskName & `listing.${ListingCommand}`
  await db.transaction((tx) =>
    enqueueJob(tx, {
      workspaceId: intent.workspaceId, task, payload: { workspaceId: intent.workspaceId, intentId: intent.id }, priority: intent.command === 'delist' ? 'critical' : 'normal',
      jobKey: intent.operationKey, queueName: listingQueueName(loaded.account.id), runAt: new Date(Date.now() + delayMs), operationIntentId: intent.id,
      entity: { type: 'listing', id: intent.listingId }, ...(intent.batchId ? { correlationId: intent.batchId } : {}),
    }))
}
