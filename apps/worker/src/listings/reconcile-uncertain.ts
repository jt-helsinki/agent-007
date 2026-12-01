// Reconcile an intent stuck `uncertain` (task S03): M05 leaves an unknown outcome `uncertain`, follows up a few times (`RECONCILE_FOLLOW_UP_MS`) and then
// gives up after `LISTING_MAX_ATTEMPTS` claims. The `listing.reconcile_uncertain` job (apps/worker/src/tasks/listing-maintenance.ts) picks those up:
// it READS the remote listing (`reconcile.listings` through `callOperation`), judges it (`judgeUnknownWrite`) and settles:
//   applied      -> succeeded, through the normal settlement (so an applied publish of a product that sold meanwhile is withdrawn at once);
//   not applied  -> back to `pending` and a job now: the normal handler re-plans with fresh data (a publish after a sale is refused there) and, if the
//                   write is still wanted, repeats it with the SAME idempotency key;
//   changed      -> without native idempotency: refused `remote_changed_unknown_outcome` and the listing is flagged as drifted (never overwritten);
//                   with it: like `not applied` (the provider answers a repeated key with the first outcome);
//   missing      -> a delist is done (nothing to withdraw), anything else fails `not_found` and flags drift;
//   unreadable   -> stays `uncertain`, the next run tries again.
// A CREATE has no remote id to read: a provider with native idempotency gets the normal handler (it replays the key), one without is NEVER retried
// blindly and stays `uncertain` for the owner and the orphan reconciliation of S04. Ids and fixed codes only in the log.
import { claimListingIntent, loadCommandTarget, recordRemoteObservation } from '@marketplace/db'
import { LISTING_COMMAND_TYPES, judgeUnknownWrite, type ListingCommand, type Settlement } from '@marketplace/domain'
import { callOperation, type AccountContext } from '@marketplace/integrations'
import type { TaskContext } from '../tasks/types.ts'
import { LISTING_CALL_TIMEOUT_MS, observationOf, refOf, schedule, settle, settleOutcome } from './execute.ts'
import type { AccountInfo } from './resolver.ts'

export type ReconcileResult = 'settled' | 'requeued' | 'unreadable' | 'skipped' | 'needs_owner'

const COMMAND_OF_TYPE = new Map<string, ListingCommand>(Object.entries(LISTING_COMMAND_TYPES).map(([command, type]) => [type, command as ListingCommand]))
const stayUncertain = (code: string): Settlement => ({ intentStatus: 'uncertain', code, next: 'reconcile', listing: { operationState: null, desired: 'keep', observedState: 'unknown', drift: null, lastError: null } })
const backToPending: Settlement = { intentStatus: 'pending', code: 'reconcile_not_applied', next: 'retry_later', listing: { operationState: null, desired: 'keep', observedState: null, drift: null, lastError: null } }

export async function reconcileUncertainCommand(context: TaskContext, input: { workspaceId: string; intentId: string; listingId: string; operationType: string }): Promise<ReconcileResult> {
  const { db, services } = context
  const { workspaceId } = input
  const command = COMMAND_OF_TYPE.get(input.operationType)
  if (!command) return 'skipped'
  const peek = await loadCommandTarget(db, { workspaceId, listingId: input.listingId, command: 'delist' })
  if (!peek) return 'skipped'
  const resolved = (await services.marketplace?.resolve({
    id: peek.account.id, workspaceId: peek.account.workspaceId, providerKey: peek.account.providerKey, externalAccountId: peek.account.externalAccountId, region: peek.account.region,
    environment: peek.account.environment as AccountInfo['environment'], credentialRef: peek.account.credentialRef,
  })) ?? null
  if (!resolved) return 'skipped'
  const { adapter } = resolved
  const native = adapter.manifest.listing.nativeIdempotency
  const hasRef = refOf(peek) !== null
  if (!hasRef && !native) return 'needs_owner' // a create that cannot be read back and cannot be replayed by key: never retried blindly

  const claim = await claimListingIntent(db, workspaceId, input.intentId)
  if (claim.kind !== 'claimed') return 'skipped'
  const intent = claim.intent
  const loaded = await loadCommandTarget(db, { workspaceId, listingId: intent.listingId, command: intent.command, ...(intent.revisionId ? { revisionId: intent.revisionId } : {}) })
  if (!loaded) {
    await settle(db, intent, { intentStatus: 'failed', code: 'listing_not_found', next: 'none', listing: { operationState: null, desired: 'keep', observedState: null, drift: null, lastError: null } })
    return 'settled'
  }
  if (!hasRef) {
    // native idempotency: the normal handler replays the create with its key (that IS the provider's reconcile)
    await settle(db, intent, stayUncertain('reconcile_failed'))
    await schedule(db, intent, loaded, 0)
    return 'requeued'
  }

  const ctx: AccountContext = { ...resolved.ctx, signal: AbortSignal.any([context.abortSignal, AbortSignal.timeout(LISTING_CALL_TIMEOUT_MS)]) }
  const read = await callOperation(adapter, 'reconcile.listings', ctx, { refs: [refOf(loaded)!] })
  const item = read.ok ? read.value.items[0] : undefined
  if (!read.ok || !item || item.outcome === 'error') {
    await settle(db, intent, stayUncertain('reconcile_failed'))
    return 'unreadable'
  }
  if (item.outcome === 'missing') {
    await settleOutcome(db, intent, { kind: 'adapter_error', code: 'not_found', retryable: false, outcomeUnknown: false }, true, context)
    return 'settled'
  }
  const remote = observationOf(item.listing)
  const judged = judgeUnknownWrite(intent.command, loaded.listing.remoteRevision, remote)
  if (judged === 'applied') {
    await settleOutcome(db, intent, { kind: 'success', remote }, true, context)
    return 'settled'
  }
  if (judged === 'changed' && !native) {
    await recordRemoteObservation(db, { workspaceId, listingId: intent.listingId, remote, drift: true })
    await settleOutcome(db, intent, { kind: 'refused', code: 'remote_changed_unknown_outcome' }, true, context)
    return 'settled'
  }
  await recordRemoteObservation(db, { workspaceId, listingId: intent.listingId, remote })
  const done = await settle(db, intent, backToPending)
  if (done.settled) await schedule(db, intent, loaded, 0)
  return 'requeued'
}

