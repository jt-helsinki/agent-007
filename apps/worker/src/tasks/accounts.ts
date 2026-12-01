// Account tasks (task M03): `account.refresh_credential`, `account.check_health` and the self-rescheduling `account.maintenance`. Details and the
// outcomes: apps/worker/src/accounts/. Handlers are idempotent (a repeat finds nothing to do or takes the claim lease). No token, key, reference or
// provider text is logged: fixed words and counts only.
import {
  enqueueJob, listConnectedAccounts, listingQueueName, purgeExpiredOAuthAttempts, purgeOrphanCredentials, pruneRetryEvents, recordAudit, workspaces, type Db,
} from '@marketplace/db'
import { needsRefresh } from '@marketplace/domain'
import { checkAccountHealthNow } from '../accounts/health.ts'
import { refreshAccountCredential } from '../accounts/refresh.ts'
import { nowOf, type AccountRuntime } from '../accounts/runtime.ts'
import type { TaskContext, TaskHandler } from './types.ts'

export const MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000
export const MAINTENANCE_JOB_KEY = 'account-maintenance'
/** Blobs and attempts younger than this may belong to a flow still in progress. */
export const ORPHAN_MIN_AGE_MS = 60 * 60 * 1000

const runtimeOf = (context: TaskContext): AccountRuntime => {
  const accounts = context.services.accounts
  if (!accounts) throw new Error('account services are not configured')
  return { ...accounts, db: context.db }
}

export const accountRefreshCredential: TaskHandler<'account.refresh_credential'> = async ({ workspaceId, accountId }, context) => {
  const outcome = await refreshAccountCredential(runtimeOf(context), { workspaceId, accountId, force: true, correlationId: context.correlationId, signal: context.abortSignal })
  context.log(`account refresh: ${outcome}`)
  // A refused refresh is final (the account is marked `reauth_required`; the owner reconnects). Only an outage retries, with the job's bounded backoff.
  if (outcome === 'transient_failure' || outcome === 'vault_unavailable' || outcome === 'busy') throw new Error(`account refresh: ${outcome}`)
}

export const accountCheckHealth: TaskHandler<'account.check_health'> = async ({ workspaceId, accountId }, context) => {
  const outcome = await checkAccountHealthNow(runtimeOf(context), { workspaceId, accountId, correlationId: context.correlationId, signal: context.abortSignal })
  context.log(`account health: ${outcome.kind}${outcome.kind === 'recorded' ? ` ${outcome.status}` : ''}`)
  if (outcome.kind === 'vault_unavailable' || outcome.kind === 'rate_limited') throw new Error(`account health: ${outcome.kind}`)
}

async function theWorkspaceId(db: Db): Promise<string | null> {
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).limit(1)
  return row?.id ?? null
}

/** Seeds the maintenance chain (idempotent: `preserve_run_at` keeps a pending run). False before the owner exists; the caller retries later. */
export async function ensureMaintenanceScheduled(db: Db, now: Date = new Date()): Promise<boolean> {
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return false
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'account.maintenance', payload: {}, jobKey: MAINTENANCE_JOB_KEY, keyMode: 'preserve_run_at', runAt: new Date(now.getTime() + 90_000) }))
  return true
}

/**
 * Every 30 minutes: queues a refresh for each connected account whose token is about to expire and a health check for each connected, enabled one;
 * purges authorisation attempts and credential blobs nothing refers to, then re-encrypts the remaining credentials sealed under an older
 * key (one audit event with the counts, never a value). Reschedules itself FIRST so a failing run never breaks the chain.
 */
export const accountMaintenance: TaskHandler<'account.maintenance'> = async (_payload, context) => {
  const rt = runtimeOf(context)
  const { db } = context
  const workspaceId = await theWorkspaceId(db)
  if (!workspaceId) return
  const now = nowOf(rt)
  await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'account.maintenance', payload: {}, jobKey: MAINTENANCE_JOB_KEY, keyMode: 'replace', runAt: new Date(now.getTime() + MAINTENANCE_INTERVAL_MS) }))
  const connected = await listConnectedAccounts(db, workspaceId)
  let refreshes = 0
  let checks = 0
  for (const account of connected) {
    const queue = listingQueueName(account.id)
    if (needsRefresh(account.accessExpiresAt?.getTime() ?? null, now.getTime()) && account.health !== 'reauth_required') {
      await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'account.refresh_credential', payload: { workspaceId, accountId: account.id }, queueName: queue, jobKey: `account-refresh:${account.id}`, keyMode: 'preserve_run_at', entity: { type: 'marketplace_account', id: account.id } }))
      refreshes += 1
    }
    if (account.enabled) {
      await db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'account.check_health', payload: { workspaceId, accountId: account.id }, queueName: queue, jobKey: `account-health:${account.id}`, keyMode: 'preserve_run_at', entity: { type: 'marketplace_account', id: account.id } }))
      checks += 1
    }
  }
  const cutoff = new Date(now.getTime() - ORPHAN_MIN_AGE_MS)
  const orphans = await purgeOrphanCredentials(db, cutoff)
  const attempts = await purgeExpiredOAuthAttempts(db, cutoff)
  // Retention of the retry ledger (task S06): events older than 30 days go (it is a diagnostic aid, not history; docs/worker.md *Reliability*).
  const retriesPruned = await pruneRetryEvents(db, { now })
  let rotated = 0
  let rotationFailed = 0
  let remaining = 0
  if (!rt.vault.failure) {
    const r = await rt.vault.rotate(workspaceId, 200)
    ;({ rotated, failed: rotationFailed, remaining } = r)
    if (rotated > 0 || rotationFailed > 0) {
      await recordAudit(db, { workspaceId, actor: { type: 'worker' }, source: 'worker', action: 'credentials.rotated', targetType: 'credential_vault', targetId: workspaceId, change: { rotated, failed: rotationFailed, remaining } })
    }
  }
  context.log(`account maintenance: ${refreshes} refresh(es) and ${checks} check(s) queued, ${rotated} rotated (${rotationFailed} failed, ${remaining} left), ${orphans} orphan(s) and ${attempts} attempt(s) purged${retriesPruned > 0 ? `, ${retriesPruned} old retry event(s) pruned` : ''}`)
}
