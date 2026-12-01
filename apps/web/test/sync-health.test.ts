// Task S06 (N12): the sync health in the OPS02 reads and the attention banner reasons, on real PostgreSQL. Text and codes only; internal settings keys stay out of the DTOs.
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb, schema } from '@marketplace/db'
import { getHealthCore, getOperationsStatusCore, attentionReasons } from '../src/server/operations.core'
import type { Ctx } from '../src/server/products.core'
import { resetAll, restoreSingleWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

const ordersCaps = { operations: ['orders.list', 'listing.list'], orders: { polling: true } }
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000)
async function account(over: Partial<typeof schema.marketplaceAccounts.$inferInsert> = {}) {
  const [row] = await db.insert(schema.marketplaceAccounts).values({
    workspaceId: ctx.workspace.id, providerKey: 'mock', displayName: 'Secret Shop', externalAccountId: `acct-${Math.random().toString(36).slice(2, 10)}`, enabled: true, credentialRef: 'ref-1',
    connectedAt: minutesAgo(30), capabilities: ordersCaps, ...over,
  }).returning()
  return row!
}
const orderCursor = (accountId: string, lastSyncedAt: Date | null) =>
  db.insert(schema.syncCursors).values({ workspaceId: ctx.workspace.id, accountId, cursorType: 'orders.poll', lastSyncedAt })
const limitState = (accountId: string, untilMinutes: number, code = 'rate_limited') =>
  db.insert(schema.settings).values({ workspaceId: ctx.workspace.id, key: `ratelimit.${accountId}`, value: { until: new Date(Date.now() + untilMinutes * 60_000).toISOString(), consecutive: 1, code, at: new Date().toISOString() } })

describe('sync health in the health read and the banner', () => {
  it('no connected account: no sync rows and no reason', async () => {
    const h = await getHealthCore(db, ctx)
    expect(h.sync).toEqual({ accounts: [] })
    expect(h.reasons).toEqual([])
  })

  it('a healthy sync shows no reason; a stale one shows ONE sync_stale reason with a sentence that names no account', async () => {
    const fresh = await account()
    await orderCursor(fresh.id, minutesAgo(1))
    await db.insert(schema.reconciliationRuns).values({ workspaceId: ctx.workspace.id, accountId: fresh.id, lastSuccessAt: minutesAgo(10) })
    let h = await getHealthCore(db, ctx)
    expect(h.sync.accounts.map((a) => [a.scope, a.state])).toEqual(expect.arrayContaining([['orders', 'ok'], ['reconcile', 'ok']]))
    expect(h.reasons).toEqual([])

    const stale = await account({ displayName: 'Another Shop' })
    await orderCursor(stale.id, minutesAgo(20))
    h = await getHealthCore(db, ctx)
    expect(h.reasons.map((r) => r.code)).toEqual(['sync_stale'])
    expect(h.reasons[0]!.detail).toContain('Order or listing sync is behind for 1 marketplace account.')
    expect(JSON.stringify(h.reasons)).not.toMatch(/Secret Shop|Another Shop/)
    const row = h.sync.accounts.find((a) => a.accountId === stale.id && a.scope === 'orders')!
    expect(row).toMatchObject({ state: 'stale', cause: null, needsReconnect: false, thresholdSeconds: 240 })
    expect(row.ageSeconds).toBeGreaterThanOrEqual(1199)
    expect(row.lastSuccessAt).not.toBeNull()
  })

  it('a provider wait is shown as such (its own reason), not as our stale, and clears when the sync recovers', async () => {
    const a = await account()
    await orderCursor(a.id, minutesAgo(20))
    await limitState(a.id, 10, 'unavailable')
    let h = await getHealthCore(db, ctx)
    expect(h.reasons.map((r) => r.code)).toEqual(['sync_provider_delay'])
    expect(h.sync.accounts.find((r) => r.scope === 'orders')).toMatchObject({ state: 'provider_delay', cause: 'unavailable' })
    await db.update(schema.syncCursors).set({ lastSyncedAt: new Date() }).where(eq(schema.syncCursors.accountId, a.id))
    h = await getHealthCore(db, ctx)
    expect(h.reasons).toEqual([])
  })

  it('a disabled or disconnected account is not judged, and the reasons keep their order (worker problems first, sync before backup)', async () => {
    const off = await account({ enabled: false })
    await orderCursor(off.id, minutesAgo(60))
    const gone = await account({ credentialRef: null })
    await orderCursor(gone.id, minutesAgo(60))
    expect((await getHealthCore(db, ctx)).sync.accounts).toEqual([])
    const reasons = attentionReasons({
      worker: { state: 'stale', lastBeatAt: null, ageSeconds: 600, version: null },
      telegram: { state: 'running', lastPollAt: null, lastErrorCode: null, updatedAt: null, accepted: null, dropped: null, skipped: null, allowlistCount: null },
      backup: { state: 'failed', finishedAt: null, ageHours: null, stage: null, check: null }, recovery: { active: false, since: null },
      sync: { accounts: [{ accountId: 'a', accountName: 'x', scope: 'orders', state: 'stale', ageSeconds: 999, thresholdSeconds: 240, cause: null, needsReconnect: false, lastSuccessAt: null }] },
    })
    expect(reasons.map((r) => r.code)).toEqual(['worker_stale', 'sync_stale', 'backup_failed'])
  })

  it('the settings read carries the same sync rows and never the internal rate-limit key or its value', async () => {
    const a = await account()
    await orderCursor(a.id, minutesAgo(20))
    await limitState(a.id, 10)
    const status = await getOperationsStatusCore(db, ctx)
    expect(status.sync.accounts.length).toBeGreaterThan(0)
    expect(JSON.stringify(status)).not.toMatch(/ratelimit|consecutive|until/)
  })
})
