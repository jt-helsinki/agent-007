// The stale-sync alert (task S06, N12): once per poll interval (`orders.schedule` calls it) look at every connected account's sync health and queue ONE notification for
// each account and stale episode. Idempotent by construction: the notification's dedup key holds the episode label (scope + the instant of the last success), so a repeat of
// the same episode creates nothing, and a recovered-then-stale-again account (a new last success) starts a new episode. Provider delays (a rate limit or an outage the
// provider reported) are NOT alerted (`evaluateSync`). Ids only in the notification; the account name is read at send time.
import { enqueueNotification, readSyncHealth, type Db, type SyncHealthRow } from '@marketplace/db'

export type StaleSyncResult = { stale: number; alertsCreated: number; providerDelayed: number; warmingUp?: true }

/**
 * Warm-up: right after the worker (re)starts every account looks stale because WE were down, and the polls that fix it have not run yet. The alert is held back until the
 * process has been up for `warmupMs` (one poll interval, by the caller), measured on the real clock. A worker that is down for good raises no alert of its own: the
 * banner's `worker_stale` reason and the external heartbeat (OPS/H) cover it, and the sync health still shows the accounts as stale.
 */
let processStartedAtMs = Date.now()
export const resetStaleSyncWarmupForTests = (startedAtMs: number = 0): void => void (processStartedAtMs = startedAtMs)

export async function alertStaleSync(db: Db, workspaceId: string, now: Date = new Date(), warmupMs = 0): Promise<StaleSyncResult> {
  if (Date.now() - processStartedAtMs < warmupMs) return { stale: 0, alertsCreated: 0, providerDelayed: 0, warmingUp: true }
  const rows: SyncHealthRow[] = await readSyncHealth(db, workspaceId, now)
  const result: StaleSyncResult = { stale: 0, alertsCreated: 0, providerDelayed: 0 }
  for (const row of rows) {
    if (row.state === 'provider_delay') result.providerDelayed += 1
    if (row.state !== 'stale') continue
    result.stale += 1
    const made = await db.transaction((tx) =>
      enqueueNotification(tx, { workspaceId, kind: 'sync_stale', severity: 'critical', params: { accountId: row.accountId, syncScope: row.scope, revision: row.episode }, correlationId: row.accountId }))
    if (made.created) result.alertsCreated += 1
  }
  return result
}
