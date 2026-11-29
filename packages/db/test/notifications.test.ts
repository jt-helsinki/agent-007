import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { dbFromPool, type Db } from '../src/index.ts'
import {
  claimNotificationAttempt, enqueueNotification, getNotification, markNotificationSent, markNotificationSuppressed, NOTIFICATION_SETTINGS_KEY,
  NotificationStoreError, reconcilePendingNotifications, releaseNotificationClaim, resendNotification, readNotificationProduct, readNotificationSettings, recordNotificationFailure,
} from '../src/notifications.ts'
import { parsePayload, scrubText, describeError } from '../src/jobs/index.ts'
import { PG, allowSeveralWorkspaces, expectDbError, newProduct, newWorkspace, openDb, restoreSingleWorkspace } from './helpers.ts'
import { testAppRoleUrl, truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { notifications, settings } from '../src/schema/index.ts'

const { db, pool, close } = openDb()
const app = new Pool({ connectionString: testAppRoleUrl(process.env.DATABASE_URL!) })
const appDb: Db = dbFromPool(app)
afterAll(async () => {
  await restoreSingleWorkspace(pool)
  await app.end()
  await close()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
})

const TOKEN = '123456789:AAEhBP0mRsecretsecretsecretsecret_abc'
class Rollback extends Error {}
const queueJobs = async () => (await pool.query(`select j.key, j.payload from graphile_worker._private_jobs j order by j.id`)).rows
const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number
async function world() {
  const ws = await newWorkspace(db)
  const product = await newProduct(db, ws.id, { title: 'Brass candle' })
  return { ws, product }
}
const received = (productId: string, photoCount = 2) => ({ kind: 'product_received' as const, params: { productId, photoCount } })

describe('enqueueNotification', () => {
  it('inserts the row (ids only) and the job in one transaction, with jobKey task:dedupKey', async () => {
    const { ws, product } = await world()
    const out = await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) }))
    expect(out.created).toBe(true)
    expect(out.dedupKey).toBe(`product_received:${product.id}`)
    const [row] = await db.select().from(notifications)
    expect(row).toMatchObject({ id: out.notificationId, kind: 'product_received', channel: 'telegram', deliveryState: 'pending', attempts: 0, title: 'product_received', body: null, entityId: product.id })
    expect(row!.params).toEqual({ productId: product.id, photoCount: 2 })
    expect(JSON.stringify(row)).not.toContain('Brass candle') // the title is read at send time, never stored
    const jobs = await queueJobs()
    expect(jobs).toHaveLength(1)
    expect(jobs[0].key).toBe(`notifications.send:product_received:${product.id}`)
    expect(jobs[0].payload).toEqual({ workspaceId: ws.id, notificationId: out.notificationId })
    expect(await count('job_records')).toBe(1)
  })

  it('a second enqueue of the same logical event creates nothing', async () => {
    const { ws, product } = await world()
    const first = await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id, 1) }))
    const second = await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id, 5) }))
    expect(second).toEqual({ notificationId: first.notificationId, dedupKey: first.dedupKey, created: false })
    expect(await count('notifications')).toBe(1)
    expect(await queueJobs()).toHaveLength(1)
    expect(await count('job_records')).toBe(1)
  })

  it('a different kind, product or AI revision is a different event', async () => {
    const { ws, product } = await world()
    const other = await newProduct(db, ws.id, { title: 'Other' })
    const run = (input: Parameters<typeof enqueueNotification>[1]) => db.transaction((tx) => enqueueNotification(tx, input))
    await run({ workspaceId: ws.id, ...received(product.id) })
    await run({ workspaceId: ws.id, ...received(other.id) })
    await run({ workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id, revision: 'r1' } })
    await run({ workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id, revision: 'r2' } })
    await run({ workspaceId: ws.id, kind: 'ai_failed', params: { productId: product.id, revision: 'r1' } })
    const again = await run({ workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id, revision: 'r1' } })
    expect(again.created).toBe(false)
    expect(await count('notifications')).toBe(5)
    expect(await queueJobs()).toHaveLength(5)
  })

  it('a rollback leaves neither the row nor the job nor the ledger row', async () => {
    const { ws, product } = await world()
    await expect(
      db.transaction(async (tx) => {
        await enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) })
        throw new Rollback('boom')
      }),
    ).rejects.toBeInstanceOf(Rollback)
    expect(await count('notifications')).toBe(0)
    expect(await queueJobs()).toHaveLength(0)
    expect(await count('job_records')).toBe(0)
    // and the event can still be enqueued afterwards
    expect((await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) }))).created).toBe(true)
  })

  it('refuses a product of another workspace, an unknown product and bad params, writing nothing', async () => {
    const { ws, product } = await world()
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    const run = (input: Parameters<typeof enqueueNotification>[1]) => db.transaction((tx) => enqueueNotification(tx, input))
    await expect(run({ workspaceId: other.id, ...received(product.id) })).rejects.toMatchObject({ code: 'product_not_found' })
    await expect(run({ workspaceId: ws.id, ...received(randomUUID()) })).rejects.toBeInstanceOf(NotificationStoreError)
    await expect(run({ workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id } as never })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await count('notifications')).toBe(0)
    expect(await queueJobs()).toHaveLength(0)
    await truncateAllPublicTables(pool)
    await restoreSingleWorkspace(pool)
  })

  it('stores no token-like extra param', async () => {
    const { ws, product } = await world()
    await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id, revision: 'r1', token: TOKEN } as never }))
    const [row] = await db.select().from(notifications)
    expect(JSON.stringify(row)).not.toContain('AAEhBP0m')
    expect(JSON.stringify(await queueJobs())).not.toContain('AAEhBP0m')
  })

  it('works as the least-privilege app role', async () => {
    const { ws, product } = await world()
    const out = await appDb.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) }))
    expect(out.created).toBe(true)
  })
})

describe('the database enforces one notification per event and valid states', () => {
  it('notifications_dedup_unique refuses a duplicate (workspace, channel, dedup key)', async () => {
    const { ws } = await world()
    const row = { workspaceId: ws.id, kind: 'ai_ready', title: 'ai_ready', channel: 'telegram', dedupKey: 'k1' }
    await db.insert(notifications).values(row)
    await expectDbError(db.insert(notifications).values(row), { code: PG.unique, constraint: 'notifications_dedup_unique' })
    await db.insert(notifications).values({ ...row, channel: 'in_app' }) // another channel is another delivery
    await db.insert(notifications).values({ ...row, dedupKey: null }) // no key, no dedup
    await db.insert(notifications).values({ ...row, dedupKey: null })
  })
})

describe('delivery state machine', () => {
  const make = async () => {
    const { ws, product } = await world()
    const out = await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) }))
    return { ws, product, id: out.notificationId }
  }

  it('claims an attempt only while pending, counts it and holds a lease: a second claim is refused until the failure clears it', async () => {
    const { ws, id } = await make()
    expect((await claimNotificationAttempt(db, ws.id, id))?.attempts).toBe(1)
    expect(await claimNotificationAttempt(db, ws.id, id)).toBeUndefined() // leased
    await recordNotificationFailure(db, ws.id, id, new Error('transient'), false)
    expect((await claimNotificationAttempt(db, ws.id, id))?.attempts).toBe(2)
    expect(await markNotificationSent(db, ws.id, id, '77')).toBe(true)
    expect(await claimNotificationAttempt(db, ws.id, id)).toBeUndefined()
  })

  it('the sent-state guard: sent exactly once, the first message id wins, later transitions are refused', async () => {
    const { ws, id } = await make()
    expect(await markNotificationSent(db, ws.id, id, '77')).toBe(true)
    expect(await markNotificationSent(db, ws.id, id, '78')).toBe(false)
    expect(await markNotificationSuppressed(db, ws.id, id, 'disabled')).toBe(false)
    await recordNotificationFailure(db, ws.id, id, new Error('late'), true)
    const row = await getNotification(db, ws.id, id)
    expect(row).toMatchObject({ deliveryState: 'sent', externalMessageId: '77', lastError: null })
    expect(row!.deliveredAt).toBeInstanceOf(Date)
  })

  it('a transient failure keeps it pending with a scrubbed error; a final one marks it failed', async () => {
    const { ws, id } = await make()
    await recordNotificationFailure(db, ws.id, id, new Error(`HTTP 502 for https://api.telegram.org/bot${TOKEN}/sendMessage chat 987654321`), false, ['987654321'])
    let row = await getNotification(db, ws.id, id)
    expect(row!.deliveryState).toBe('pending')
    expect(row!.lastError).toBe('Error: HTTP 502 for [url] chat [redacted]')
    await recordNotificationFailure(db, ws.id, id, new Error(`bad ${TOKEN}`), true)
    row = await getNotification(db, ws.id, id)
    expect(row!.deliveryState).toBe('failed')
    expect(row!.lastError).not.toContain('AAEhBP0m')
    expect(row!.lastError).not.toContain('123456789')
  })

  it('suppression records a reason', async () => {
    const { ws, id } = await make()
    expect(await markNotificationSuppressed(db, ws.id, id, 'disabled')).toBe(true)
    expect(await getNotification(db, ws.id, id)).toMatchObject({ deliveryState: 'suppressed', lastError: 'suppressed: disabled' })
  })

  it('is workspace scoped: another workspace cannot read or change it', async () => {
    const { id } = await make()
    const stranger = randomUUID()
    expect(await getNotification(db, stranger, id)).toBeUndefined()
    expect(await claimNotificationAttempt(db, stranger, id)).toBeUndefined()
    expect(await markNotificationSent(db, stranger, id, '1')).toBe(false)
    expect(await readNotificationProduct(db, stranger, randomUUID())).toBeUndefined()
  })
})

describe('claim lease', () => {
  const make = async () => {
    const { ws, product } = await world()
    const out = await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) }))
    return { ws, id: out.notificationId }
  }
  it('of two concurrent claims exactly one wins', async () => {
    const { ws, id } = await make()
    const results = await Promise.all([claimNotificationAttempt(db, ws.id, id), claimNotificationAttempt(db, ws.id, id), claimNotificationAttempt(db, ws.id, id)])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect((await getNotification(db, ws.id, id))!.attempts).toBe(1)
  })
  it('an expired lease can be claimed again (a crashed worker), a live one cannot', async () => {
    const { ws, id } = await make()
    await claimNotificationAttempt(db, ws.id, id)
    await pool.query(`update notifications set claimed_at = now() - interval '3 minutes' where id = $1`, [id])
    expect(await claimNotificationAttempt(db, ws.id, id)).toBeDefined()
    expect(await claimNotificationAttempt(db, ws.id, id)).toBeUndefined()
    await pool.query(`update notifications set claimed_at = now() - interval '1 minute' where id = $1`, [id])
    expect(await claimNotificationAttempt(db, ws.id, id)).toBeUndefined()
  })
  it('releasing a deferred claim keeps it pending, uncounted, with a reason', async () => {
    const { ws, id } = await make()
    await claimNotificationAttempt(db, ws.id, id)
    await releaseNotificationClaim(db, ws.id, id, 'no sender')
    expect(await getNotification(db, ws.id, id)).toMatchObject({ deliveryState: 'pending', attempts: 0, lastError: 'deferred: no sender' })
    expect(await claimNotificationAttempt(db, ws.id, id)).toBeDefined()
  })
})

describe('concurrent enqueue of one event', () => {
  it('two simultaneous transactions give one row and one job', async () => {
    const { ws, product } = await world()
    const run = () => db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) }))
    const [a, b, c] = await Promise.all([run(), run(), run()])
    expect([a, b, c].filter((r) => r.created)).toHaveLength(1)
    expect(new Set([a.notificationId, b.notificationId, c.notificationId]).size).toBe(1)
    expect(await count('notifications')).toBe(1)
    expect(await queueJobs()).toHaveLength(1)
    expect(await count('job_records')).toBe(1)
  })
})

describe('revival: resend and reconcile', () => {
  const make = async () => {
    const { ws, product } = await world()
    const out = await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) }))
    return { ws, product, id: out.notificationId }
  }
  it('enqueue of the same event after failed or suppressed still returns created:false (a repeat never revives)', async () => {
    const { ws, product, id } = await make()
    await recordNotificationFailure(db, ws.id, id, new Error('x'), true)
    expect((await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) }))).created).toBe(false)
    expect((await getNotification(db, ws.id, id))!.deliveryState).toBe('failed')
    await pool.query(`update notifications set delivery_state = 'suppressed'`)
    expect((await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(product.id) }))).created).toBe(false)
    expect((await getNotification(db, ws.id, id))!.deliveryState).toBe('suppressed')
  })
  it.each(['failed', 'suppressed'])('resend revives a %s row: pending, cleared, a NEW job under a new key', async (state) => {
    const { ws, id } = await make()
    await pool.query(`update notifications set delivery_state = $2, attempts = 4, last_error = 'old' where id = $1`, [id, state])
    const out = await db.transaction((tx) => resendNotification(tx, ws.id, id))
    expect(out).toEqual({ resent: true })
    expect(await getNotification(db, ws.id, id)).toMatchObject({ deliveryState: 'pending', attempts: 0, lastError: null })
    const keys = (await queueJobs()).map((j) => j.key as string)
    expect(keys).toHaveLength(2)
    expect(keys[0]).toMatch(/^notifications\.send:product_received:[0-9a-f-]{36}$/)
    expect(keys[1]).toMatch(/^notifications\.send:product_received:[0-9a-f-]{36}:resend\d+$/)
  })
  it('resend leaves sent and pending rows alone and refuses another workspace', async () => {
    const { ws, id } = await make()
    expect(await db.transaction((tx) => resendNotification(tx, ws.id, id))).toEqual({ resent: false }) // pending
    await markNotificationSent(db, ws.id, id, '1')
    expect(await db.transaction((tx) => resendNotification(tx, ws.id, id))).toEqual({ resent: false }) // sent
    await expect(db.transaction((tx) => resendNotification(tx, randomUUID(), id))).rejects.toMatchObject({ code: 'not_found' })
    expect(await queueJobs()).toHaveLength(1)
  })
  it('reconcile re-enqueues a stranded pending row, and only that', async () => {
    const { ws, product, id } = await make()
    const other = await newProduct(db, ws.id, { title: 'Other' })
    const live = await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, ...received(other.id) }))
    const leased = await db.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id, revision: 'r1' } }))
    await claimNotificationAttempt(db, ws.id, leased.notificationId)
    // strand the first one: its job vanished (and its ledger row ended)
    await pool.query(`delete from graphile_worker._private_jobs where key = $1`, [`notifications.send:product_received:${product.id}`])
    await pool.query(`update job_records set status = 'failed' where entity_id = $1`, [id])
    await pool.query(`delete from graphile_worker._private_jobs where key = $1`, [`notifications.send:${leased.dedupKey}`])
    await pool.query(`update job_records set status = 'succeeded' where entity_id = $1`, [leased.notificationId])
    expect(await reconcilePendingNotifications(db)).toBe(1) // not the live one, not the leased one
    expect(await reconcilePendingNotifications(db)).toBe(0) // nothing new: the stranded row now has a live job
    const keys = (await queueJobs()).map((j) => j.key as string)
    expect(keys.some((k) => k.startsWith(`notifications.send:product_received:${product.id}:rec`))).toBe(true)
    expect(keys.some((k) => k.includes(live.dedupKey))).toBe(true)
  })
})

describe('bot token scrubbing', () => {
  const T = '123456789:AAEhBP0mRsecretsecretsecretsecret_abc'
  it.each([
    [`failed ${T}`, 'failed [redacted]'],
    [`bot${T}`, '[redacted]'],
    [`POST /bot${T}/sendMessage failed`, 'POST /[redacted]/sendMessage failed'],
    [`x${T}y`, 'x[redacted]'],
    [`https://api.telegram.org/bot${T}/sendMessage`, '[url]'],
    [`token=${T}`, 'token=[redacted]'],
  ])('%s', (input, expected) => {
    const out = scrubText(input)
    expect(out).not.toContain('AAEhBP0m')
    expect(out).not.toContain('123456789')
    expect(out).toBe(expected)
  })
  it('describeError keeps the error name', () => {
    expect(describeError(new TypeError(`/bot${T}/getMe`))).toBe('TypeError: /[redacted]/getMe')
  })
})

describe('settings and product reads', () => {
  it('missing, disabled or malformed settings mean disabled; a valid one yields the chat id', async () => {
    const { ws } = await world()
    expect(await readNotificationSettings(db, ws.id)).toEqual({ enabled: false, chatId: null })
    const put = async (value: unknown) => {
      await db.delete(settings)
      await db.insert(settings).values({ workspaceId: ws.id, key: NOTIFICATION_SETTINGS_KEY, value })
      return readNotificationSettings(db, ws.id)
    }
    expect(await put({ enabled: false, chatId: '42' })).toEqual({ enabled: false, chatId: null })
    expect(await put({ enabled: true })).toEqual({ enabled: false, chatId: null })
    expect(await put({ enabled: true, chatId: 'abc' })).toEqual({ enabled: false, chatId: null })
    expect(await put({ enabled: 'true', chatId: '42' })).toEqual({ enabled: false, chatId: null })
    expect(await put({ enabled: true, chatId: '-1001234' })).toEqual({ enabled: true, chatId: '-1001234' })
  })
  it('reads title (falling back to the original) and sku of a product in the workspace', async () => {
    const { ws, product } = await world()
    expect(await readNotificationProduct(db, ws.id, product.id)).toEqual({ title: 'Brass candle', sku: product.sku, status: 'UNLISTED' })
    const plain = await newProduct(db, ws.id, { title: null, originalTitle: 'Original' })
    expect((await readNotificationProduct(db, ws.id, plain.id))?.title).toBe('Original')
  })
})

describe('the notifications.send catalogue entry', () => {
  it('accepts only workspaceId and notificationId (uuids) and refuses anything else', () => {
    const ok = { workspaceId: randomUUID(), notificationId: randomUUID() }
    expect(parsePayload('notifications.send', ok)).toEqual(ok)
    expect(() => parsePayload('notifications.send', { ...ok, text: 'hello' })).toThrow()
    expect(() => parsePayload('notifications.send', { ...ok, token: TOKEN })).toThrow()
    expect(() => parsePayload('notifications.send', { notificationId: ok.notificationId })).toThrow()
    expect(() => parsePayload('notifications.send', { ...ok, notificationId: 'not-a-uuid' })).toThrow()
  })
})
