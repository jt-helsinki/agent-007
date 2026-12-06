import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb, schema, writeWorkerHeartbeat, writeTelegramStatus } from '@marketplace/db'
import {
  attentionReasons, backupHealth, formatMicros, getHealthCore, getOperationsStatusCore, maskChatId, saveNotificationSettingsCore, BACKUP_OLD_MS, TELEGRAM_STALE_MS, WORKER_STALE_MS,
} from '../src/server/operations.core'
import { saveNotificationsInput } from '../src/server/operations-schemas'
import { toClientError } from '../src/server/fn-errors'
import { createProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import { seedGeneration } from './ai-test-helpers'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

/** Puts a settings row in place with a chosen age (the update trigger would reset updated_at on an update, so delete and insert). */
async function putSetting(workspaceId: string, key: string, value: unknown, ageMs = 0) {
  await db.delete(schema.settings).where(eq(schema.settings.key, key))
  await db.insert(schema.settings).values({ workspaceId, key, value, updatedAt: new Date(Date.now() - ageMs) })
}
const backupRecord = (over: object = {}, ageMs = 3_600_000) => ({ runId: '20260101T000000Z-abc123', status: 'ok', finishedAt: new Date(Date.now() - ageMs).toISOString(), stage: 'done', check: 'structure', quiesced: false, ...over })
const code = async (p: Promise<unknown>) => (await p.then(() => null, (e) => toClientError('t', e))) as Error | null

describe('pure helpers', () => {
  it('masks a chat id to its last three digits and hides short or invalid ones', () => {
    expect(maskChatId('123456789')).toBe('•••789')
    expect(maskChatId('-1001234567')).toBe('•••567')
    expect(maskChatId('123')).toBe('•••')
    expect(maskChatId('12')).toBe('•••')
    expect(maskChatId(null)).toBeNull()
    expect(maskChatId('abc')).toBeNull()
  })
  it('formats micros with 2 to 6 decimals', () => {
    expect(formatMicros('12300000')).toBe('12.30')
    expect(formatMicros('12300')).toBe('0.0123')
    expect(formatMicros('0')).toBe('0.00')
    expect(formatMicros('1000001')).toBe('1.000001')
  })
  it('backup state: not reported, ok, old (more than 48 h) and failed', () => {
    const now = new Date()
    const rec = (finishedAt: string, status: 'ok' | 'failed' = 'ok') => ({ record: { runId: 'r', status, finishedAt, stage: 'done' }, malformed: false })
    expect(backupHealth(null, now).state).toBe('not_reported')
    expect(backupHealth({ record: null, malformed: true }, now).state).toBe('not_reported')
    expect(backupHealth(rec(new Date(now.getTime() - BACKUP_OLD_MS + 60_000).toISOString()), now).state).toBe('ok')
    expect(backupHealth(rec(new Date(now.getTime() - BACKUP_OLD_MS - 60_000).toISOString()), now).state).toBe('old')
    expect(backupHealth(rec(now.toISOString(), 'failed'), now).state).toBe('failed')
  })
  it('the notification input accepts digits (optionally negative), treats blank as absent and refuses the rest', () => {
    expect(saveNotificationsInput.parse({ enabled: true, chatId: ' 12345 ' })).toEqual({ enabled: true, chatId: '12345' })
    expect(saveNotificationsInput.parse({ enabled: true, chatId: '' }).chatId).toBeUndefined()
    expect(saveNotificationsInput.parse({ enabled: false }).chatId).toBeUndefined()
    for (const bad of ['abc', '12 34', '1'.repeat(21), '--1']) expect(saveNotificationsInput.safeParse({ enabled: true, chatId: bad }).success).toBe(false)
    expect(saveNotificationsInput.safeParse({ enabled: true, workspaceId: 'x' }).success).toBe(false)
  })
})

describe('health', () => {
  it('a fresh system: no heartbeat, Telegram not configured, backup not reported, no reasons', async () => {
    const h = await getHealthCore(db, ctx)
    expect(h.worker.state).toBe('none')
    expect(h.telegram.state).toBe('not_configured')
    expect(h.backup.state).toBe('not_reported')
    expect(h.recovery.active).toBe(false)
    expect(h.reasons).toEqual([])
  })

  it('worker heartbeat: ok when fresh, stale after three minutes (database clock)', async () => {
    expect(await writeWorkerHeartbeat(db, '1.2.3')).toBe(true)
    const ok = await getHealthCore(db, ctx)
    expect(ok.worker).toMatchObject({ state: 'ok', version: '1.2.3' })
    expect(ok.reasons).toEqual([])
    await putSetting(ctx.workspace.id, 'worker.heartbeat', { at: new Date().toISOString(), version: '1.2.3' }, WORKER_STALE_MS + 5_000)
    const stale = await getHealthCore(db, ctx)
    expect(stale.worker.state).toBe('stale')
    expect(stale.reasons.map((r) => r.code)).toEqual(['worker_stale'])
  })

  it('Telegram: running, conflict and unauthorized map from the published status; silence is stale; only the allowlist COUNT is exposed', async () => {
    const w = ctx.workspace.id
    await writeTelegramStatus(db, w, { state: 'running', lastPollAt: new Date().toISOString(), lastErrorCode: null, updatedAt: new Date().toISOString(), accepted: 4, dropped: 1, skipped: 0, stale: 0, allowlist: 2 })
    expect(await getHealthCore(db, ctx).then((h) => h.telegram)).toMatchObject({ state: 'running', accepted: 4, dropped: 1, allowlistCount: 2 })
    await writeTelegramStatus(db, w, { state: 'backoff', lastErrorCode: 'telegram_conflict', allowlist: 2 })
    const conflict = await getHealthCore(db, ctx)
    expect(conflict.telegram.state).toBe('conflict')
    expect(conflict.reasons.map((r) => r.code)).toEqual(['telegram_conflict'])
    await writeTelegramStatus(db, w, { state: 'backoff', lastErrorCode: 'telegram_server_error' })
    expect((await getHealthCore(db, ctx)).telegram.state).toBe('backoff')
    expect((await getHealthCore(db, ctx)).reasons).toEqual([])
    await writeTelegramStatus(db, w, { state: 'unauthorized', lastErrorCode: 'telegram_unauthorized' })
    expect((await getHealthCore(db, ctx)).reasons.map((r) => r.code)).toEqual(['telegram_unauthorized'])
    await putSetting(w, 'telegram.status', { state: 'running' }, TELEGRAM_STALE_MS + 5_000)
    const stale = await getHealthCore(db, ctx)
    expect(stale.telegram.state).toBe('stale')
    expect(stale.reasons).toEqual([])
    expect(JSON.stringify(stale)).not.toMatch(/token|chatId/i)
  })

  it('backup: reported ok, older than 48 h, failed; a malformed record counts as not reported', async () => {
    const w = ctx.workspace.id
    await putSetting(w, 'backup.status', backupRecord({}, 5_400_000)) // 90 min: floors to 1 h even if the DB clock lags the host
    expect(await getHealthCore(db, ctx).then((h) => h.backup)).toMatchObject({ state: 'ok', ageHours: 1, stage: 'done', check: 'structure' })
    await putSetting(w, 'backup.status', backupRecord({}, BACKUP_OLD_MS + 3_600_000))
    const old = await getHealthCore(db, ctx)
    expect(old.backup.state).toBe('old')
    expect(old.reasons.map((r) => r.code)).toEqual(['backup_old'])
    await putSetting(w, 'backup.status', backupRecord({ status: 'failed', stage: 'pg_dump' }))
    expect((await getHealthCore(db, ctx)).reasons.map((r) => r.code)).toEqual(['backup_failed'])
    await putSetting(w, 'backup.status', { status: 'ok' })
    expect((await getHealthCore(db, ctx)).backup.state).toBe('not_reported')
  })

  it('recovery mode (set by the recovery task) shows first among the reasons', async () => {
    await putSetting(ctx.workspace.id, 'recovery.mode', { active: true, since: '2026-01-01T00:00:00.000Z' })
    const h = await getHealthCore(db, ctx)
    expect(h.recovery).toEqual({ active: true, since: '2026-01-01T00:00:00.000Z' })
    expect(h.reasons[0]!.code).toBe('recovery_mode')
    expect(attentionReasons({ ...h, recovery: { active: false, since: null } })).toEqual([])
  })

  it('scopes to the workspace: another workspace\'s rows are not read', async () => {
    const other = await secondWorkspace()
    await putSetting(other.id, 'backup.status', backupRecord())
    expect((await getHealthCore(db, ctx)).backup.state).toBe('not_reported')
  })
})

describe('operations status', () => {
  it('empty system: AI not configured with zero usage, no storage, no jobs, notifications off', async () => {
    const s = await getOperationsStatusCore(db, ctx)
    expect(s.ai).toMatchObject({ state: 'not_configured', enabled: false, providerConfigured: false, generations: 0, costs: [] })
    expect(s.storage).toEqual({ images: 0, videos: 0, originalsBytes: 0, derivativesBytes: 0 })
    expect(s.jobs).toEqual({ lastFinishedAt: null, queued: 0, failed: 0 })
    expect(s.notifications).toEqual({ enabled: false, chatIdMasked: null })
  })

  it('AI usage counts rows and sums cost per currency; the flag shows enabled', async () => {
    const p = (await createProductCore(db, ctx, createProductInput.parse({ originalTitle: 'A', currency: 'EUR' }))).product
    await putSetting(ctx.workspace.id, 'ai.enabled', { enabled: true })
    await seedGeneration(ctx.workspace.id, p.id, { costMicros: 12_300n })
    await seedGeneration(ctx.workspace.id, p.id, { costMicros: 700n })
    await seedGeneration(ctx.workspace.id, p.id, { status: 'failed' })
    const s = await getOperationsStatusCore(db, ctx)
    expect(s.ai).toMatchObject({ state: 'enabled', enabled: true, generations: 3, succeeded: 2, failed: 1, costs: [{ currency: 'EUR', amount: '0.013' }] })
  })

  it('storage sums original bytes and derivative bytes from the rows, split by kind', async () => {
    const p = (await createProductCore(db, ctx, createProductInput.parse({ originalTitle: 'A', currency: 'EUR' }))).product
    const w = ctx.workspace.id
    const variant = (bytes: number, name: string) => ({ variant: name, key: `derivatives/${name}.jpg`, mime: 'image/jpeg', width: 10, height: 10, bytes, sha256: 'a'.repeat(64), recipe: 'r' })
    await db.insert(schema.productImages).values([
      { workspaceId: w, productId: p.id, storageKey: 'originals/a.jpg', sha256: 'a'.repeat(64), mime: 'image/jpeg', bytes: 1000, uploadState: 'uploaded', variants: [variant(100, 'thumb-320'), variant(300, 'web-1600')] },
      { workspaceId: w, productId: p.id, storageKey: 'originals/b.jpg', sha256: 'b'.repeat(64), mime: 'image/jpeg', bytes: 2000, position: 1, uploadState: 'pending' },
      { workspaceId: w, productId: p.id, storageKey: 'originals/c.mp4', sha256: 'c'.repeat(64), mime: 'video/mp4', bytes: 5000, position: 2, uploadState: 'uploaded', mediaKind: 'video' },
    ])
    expect((await getOperationsStatusCore(db, ctx)).storage).toEqual({ images: 2, videos: 1, originalsBytes: 8000, derivativesBytes: 400 })
  })

  it('job activity: last success time and counts of queued and failed rows', async () => {
    const w = ctx.workspace.id
    const done = new Date(Date.now() - 60_000)
    await db.insert(schema.jobRecords).values([
      { workspaceId: w, jobType: 'x', status: 'succeeded', finishedAt: done },
      { workspaceId: w, jobType: 'x', status: 'queued' },
      { workspaceId: w, jobType: 'x', status: 'queued' },
      { workspaceId: w, jobType: 'x', status: 'failed', finishedAt: new Date() },
    ])
    const s = await getOperationsStatusCore(db, ctx)
    expect(s.jobs).toEqual({ lastFinishedAt: done.toISOString(), queued: 2, failed: 1 })
  })

  it('never exposes the chat id, the token or the allowlist ids', async () => {
    await saveNotificationSettingsCore(db, ctx, { enabled: true, chatId: '987654321' })
    await writeTelegramStatus(db, ctx.workspace.id, { state: 'running', allowlist: 3 })
    expect(JSON.stringify(await getOperationsStatusCore(db, ctx))).not.toContain('987654321')
  })
})

describe('saving the notification settings', () => {
  const stored = async () => (await db.select().from(schema.settings).where(eq(schema.settings.key, 'notifications.telegram')))[0]
  const audits = () => db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, 'settings.notifications.update'))

  it('stores the id, replies masked, and writes one audit event without the id', async () => {
    const r = await saveNotificationSettingsCore(db, ctx, { enabled: true, chatId: '123456789' })
    expect(r).toEqual({ ok: true, enabled: true, chatIdMasked: '•••789' })
    expect((await stored())!.value).toEqual({ enabled: true, chatId: '123456789' })
    const rows = await audits()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ workspaceId: ctx.workspace.id, actorUserId: ctx.userId })
    expect(JSON.stringify(rows[0]!.change)).not.toContain('123456789')
    expect(JSON.stringify(rows[0]!.change)).toContain('chatIdChanged')
  })

  it('disabling keeps the stored id; omitting the id keeps it; the version counts saves', async () => {
    await saveNotificationSettingsCore(db, ctx, { enabled: true, chatId: '123456789' })
    const off = await saveNotificationSettingsCore(db, ctx, { enabled: false })
    expect(off).toEqual({ ok: true, enabled: false, chatIdMasked: '•••789' })
    expect((await stored())!.value).toEqual({ enabled: false, chatId: '123456789' })
    await saveNotificationSettingsCore(db, ctx, { enabled: true })
    expect((await stored())!.value).toEqual({ enabled: true, chatId: '123456789' })
    expect((await stored())!.version).toBe(3)
    expect(await audits()).toHaveLength(3)
  })

  it('enabling without any id is refused and writes nothing', async () => {
    expect((await code(saveNotificationSettingsCore(db, ctx, { enabled: true })))?.message).toBe('chat_id_required')
    expect(await stored()).toBeUndefined()
    expect(await audits()).toHaveLength(0)
  })

  it('an invalid id is refused by the core as well (defence in depth)', async () => {
    expect((await code(saveNotificationSettingsCore(db, ctx, { enabled: true, chatId: '12ab' })))?.message).toBe('chat_id_invalid')
  })

  it('the worker reads what the screen wrote (same setting, same format)', async () => {
    const { readNotificationSettings } = await import('@marketplace/db')
    await saveNotificationSettingsCore(db, ctx, { enabled: true, chatId: '-100123' })
    expect(await readNotificationSettings(db, ctx.workspace.id)).toEqual({ enabled: true, chatId: '-100123' })
    await saveNotificationSettingsCore(db, ctx, { enabled: false })
    expect(await readNotificationSettings(db, ctx.workspace.id)).toEqual({ enabled: false, chatId: null })
  })
})
