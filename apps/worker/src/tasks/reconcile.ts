// Reconciliation tasks (task S04): `listing.reconcile_account` (one account, see `../reconcile/run.ts`) and the hourly, self-rescheduling
// `listing.reconcile_schedule` that queues one run for every enabled, connected account. The schedule is seeded only where an account can exist
// (gated like the account maintenance, `worker.ts`), so a worker without credential keys keeps an empty queue.
import { enqueueJob, listReconcilableAccounts, reconcileJobKey, reconcileQueueName, RECONCILE_SCHEDULE_JOB_KEY, workspaces, type Db } from '@marketplace/db'
import { reconcileAccount } from '../reconcile/run.ts'
import type { TaskHandler } from './types.ts'

export const RECONCILE_INTERVAL_MS = 60 * 60 * 1000

export const listingReconcileAccount: TaskHandler<'listing.reconcile_account'> = async (payload, context) => {
  await reconcileAccount(payload, context)
}

async function theWorkspaceId(db: Db): Promise<string | null> {
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).limit(1)
  return row?.id ?? null
}

/** Seeds the hourly chain (idempotent: `preserve_run_at` keeps a pending run). False before the owner exists; the caller retries later. */
export async function ensureReconcileScheduled(db: Db, now: Date = new Date()): Promise<boolean> {
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return false
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'listing.reconcile_schedule', payload: {}, jobKey: RECONCILE_SCHEDULE_JOB_KEY, keyMode: 'preserve_run_at', runAt: new Date(now.getTime() + 5 * 60_000) }))
  return true
}

/** Reschedules itself FIRST (a failing run never breaks the chain), then queues one run per account; a run already pending for an account keeps its time. */
export const listingReconcileSchedule: TaskHandler<'listing.reconcile_schedule'> = async (_payload, context) => {
  const { db } = context
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'listing.reconcile_schedule', payload: {}, jobKey: RECONCILE_SCHEDULE_JOB_KEY, keyMode: 'replace', runAt: new Date(Date.now() + RECONCILE_INTERVAL_MS) }))
  const accounts = await listReconcilableAccounts(db, workspaceId)
  for (const account of accounts) {
    await db.transaction((tx) => enqueueJob(tx, {
      workspaceId, task: 'listing.reconcile_account', payload: { workspaceId, accountId: account.id }, jobKey: reconcileJobKey(account.id), keyMode: 'preserve_run_at',
      queueName: reconcileQueueName(account.id), entity: { type: 'marketplace_account', id: account.id },
    }))
  }
  context.log(`reconcile schedule: ${accounts.length} account run(s) queued`)
}
