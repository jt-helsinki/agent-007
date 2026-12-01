// Delisting and quantity sync tasks (task S03): `listing.sync_quantity` (one quantity intent, apps/worker/src/listings/quantity.ts) and the two
// self-rescheduling maintenance chains `listing.sync_pending_quantities` (every 10 minutes) and `listing.reconcile_uncertain` (every 5 minutes).
// Both chains reschedule themselves FIRST so a failing run never breaks them, never queue blind (listings with an open operation are skipped) and
// log counts only. They are seeded at worker start, under the same gate as the account maintenance (a configured credential key: without one no
// account can exist, and a standing job would keep tests that wait for an empty queue from ever seeing one).
import { enqueueJob, findQuantityDrift, findStuckUncertainIntents, requestQuantitySyncs, workspaces, type Db } from '@marketplace/db'
import { QUANTITY_OPERATION_TYPE } from '@marketplace/domain'
import { executeQuantitySync, reconcileUncertainQuantity } from '../listings/quantity.ts'
import { reconcileUncertainCommand, type ReconcileResult } from '../listings/reconcile-uncertain.ts'
import type { TaskHandler } from './types.ts'

export const QUANTITY_SWEEP_INTERVAL_MS = 10 * 60 * 1000
export const QUANTITY_SWEEP_JOB_KEY = 'listing-quantity-sweep'
export const RECONCILE_UNCERTAIN_INTERVAL_MS = 5 * 60 * 1000
export const RECONCILE_UNCERTAIN_JOB_KEY = 'listing-reconcile-uncertain'
/** Intents per reconcile run and listings per sweep run (the next run continues). */
export const RECONCILE_BATCH = 25
export const SWEEP_BATCH = 200

export const listingSyncQuantity: TaskHandler<'listing.sync_quantity'> = (payload, context) => executeQuantitySync(payload, context)

async function theWorkspaceId(db: Db): Promise<string | null> {
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).limit(1)
  return row?.id ?? null
}

/** Seeds both chains (idempotent: `preserve_run_at` keeps a pending run). False before the owner exists; the caller retries later. */
export async function ensureListingMaintenanceScheduled(db: Db, now: Date = new Date()): Promise<boolean> {
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return false
  await db.transaction(async (tx) => {
    await enqueueJob(tx, { workspaceId, task: 'listing.sync_pending_quantities', payload: {}, jobKey: QUANTITY_SWEEP_JOB_KEY, keyMode: 'preserve_run_at', runAt: new Date(now.getTime() + 120_000) })
    await enqueueJob(tx, { workspaceId, task: 'listing.reconcile_uncertain', payload: {}, jobKey: RECONCILE_UNCERTAIN_JOB_KEY, keyMode: 'preserve_run_at', runAt: new Date(now.getTime() + 150_000) })
  })
  return true
}

/**
 * Finds the active listings whose observed quantity differs from the available stock and asks for a quantity sync for each (the request decides again under
 * the listing lock: a listing with an operation in flight, a drifted one or a provider without inventory update is refused). A standing refusal of an earlier
 * intent is not reopened. Never calls an adapter itself.
 */
export const listingSyncPendingQuantities: TaskHandler<'listing.sync_pending_quantities'> = async (_payload, context) => {
  const { db } = context
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'listing.sync_pending_quantities', payload: {}, jobKey: QUANTITY_SWEEP_JOB_KEY, keyMode: 'replace', runAt: new Date(Date.now() + QUANTITY_SWEEP_INTERVAL_MS) }))
  const ids = await findQuantityDrift(db, workspaceId, SWEEP_BATCH)
  const results = await requestQuantitySyncs(db, { workspaceId, listingIds: ids, actor: { type: 'system' } })
  const count = (decision: string) => results.filter((r) => r.decision === decision).length
  context.log(`quantity sweep: ${ids.length} listing(s) differ, ${count('queued')} queued, ${count('ended')} ended, ${count('already_requested')} already requested, ${count('refused')} refused`)
}

/** Reads and settles the intents stuck `uncertain` (listing commands and quantity syncs). One failing intent never stops the others. */
export const listingReconcileUncertain: TaskHandler<'listing.reconcile_uncertain'> = async (_payload, context) => {
  const { db } = context
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'listing.reconcile_uncertain', payload: {}, jobKey: RECONCILE_UNCERTAIN_JOB_KEY, keyMode: 'replace', runAt: new Date(Date.now() + RECONCILE_UNCERTAIN_INTERVAL_MS) }))
  const stuck = await findStuckUncertainIntents(db, workspaceId, RECONCILE_BATCH)
  const tally: Record<ReconcileResult | 'failed', number> = { settled: 0, requeued: 0, unreadable: 0, skipped: 0, needs_owner: 0, failed: 0 }
  for (const item of stuck) {
    if (context.abortSignal.aborted) break
    try {
      const outcome = item.operationType === QUANTITY_OPERATION_TYPE
        ? await reconcileUncertainQuantity(context, workspaceId, item.id)
        : await reconcileUncertainCommand(context, { workspaceId, intentId: item.id, listingId: item.listingId, operationType: item.operationType })
      tally[outcome] += 1
    } catch {
      tally.failed += 1
    }
  }
  context.log(`reconcile uncertain: ${stuck.length} intent(s), ${tally.settled} settled, ${tally.requeued} requeued, ${tally.unreadable} unreadable, ${tally.needs_owner} need the owner, ${tally.skipped} skipped, ${tally.failed} failed`)
}
