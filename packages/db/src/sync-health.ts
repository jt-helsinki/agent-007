// Sync health of the connected accounts (task S06, N12): per account and per kind of sync, when it last SUCCEEDED and whether that is too long ago. Reads only data that
// already exists: the order cursor's `last_synced_at` (`sync_cursors`, set when a scan completes), `reconciliation_runs.last_success_at`, the per-account rate-limit state
// (`rate-limit.ts`) and two internal settings (`orders.poll`, `sync.stale`). The judgement itself is pure (`@marketplace/domain` sync-health.ts). Cheap: four small queries.
import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import {
  ORDERS_CURSOR_TYPE, RECONCILE_INTERVAL_SECONDS, evaluateSync, pollIntervalSeconds, readAccountCapabilities, staleThresholds, SYNC_STALE_SETTING_KEY,
  type SyncScope, type SyncVerdict,
} from '@marketplace/domain'
import type { DbOrTx } from './client.ts'
import { readRateLimits } from './rate-limit.ts'
import { marketplaceAccounts, reconciliationRuns, settings, syncCursors } from './schema/index.ts'

/** Internal settings key of the order poll interval (`{ intervalSeconds }`); the worker's `ORDERS_POLL_SETTING_KEY` is the same string. */
export const ORDERS_POLL_SETTING = 'orders.poll'

export type SyncHealthRow = SyncVerdict & {
  accountId: string
  accountName: string
  providerKey: string
  scope: SyncScope
  lastSuccessAt: Date | null
  /** The account must be reconnected (its credential was refused): the sync cannot run until then. */
  needsReconnect: boolean
}

/** One row per account and applicable scope: an enabled, connected account whose manifest copy can list orders (polling) or listings. Oldest success first. */
export async function readSyncHealth(db: DbOrTx, workspaceId: string, now: Date = new Date()): Promise<SyncHealthRow[]> {
  const accounts = await db.select().from(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.workspaceId, workspaceId), eq(marketplaceAccounts.enabled, true), isNotNull(marketplaceAccounts.credentialRef), isNull(marketplaceAccounts.disconnectedAt)))
  if (accounts.length === 0) return []
  const settingRows = await db.select({ key: settings.key, value: settings.value }).from(settings).where(eq(settings.workspaceId, workspaceId))
  const setting = (key: string) => settingRows.find((r) => r.key === key)?.value
  const orderInterval = pollIntervalSeconds(setting(ORDERS_POLL_SETTING))
  const thresholds = staleThresholds(setting(SYNC_STALE_SETTING_KEY), orderInterval)
  const cursors = await db.select({ accountId: syncCursors.accountId, lastSyncedAt: syncCursors.lastSyncedAt }).from(syncCursors).where(and(eq(syncCursors.workspaceId, workspaceId), eq(syncCursors.cursorType, ORDERS_CURSOR_TYPE)))
  const runs = await db.select({ accountId: reconciliationRuns.accountId, lastSuccessAt: reconciliationRuns.lastSuccessAt }).from(reconciliationRuns).where(eq(reconciliationRuns.workspaceId, workspaceId))
  const limits = await readRateLimits(db, workspaceId)
  const out: SyncHealthRow[] = []
  for (const a of accounts) {
    const caps = readAccountCapabilities(a.capabilities)
    const raw = (a.capabilities ?? {}) as { orders?: { polling?: unknown } }
    const applicable: SyncScope[] = []
    if (caps.operations.includes('orders.list') && raw.orders?.polling === true) applicable.push('orders')
    if (caps.operations.includes('listing.list')) applicable.push('reconcile')
    for (const scope of applicable) {
      const lastSuccessAt = (scope === 'orders' ? cursors.find((c) => c.accountId === a.id)?.lastSyncedAt : runs.find((r) => r.accountId === a.id)?.lastSuccessAt) ?? null
      const verdict = evaluateSync({ scope, lastSuccessAt, since: a.connectedAt ?? a.createdAt, limited: limits.get(a.id) ?? null }, now, thresholds[scope], scope === 'orders' ? orderInterval : RECONCILE_INTERVAL_SECONDS)
      out.push({ ...verdict, accountId: a.id, accountName: a.displayName, providerKey: a.providerKey, scope, lastSuccessAt, needsReconnect: a.health === 'reauth_required' })
    }
  }
  return out.sort((x, y) => y.ageSeconds - x.ageSeconds || x.accountId.localeCompare(y.accountId))
}
