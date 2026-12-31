// Recovery mode (task H03), database side, on real PostgreSQL: the fail-safe reading of the setting, starting (and restarting after a restore), the resume
// checklist per account (order scan after the start, clean reconciliation after the start, no open difference), the owner's confirmation, the audit trail,
// the banner reading the setting the same way, and giving back a claimed intent without spending the attempt. No adapter, no network.
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { RECOVERY_MODE_KEY, parseRecoveryMode, readHealthSnapshot, readRecoveryMode, recoveryChecklist, releaseIntentClaim, resumeRecovery, startRecoveryMode } from '../src/index.ts'
import { auditLogs, operationIntents, reconciliationDifferences, reconciliationRuns, settings, syncCursors } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { newAccount, newListing, newProduct, newWorkspace, openDb, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb()
const system = { type: 'system' } as const
let ws: Awaited<ReturnType<typeof newWorkspace>>
const T0 = new Date('2026-12-30T10:00:00.000Z')
const AFTER = new Date('2026-12-30T10:05:00.000Z')
const BEFORE = new Date('2026-12-30T09:00:00.000Z')

beforeAll(() => restoreSingleWorkspace(pool))
afterAll(async () => {
  await restoreSingleWorkspace(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  ws = await newWorkspace(db)
})

const connected = (polling: boolean) => newAccount(db, ws.id, { enabled: true, credentialRef: `cred-${randomUUID()}`, capabilities: { orders: { polling } } })
const setMode = (value: unknown) => db.insert(settings).values({ workspaceId: ws.id, key: RECOVERY_MODE_KEY, value }).onConflictDoUpdate({ target: [settings.workspaceId, settings.key], set: { value } })
const scanned = (accountId: string, at: Date, scan: object | null = null) =>
  db.insert(syncCursors).values({ workspaceId: ws.id, accountId, cursorType: 'orders.poll', cursorValue: JSON.stringify({ v: 1, watermark: at.toISOString(), scan, claim: null }), lastSyncedAt: at })
const reconciled = (accountId: string, at: Date, lastCode: string) =>
  db.insert(reconciliationRuns).values({ workspaceId: ws.id, accountId, status: 'succeeded', lastFinishedAt: at, lastCode })

describe('reading the setting is fail safe', () => {
  it('absent is off; an explicit off is off; everything else is on', () => {
    expect(parseRecoveryMode(undefined)).toEqual({ active: false, since: null })
    expect(parseRecoveryMode({ active: false, since: T0.toISOString(), resumedAt: AFTER.toISOString() })).toEqual({ active: false, since: T0.toISOString() })
    expect(parseRecoveryMode({ active: true, since: T0.toISOString() })).toEqual({ active: true, since: T0.toISOString() })
    for (const damaged of [null, 'off', 0, [], {}, { active: 'false' }, { active: 0 }, { since: T0.toISOString() }]) expect(parseRecoveryMode(damaged).active, JSON.stringify(damaged)).toBe(true)
    expect(parseRecoveryMode({ active: true, since: 'not a date' }).since).toBeNull()
  })

  it('reads the stored row, and nothing stored is off', async () => {
    expect((await readRecoveryMode(db, ws.id)).active).toBe(false)
    await setMode('garbage')
    expect((await readRecoveryMode(db, ws.id)).active).toBe(true)
  })
})

describe('startRecoveryMode', () => {
  it('turns it on once, keeps the first start time on a repeat, and audits only the start', async () => {
    const first = await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    expect(first).toEqual({ since: T0.toISOString(), alreadyActive: false })
    const again = await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: AFTER })
    expect(again).toEqual({ since: T0.toISOString(), alreadyActive: true })
    expect(await readRecoveryMode(db, ws.id)).toEqual({ active: true, since: T0.toISOString() })
    const events = await db.select().from(auditLogs).where(eq(auditLogs.action, 'recovery.start'))
    expect(events).toHaveLength(1)
    expect(events[0]!.change).toEqual({ since: T0.toISOString(), restart: false })
  })

  it('repairs a damaged value with a fresh start time', async () => {
    await setMode({ active: true })
    expect(await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })).toEqual({ since: T0.toISOString(), alreadyActive: false })
  })
})

describe('restart (right after a restore)', () => {
  it('rewrites the start time even when it is already on, so a scan from before the restore cannot count', async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    const account = await connected(true)
    await scanned(account.id, AFTER)
    await reconciled(account.id, AFTER, 'ok')
    expect((await recoveryChecklist(db, ws.id)).ready).toBe(true) // the state a backup taken during recovery would carry
    const later = new Date('2026-12-30T12:00:00.000Z')
    expect(await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: later, restart: true })).toEqual({ since: later.toISOString(), alreadyActive: false })
    const list = await recoveryChecklist(db, ws.id)
    expect(list.ready).toBe(false)
    expect(list.blockers).toEqual(['orders_not_scanned:1', 'reconcile_not_run:1'])
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'recovery.restart'))).toHaveLength(1)
    // the plain form stays idempotent
    expect((await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: AFTER })).alreadyActive).toBe(true)
  })

  it('takes the start time from the database clock when none is given', async () => {
    const before = Date.now()
    const { since } = await startRecoveryMode(db, { workspaceId: ws.id, actor: system })
    expect(Math.abs(Date.parse(since) - before)).toBeLessThan(60_000)
  })
})

describe('the banner reads the setting like the worker does', () => {
  it('a damaged value shows recovery mode on, an explicit off does not', async () => {
    expect((await readHealthSnapshot(db, ws.id)).recovery).toEqual({ active: false, since: null })
    for (const damaged of ['on', { active: 'true' }, { active: null }, [], 1]) {
      await setMode(damaged)
      expect((await readHealthSnapshot(db, ws.id)).recovery.active, JSON.stringify(damaged)).toBe(true)
    }
    await setMode({ active: false, since: T0.toISOString() })
    expect((await readHealthSnapshot(db, ws.id)).recovery).toEqual({ active: false, since: T0.toISOString() })
  })
})

describe('the resume checklist', () => {
  it('is blocked when recovery mode is not on', async () => {
    const list = await recoveryChecklist(db, ws.id)
    expect(list.ready).toBe(false)
    expect(list.blockers).toEqual(['not_active'])
  })

  it('with no connected account only the open differences can block', async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    expect((await recoveryChecklist(db, ws.id)).ready).toBe(true)
  })

  it('names each missing step per account with counts only', async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    const a = await connected(true)
    const b = await connected(true)
    const c = await connected(false)
    await scanned(a.id, BEFORE) // an old scan: the account was NOT fetched since recovery began
    await scanned(b.id, AFTER, { since: AFTER.toISOString(), cursor: 'page-2', max: null }) // started but not finished
    const list = await recoveryChecklist(db, ws.id)
    expect(Object.fromEntries(list.accounts.map((x) => [x.accountId, x.orders]))).toEqual({ [a.id]: 'not_scanned', [b.id]: 'scan_unfinished', [c.id]: 'not_applicable' })
    expect(list.blockers).toEqual(['orders_not_scanned:1', 'orders_scan_unfinished:1', 'reconcile_not_run:3'])
    expect(list.blockers.join(' ')).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/)
  })

  it('an account whose stored capabilities are missing or empty still needs the order scan; only an explicit "cannot list orders" is exempt', async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    const unknown = await newAccount(db, ws.id, { enabled: true, credentialRef: `cred-${randomUUID()}` }) // capabilities default {}
    const exempt = await connected(false)
    const list = await recoveryChecklist(db, ws.id)
    expect(Object.fromEntries(list.accounts.map((x) => [x.accountId, x.orders]))).toEqual({ [unknown.id]: 'not_scanned', [exempt.id]: 'not_applicable' })
  })

  it('a reconciliation from before the start does not count, a failed or partial one is not clean, ok and list_unsupported are', async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    const a = await connected(false)
    const b = await connected(false)
    const c = await connected(false)
    const d = await connected(false)
    await reconciled(a.id, BEFORE, 'ok')
    await reconciled(b.id, AFTER, 'partial')
    await reconciled(c.id, AFTER, 'ok')
    await reconciled(d.id, AFTER, 'list_unsupported')
    const list = await recoveryChecklist(db, ws.id)
    expect(Object.fromEntries(list.accounts.map((x) => [x.accountId, x.reconcile]))).toEqual({ [a.id]: 'not_run', [b.id]: 'not_clean', [c.id]: 'ok', [d.id]: 'ok' })
    expect(list.blockers).toEqual(['reconcile_not_run:1', 'reconcile_not_clean:1'])
  })

  it('a scan that finished exactly at the start time does not count (strictly after)', async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    const account = await connected(true)
    await scanned(account.id, T0)
    await reconciled(account.id, T0, 'ok')
    expect((await recoveryChecklist(db, ws.id)).blockers).toEqual(['orders_not_scanned:1', 'reconcile_not_run:1'])
  })

  it('a disabled or disconnected account is not part of the checklist', async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    await newAccount(db, ws.id, { enabled: false, credentialRef: `cred-${randomUUID()}`, capabilities: { orders: { polling: true } } })
    await newAccount(db, ws.id, { enabled: true, capabilities: { orders: { polling: true } } }) // no credential
    expect((await recoveryChecklist(db, ws.id)).accounts).toEqual([])
  })

  it('an open difference blocks, a resolved or ignored one does not', async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    const account = await connected(false)
    await reconciled(account.id, AFTER, 'ok')
    const product = await newProduct(db, ws.id)
    const listing = await newListing(db, ws.id, product.id, account.id)
    const [diff] = await db.insert(reconciliationDifferences).values({ workspaceId: ws.id, accountId: account.id, listingId: listing.id, externalListingId: 'L1', kind: 'external_edit', fields: ['quantity'] }).returning()
    expect((await recoveryChecklist(db, ws.id)).blockers).toEqual(['open_differences:1'])
    await db.update(reconciliationDifferences).set({ status: 'resolved', resolvedAt: AFTER }).where(eq(reconciliationDifferences.id, diff!.id))
    expect((await recoveryChecklist(db, ws.id)).ready).toBe(true)
  })

  it('a scan with no start time to measure against is blocked, never passed', async () => {
    await setMode({ active: true })
    const list = await recoveryChecklist(db, ws.id)
    expect(list.blockers).toContain('since_unknown')
  })
})

describe('resumeRecovery', () => {
  const ready = async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    const account = await connected(true)
    await scanned(account.id, AFTER)
    await reconciled(account.id, AFTER, 'ok')
    return account
  }

  it('refuses without the owner confirmation even when everything is ready, and changes nothing', async () => {
    await ready()
    const result = await resumeRecovery(db, { workspaceId: ws.id, actor: system, confirmed: false })
    expect(result).toEqual({ ok: false, reason: 'not_confirmed', blockers: [] })
    expect((await readRecoveryMode(db, ws.id)).active).toBe(true)
  })

  it('refuses while a step is missing and lists it', async () => {
    await startRecoveryMode(db, { workspaceId: ws.id, actor: system, now: T0 })
    await connected(true)
    const result = await resumeRecovery(db, { workspaceId: ws.id, actor: system, confirmed: true })
    expect(result).toEqual({ ok: false, reason: 'not_ready', blockers: ['orders_not_scanned:1', 'reconcile_not_run:1'] })
    expect((await readRecoveryMode(db, ws.id)).active).toBe(true)
  })

  it('switches writes back on only with everything done and the confirmation, and audits it with counts only', async () => {
    await ready()
    const result = await resumeRecovery(db, { workspaceId: ws.id, actor: system, confirmed: true, now: new Date('2026-12-30T11:00:00.000Z') })
    expect(result).toEqual({ ok: true, resumedAt: '2026-12-30T11:00:00.000Z' })
    expect(await readRecoveryMode(db, ws.id)).toEqual({ active: false, since: T0.toISOString() })
    const [event] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'recovery.resume'))
    expect(event!.change).toEqual({ since: T0.toISOString(), accounts: 1 })
    expect((await resumeRecovery(db, { workspaceId: ws.id, actor: system, confirmed: true })).ok).toBe(false)
  })

  it('two resumes at once: exactly one succeeds', async () => {
    await ready()
    const results = await Promise.all([resumeRecovery(db, { workspaceId: ws.id, actor: system, confirmed: true }), resumeRecovery(db, { workspaceId: ws.id, actor: system, confirmed: true })])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'recovery.resume'))).toHaveLength(1)
  })
})

describe('releaseIntentClaim', () => {
  const claimed = async (priorStatus: string) => {
    const [row] = await db.insert(operationIntents).values({ workspaceId: ws.id, operationKey: `k-${randomUUID()}`, operationType: 'listing.publish', targetType: 'listing', status: 'in_progress', attempts: 2, version: 7 } as never).returning()
    return { id: row!.id, workspaceId: ws.id, fence: row!.version, priorStatus: priorStatus as 'pending' | 'uncertain' | 'in_progress' }
  }
  const stored = async (id: string) => (await db.select().from(operationIntents).where(eq(operationIntents.id, id)))[0]!

  it('puts it back to its earlier status and gives the attempt back', async () => {
    const intent = await claimed('pending')
    expect(await releaseIntentClaim(db, intent)).toBe(true)
    const row = await stored(intent.id)
    expect([row.status, row.attempts]).toEqual(['pending', 1])
  })

  it('an intent whose lease had run out goes back as uncertain, so a possible earlier write is still read first', async () => {
    const intent = await claimed('in_progress')
    await releaseIntentClaim(db, intent)
    expect((await stored(intent.id)).status).toBe('uncertain')
  })

  it('does nothing when the claim was taken over (the fence moved), or the intent is closed', async () => {
    const intent = await claimed('pending')
    expect(await releaseIntentClaim(db, { ...intent, fence: intent.fence + 1 })).toBe(false)
    await db.update(operationIntents).set({ status: 'succeeded' }).where(eq(operationIntents.id, intent.id))
    const closed = await stored(intent.id)
    expect(await releaseIntentClaim(db, { ...intent, fence: closed.version })).toBe(false)
    expect((await stored(intent.id)).status).toBe('succeeded')
  })
})
