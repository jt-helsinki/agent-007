// Order ingestion tasks (task S01): `orders.poll_account` (one account, queue `orders:<accountId>`) and the self-rescheduling `orders.schedule`. The poll
// itself and the cursor rules are in ../orders/poll.ts. Handlers are idempotent (the cursor lease makes a second concurrent run a no-op, ingestion is
// idempotent per order version). Fixed words and counts in the log: no title, buyer detail or provider text.
import { eq, and, isNotNull } from 'drizzle-orm'
import { enqueueJob, marketplaceAccounts, settings, workspaces, type Db } from '@marketplace/db'
import { pollIntervalSeconds } from '@marketplace/domain'
import { createAccountAdapterResolver } from '../accounts/resolver.ts'
import { nowOf } from '../accounts/runtime.ts'
import { alertStaleSync } from '../reliability/stale-sync.ts'
import { limitCodeOf, noteDeferred } from '../reliability/rate-limit.ts'
import { pollAccountOrders } from '../orders/poll.ts'
import type { ListingAdapterResolver } from '../listings/resolver.ts'
import type { TaskContext, TaskHandler } from './types.ts'

export const ORDERS_SCHEDULE_JOB_KEY = 'orders-schedule'
/** Internal settings key (`{ intervalSeconds }`, 30 to 3600, default 120): the owner-tunable poll interval. Hide it from generic settings listings like `telegram.*`. */
export const ORDERS_POLL_SETTING_KEY = 'orders.poll'
export const ordersQueueName = (accountId: string): string => `orders:${accountId}`
const pollJobKey = (accountId: string): string => `orders-poll:${accountId}`

/** The M03 resolver (`services.marketplace` in the worker process; tests may inject their own), else one built from the account services. */
function resolverOf(context: TaskContext): ListingAdapterResolver | null {
  if (context.services.marketplace) return context.services.marketplace
  const accounts = context.services.accounts
  return accounts ? createAccountAdapterResolver({ ...accounts, db: context.db }) : null
}

const enqueuePoll = (db: Db, workspaceId: string, accountId: string, runAt: Date | undefined, keyMode: 'replace' | 'preserve_run_at') =>
  db.transaction((tx) => enqueueJob(tx, {
    workspaceId, task: 'orders.poll_account', payload: { workspaceId, accountId }, queueName: ordersQueueName(accountId), jobKey: pollJobKey(accountId), keyMode,
    ...(runAt ? { runAt } : {}), entity: { type: 'marketplace_account', id: accountId },
  }))

/** Queues one poll of an account now (the recovery `fetch` step; the same job key as the schedule, so it never doubles a pending poll). */
export const requestOrdersPoll = async (db: Db, workspaceId: string, accountId: string): Promise<void> => {
  await enqueuePoll(db, workspaceId, accountId, undefined, 'replace')
}

export const ordersPollAccount: TaskHandler<'orders.poll_account'> = async ({ workspaceId, accountId }, context) => {
  const now = context.services.accounts ? () => nowOf(context.services.accounts!) : undefined
  const outcome = await pollAccountOrders({ db: context.db, resolver: resolverOf(context), ...(now ? { now } : {}) }, { workspaceId, accountId, correlationId: context.correlationId, signal: context.abortSignal })
  const counts = 'pages' in outcome ? ` ${outcome.pages} page(s), ${outcome.orders} order(s): ${outcome.ingested} new or changed, ${outcome.duplicates} repeated, ${outcome.stale} stale, ${outcome.quarantined} quarantined, ${outcome.rematched} re-matched` : ''
  context.log(`orders poll: ${outcome.kind}${'code' in outcome ? ` ${outcome.code}` : ''}${counts}`)
  switch (outcome.kind) {
    // More pages than one run reads: the next run continues from the stored cursor, now.
    case 'continues':
      await enqueuePoll(context.db, workspaceId, accountId, undefined, 'replace')
      return
    // Rate limit or outage with a hint: a fresh job at that time (the attempt is not spent); the cursor did not move.
    case 'retry_later': {
      const at = new Date((context.services.accounts ? nowOf(context.services.accounts) : new Date()).getTime() + outcome.seconds * 1000)
      await enqueuePoll(context.db, workspaceId, accountId, at, 'replace')
      // The retry ledger (S06): the attempt was not spent; `sync_waiting` = the account was still inside an earlier wait and the provider was not called.
      await noteDeferred(context.db, context, outcome.waiting ? 'sync_waiting' : limitCodeOf(outcome.code), at)
      return
    }
    case 'failed':
      throw new Error(`orders poll: ${outcome.code}`)
    default:
      return
  }
}

async function theWorkspaceId(db: Db): Promise<string | null> {
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).limit(1)
  return row?.id ?? null
}

async function readInterval(db: Db, workspaceId: string): Promise<number> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, ORDERS_POLL_SETTING_KEY)))
  return pollIntervalSeconds(row?.value)
}

/** Seeds the schedule chain (idempotent: `preserve_run_at` keeps a pending run). False before the owner exists; the caller retries later. */
export async function ensureOrdersScheduled(db: Db, now: Date = new Date()): Promise<boolean> {
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return false
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'orders.schedule', payload: {}, jobKey: ORDERS_SCHEDULE_JOB_KEY, keyMode: 'preserve_run_at', runAt: new Date(now.getTime() + 45_000) }))
  return true
}

/**
 * Every poll interval: queues one poll per enabled, connected account whose provider can list orders (and that is not waiting for a reconnect).
 * Reschedules itself FIRST so a failing run never breaks the chain. `preserve_run_at` keeps a poll that is already waiting (for example a rate-limit
 * delay) at its time.
 */
export const ordersSchedule: TaskHandler<'orders.schedule'> = async (_payload, context) => {
  const { db } = context
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return
  const now = context.services.accounts ? nowOf(context.services.accounts) : new Date()
  const interval = await readInterval(db, workspaceId)
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'orders.schedule', payload: {}, jobKey: ORDERS_SCHEDULE_JOB_KEY, keyMode: 'replace', runAt: new Date(now.getTime() + interval * 1000) }))
  const catalog = context.services.accounts?.catalog
  const rows = await db.select({ id: marketplaceAccounts.id, providerKey: marketplaceAccounts.providerKey, health: marketplaceAccounts.health }).from(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.workspaceId, workspaceId), eq(marketplaceAccounts.enabled, true), isNotNull(marketplaceAccounts.credentialRef)))
  let queued = 0
  let skipped = 0
  for (const a of rows) {
    const manifest = catalog?.get(a.providerKey)?.manifest
    if (a.health === 'reauth_required' || !manifest || !manifest.operations.includes('orders.list') || manifest.orders.polling !== true) {
      skipped += 1
      continue
    }
    await enqueuePoll(db, workspaceId, a.id, undefined, 'preserve_run_at')
    queued += 1
  }
  context.log(`orders schedule: ${queued} poll(s) queued, ${skipped} account(s) skipped (every ${interval} s)`)
  // N12 (task S06): the stale-sync alert rides on the schedule. Best effort: a failing check must never stop the polls or the chain.
  try {
    const stale = await alertStaleSync(db, workspaceId, now, interval * 1000)
    if (stale.stale > 0 || stale.providerDelayed > 0) context.log(`sync health: ${stale.stale} stale, ${stale.alertsCreated} new alert(s), ${stale.providerDelayed} provider-delayed`)
  } catch {
    context.log('sync health: the stale check failed; it runs again at the next interval')
  }
}
