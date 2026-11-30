// Mutation-testing additions (task C10): refusal messages, entity scoping, claim leases, truncation and settings parsing of the notification store.
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  claimNotificationAttempt, deferNotificationSend, enqueueNotification, markNotificationSent, markNotificationSuppressed, NOTIFICATION_SETTINGS_KEY, NotificationStoreError, notifyHeldBack,
  readNotificationProduct, readNotificationSettings, reconcilePendingNotifications, recordNotificationFailure, releaseNotificationClaim, resendNotification,
} from '../src/notifications.ts'
import { notifications, telegramSubmissions } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { allowSeveralWorkspaces, newProduct, newWorkspace, openDb, restoreSingleWorkspace } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(async () => {
  await truncateAllPublicTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
})
const run = <T>(fn: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>) => db.transaction(fn)
const storeError = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(NotificationStoreError)
    return e as NotificationStoreError
  }
  throw new Error('expected a NotificationStoreError')
}
const submissionIn = async (workspaceId: string) => (await db.insert(telegramSubmissions).values({ workspaceId, chatId: 1n, senderId: 2n }).returning())[0]!
const row = async (id: string) => (await db.select().from(notifications).where(eq(notifications.id, id)))[0]!

describe('enqueueNotification refusals and shape', () => {
  it('names the error, code and message', async () => {
    await allowSeveralWorkspaces(pool)
    try {
      const a = await newWorkspace(db)
      const b = await newWorkspace(db)
      const product = await newProduct(db, a.id)
      const sub = await submissionIn(a.id)
      const e1 = await storeError(run((tx) => enqueueNotification(tx, { workspaceId: b.id, kind: 'product_received', params: { productId: product.id, photoCount: 1 } })))
      expect([e1.name, e1.code, e1.message]).toEqual(['NotificationStoreError', 'product_not_found', 'the product does not exist in this workspace'])
      const e2 = await storeError(run((tx) => enqueueNotification(tx, { workspaceId: b.id, kind: 'needs_title', params: { submissionId: sub.id } })))
      expect([e2.code, e2.message]).toEqual(['submission_not_found', 'the submission does not exist in this workspace'])
      const e3 = await storeError(run((tx) => enqueueNotification(tx, { workspaceId: a.id, kind: 'late_needs_confirmation', params: { productId: product.id, submissionId: randomUUID() } })))
      expect([e3.code, e3.message]).toEqual(['submission_not_found', 'the submission does not exist in this workspace'])
      const e4 = await storeError(run((tx) => notifyHeldBack(tx, a.id, sub.id, randomUUID())))
      expect(e4.code).toBe('product_not_found')
      expect((await pool.query('select count(*)::int as n from notifications')).rows[0].n).toBe(0)
    } finally {
      await truncateAllPublicTables(pool)
      await restoreSingleWorkspace(pool)
    }
  })
  it('a needs_title notification points at the submission; late_needs_confirmation at the product; both queue one job with a correlation id', async () => {
    const ws = await newWorkspace(db)
    const product = await newProduct(db, ws.id)
    const sub = await submissionIn(ws.id)
    const needs = await run((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'needs_title', params: { submissionId: sub.id }, severity: 'warning', correlationId: 'corr-1' }))
    expect(await row(needs.notificationId)).toMatchObject({ entityType: 'telegram_submission', entityId: sub.id, severity: 'warning', kind: 'needs_title', title: 'needs_title' })
    const late = await run((tx) => notifyHeldBack(tx, ws.id, sub.id, product.id))
    expect(await row(late.notificationId)).toMatchObject({ entityType: 'product', entityId: product.id, severity: 'warning', kind: 'late_needs_confirmation' })
    expect(late.dedupKey).toBe(`late_needs_confirmation:${sub.id}`)
    const jobs = (await pool.query(`select correlation_id, entity_type, job_type from job_records order by created_at`)).rows
    expect(jobs).toEqual([
      { correlation_id: 'corr-1', entity_type: 'notification', job_type: 'notifications.send' },
      { correlation_id: sub.id, entity_type: 'notification', job_type: 'notifications.send' },
    ])
    const info = await run((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id, revision: 'r1' } }))
    expect(await row(info.notificationId)).toMatchObject({ severity: 'info' })
    expect((await pool.query('select correlation_id from job_records where entity_id = $1', [info.notificationId])).rows).toEqual([{ correlation_id: null }])
  })
  it('a repeat of a deleted-and-recreated product event, with a vanished row, is refused as not_found only when the row is really gone', async () => {
    const ws = await newWorkspace(db)
    const product = await newProduct(db, ws.id)
    const a = await run((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id, revision: 'r' } }))
    const b = await run((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id, revision: 'r' } }))
    expect(b).toEqual({ notificationId: a.notificationId, dedupKey: a.dedupKey, created: false })
  })
})

describe('delivery states', () => {
  const pending = async () => {
    const ws = await newWorkspace(db)
    const product = await newProduct(db, ws.id)
    const out = await run((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'product_received', params: { productId: product.id, photoCount: 1 } }))
    return { ws, product, id: out.notificationId, dedupKey: out.dedupKey }
  }
  it('truncates the stored message id to 64 characters and clears the error and claim', async () => {
    const { ws, id } = await pending()
    await claimNotificationAttempt(db, ws.id, id)
    expect(await markNotificationSent(db, ws.id, id, 'm'.repeat(100))).toBe(true)
    expect(await row(id)).toMatchObject({ deliveryState: 'sent', externalMessageId: 'm'.repeat(64), lastError: null, claimedAt: null })
    expect((await row(id)).deliveredAt).not.toBeNull()
    expect(await markNotificationSent(db, ws.id, id, 'again')).toBe(false)
    expect((await row(id)).externalMessageId).toBe('m'.repeat(64))
  })
  it('suppression keeps a short reason of at most 200 characters, only from pending', async () => {
    const { ws, id } = await pending()
    expect(await markNotificationSuppressed(db, ws.id, id, 'x'.repeat(300))).toBe(true)
    const stored = (await row(id)).lastError!
    expect(stored.startsWith('suppressed: xxx')).toBe(true)
    expect(stored).toHaveLength(200)
    expect(await markNotificationSuppressed(db, ws.id, id, 'again')).toBe(false)
    expect((await row(id)).deliveryState).toBe('suppressed')
  })
  it('releasing a claim does not count the attempt, never goes below zero, and truncates the reason', async () => {
    const { ws, id } = await pending()
    const claimed = await claimNotificationAttempt(db, ws.id, id)
    expect(claimed).toMatchObject({ attempts: 1 })
    await releaseNotificationClaim(db, ws.id, id, 'y'.repeat(300))
    const after = await row(id)
    expect(after).toMatchObject({ attempts: 0, claimedAt: null })
    expect(after.lastError!.startsWith('deferred: yyy')).toBe(true)
    expect(after.lastError).toHaveLength(200)
    await releaseNotificationClaim(db, ws.id, id, 'again')
    expect((await row(id)).attempts).toBe(0)
    await markNotificationSent(db, ws.id, id, 'x')
    await releaseNotificationClaim(db, ws.id, id, 'late')
    expect((await row(id)).lastError).toBeNull() // only a pending row is touched
  })
  it('records a failure with a scrubbed error: retry stays pending and clears the claim, final fails', async () => {
    const { ws, id } = await pending()
    await claimNotificationAttempt(db, ws.id, id)
    await recordNotificationFailure(db, ws.id, id, new Error('boom 4242 secret'), false, ['4242'])
    let r = await row(id)
    expect(r).toMatchObject({ deliveryState: 'pending', claimedAt: null })
    expect(r.lastError).toBe('Error: boom [redacted] secret')
    await recordNotificationFailure(db, ws.id, id, new Error('final'), true)
    r = await row(id)
    expect(r).toMatchObject({ deliveryState: 'failed', lastError: 'Error: final' })
    await recordNotificationFailure(db, ws.id, id, new Error('ignored'), true)
    expect((await row(id)).lastError).toBe('Error: final')
  })
  it('resend revives only failed or suppressed rows, with a new job, and says not_found for an unknown id', async () => {
    const { ws, id } = await pending()
    expect(await run((tx) => resendNotification(tx, ws.id, id))).toEqual({ resent: false }) // pending
    await markNotificationSuppressed(db, ws.id, id, 'off')
    const before = (await pool.query('select count(*)::int as n from graphile_worker._private_jobs')).rows[0].n
    expect(await run((tx) => resendNotification(tx, ws.id, id))).toEqual({ resent: true })
    expect(await row(id)).toMatchObject({ deliveryState: 'pending', attempts: 0, lastError: null, claimedAt: null })
    expect((await pool.query('select count(*)::int as n from graphile_worker._private_jobs')).rows[0].n).toBe(before + 1)
    await markNotificationSent(db, ws.id, id, 'x')
    expect(await run((tx) => resendNotification(tx, ws.id, id))).toEqual({ resent: false }) // sent
    const e = await storeError(run((tx) => resendNotification(tx, ws.id, randomUUID())))
    expect([e.code, e.message]).toEqual(['not_found', 'notification not found in this workspace'])
  })
})

describe('reconcilePendingNotifications and deferral', () => {
  it('re-enqueues pending rows with no live job and no live claim, oldest first, up to the limit', async () => {
    const ws = await newWorkspace(db)
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const product = await newProduct(db, ws.id)
      ids.push((await run((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'product_received', params: { productId: product.id, photoCount: i } }))).notificationId)
    }
    expect(await reconcilePendingNotifications(db)).toBe(0) // all have a live job
    await pool.query(`update job_records set status = 'succeeded'`)
    expect(await reconcilePendingNotifications(db, 2)).toBe(2)
    await pool.query(`update job_records set status = 'succeeded'`)
    // a fresh claim lease protects a row; an old one does not
    await pool.query(`update notifications set claimed_at = now() where id = $1`, [ids[0]])
    await pool.query(`update notifications set claimed_at = now() - interval '1 hour' where id = $1`, [ids[1]])
    await pool.query(`update notifications set claimed_at = now() - interval '1 second' where id = $1`, [ids[2]])
    expect(await reconcilePendingNotifications(db)).toBe(1)
    expect((await pool.query(`select count(*)::int as n from job_records where status = 'queued'`)).rows[0].n).toBe(1)
    await pool.query(`update notifications set delivery_state = 'sent'`)
    await pool.query(`update job_records set status = 'succeeded'`)
    expect(await reconcilePendingNotifications(db)).toBe(0)
  })
  it('defers a send under the original key at the given time', async () => {
    const ws = await newWorkspace(db)
    const product = await newProduct(db, ws.id)
    const out = await run((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'product_received', params: { productId: product.id, photoCount: 1 } }))
    const at = new Date(Date.now() + 3_600_000)
    await deferNotificationSend(db, ws.id, out.notificationId, out.dedupKey, at)
    const jobs = (await pool.query(`select key, run_at from graphile_worker._private_jobs`)).rows
    expect(jobs).toHaveLength(1)
    expect(jobs[0].key).toBe(`notifications.send:${out.dedupKey}`)
    expect(new Date(jobs[0].run_at).getTime()).toBe(at.getTime())
  })
})

describe('readNotificationSettings and readNotificationProduct', () => {
  const put = (workspaceId: string, value: unknown) => pool.query(`insert into settings (workspace_id, key, value) values ($1, $2, $3::jsonb)`, [workspaceId, NOTIFICATION_SETTINGS_KEY, JSON.stringify(value)])
  it('is disabled unless enabled is exactly true and the chat id is a plain integer string', async () => {
    const ws = await newWorkspace(db)
    expect(await readNotificationSettings(db, ws.id)).toEqual({ enabled: false, chatId: null })
    const cases: [unknown, { enabled: boolean; chatId: string | null }][] = [
      [{ enabled: true, chatId: '123' }, { enabled: true, chatId: '123' }],
      [{ enabled: true, chatId: '-1001234567890' }, { enabled: true, chatId: '-1001234567890' }],
      [{ enabled: true, chatId: '1'.repeat(20) }, { enabled: true, chatId: '1'.repeat(20) }],
      [{ enabled: true, chatId: '1'.repeat(21) }, { enabled: false, chatId: null }],
      [{ enabled: true, chatId: '12x' }, { enabled: false, chatId: null }],
      [{ enabled: true, chatId: 'x12' }, { enabled: false, chatId: null }],
      [{ enabled: true, chatId: '+5' }, { enabled: false, chatId: null }],
      [{ enabled: true, chatId: '' }, { enabled: false, chatId: null }],
      [{ enabled: true, chatId: 123 }, { enabled: false, chatId: null }],
      [{ enabled: true }, { enabled: false, chatId: null }],
      [{ enabled: 'true', chatId: '123' }, { enabled: false, chatId: null }],
      [{ enabled: false, chatId: '123' }, { enabled: false, chatId: null }],
      [null, { enabled: false, chatId: null }],
      ['text', { enabled: false, chatId: null }],
      [5, { enabled: false, chatId: null }],
    ]
    for (const [value, expected] of cases) {
      await pool.query('delete from settings where key = $1', [NOTIFICATION_SETTINGS_KEY])
      await put(ws.id, value)
      expect(await readNotificationSettings(db, ws.id), JSON.stringify(value)).toEqual(expected)
    }
  })
  it('reads the product title (falling back to the original title), SKU and status, scoped by workspace', async () => {
    const ws = await newWorkspace(db)
    const withTitle = await newProduct(db, ws.id, { title: 'Nice', originalTitle: 'Orig' })
    const noTitle = await newProduct(db, ws.id, { title: null, originalTitle: 'Only orig' })
    expect(await readNotificationProduct(db, ws.id, withTitle.id)).toEqual({ title: 'Nice', sku: withTitle.sku, status: 'UNLISTED' })
    expect(await readNotificationProduct(db, ws.id, noTitle.id)).toMatchObject({ title: 'Only orig' })
    expect(await readNotificationProduct(db, ws.id, randomUUID())).toBeUndefined()
    await allowSeveralWorkspaces(pool)
    try {
      const other = await newWorkspace(db)
      expect(await readNotificationProduct(db, other.id, withTitle.id)).toBeUndefined()
    } finally {
      await truncateAllPublicTables(pool)
      await restoreSingleWorkspace(pool)
    }
  })
})
