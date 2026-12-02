// Task OPS01 on real PostgreSQL: the automation centre's reads (job history, detail, correlation, overview, alerts, failed files) and its explicit, audited writes
// (safe retry, resend, repairs). Run through the DML-only app role where it matters.
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { dbFromPool, schema, type Db } from '../src/index.ts'
import {
  getCorrelation, getJobDetail, listAlerts, listFailedFiles, listJobHistory, readAutomationOverview, repairJobLedger, repairMedia, repairNotifications, resendAlert, retryFailedFile, retryJob,
} from '../src/automation.ts'
import { enqueueJob } from '../src/jobs/index.ts'
import { enqueueNotification } from '../src/notifications.ts'
import { recordRetryEvent } from '../src/retry-ledger.ts'
import { recordRateLimit } from '../src/rate-limit.ts'
import { testAppRoleUrl, truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { newAccount, newProduct, newUser, newWorkspace, openDb } from './helpers.ts'

const owner = openDb()
const app = new Pool({ connectionString: testAppRoleUrl(process.env.DATABASE_URL!), max: 6 })
const appDb: Db = dbFromPool(app)
const { db, pool } = owner

beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
})
afterAll(async () => {
  await app.end()
  await owner.close()
})

async function world() {
  const ws = await newWorkspace(db)
  const user = await newUser(db)
  return { ws, user, actor: { workspaceId: ws.id, userId: user.id, correlationId: randomUUID() } }
}
const ping = (workspaceId: string, over: Record<string, unknown> = {}) => appDb.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'system.ping', payload: {}, ...over }))
/** Makes a job fail for good, as the worker wrapper does: the queue row is exhausted and keeps its payload, the ledger row is failed with a text. */
async function exhaust(queueJobId: string, lastError = 'TaskError: ECONNREFUSED https://api.example.test/secret-path?token=abc') {
  await pool.query(`update graphile_worker._private_jobs set attempts = max_attempts, last_error = 'queue text' where id = $1`, [queueJobId])
  await pool.query(`update job_records set status = 'failed', attempts = max_attempts, last_error = $2, finished_at = now() where queue_job_id = $1`, [queueJobId, lastError])
}
const queueRow = async (id: string) => (await pool.query(`select attempts, max_attempts, locked_at from graphile_worker._private_jobs where id = $1`, [id])).rows[0]
const auditActions = async () => (await pool.query(`select action from audit_logs order by occurred_at, id`)).rows.map((r) => r.action as string)

describe('job history', () => {
  it('lists newest first with fixed codes only, filters by view, status, type, account and correlation, and pages', async () => {
    const { ws } = await world()
    const acct = await newAccount(db, ws.id)
    const a = await ping(ws.id, { correlationId: 'corr-1', queueName: `acct:${acct.id}` })
    const b = await ping(ws.id, { correlationId: 'corr-2' })
    await ping(ws.id)
    await exhaust(a.queueJobId)
    await pool.query(`update job_records set status = 'succeeded', finished_at = now() where queue_job_id = $1`, [b.queueJobId])
    await recordRetryEvent(db, { workspaceId: ws.id, jobType: 'system.ping', queueJobId: a.queueJobId, attempt: 3, maxAttempts: 3, reasonCode: 'timeout', outcome: 'exhausted' })

    const all = await listJobHistory(appDb, { workspaceId: ws.id })
    expect(all.total).toBe(3)
    const failed = all.items.find((j) => j.status === 'failed')!
    expect(failed.errorCode).toBe('timeout') // the latest retry event wins
    expect(failed.account).toEqual({ id: acct.id, name: acct.displayName })
    expect(JSON.stringify(all)).not.toMatch(/ECONNREFUSED|secret-path|token=abc|queue text/)
    expect((await listJobHistory(appDb, { workspaceId: ws.id, view: 'attention' })).items.map((j) => j.id)).toEqual([failed.id])
    expect((await listJobHistory(appDb, { workspaceId: ws.id, view: 'active' })).total).toBe(1)
    expect((await listJobHistory(appDb, { workspaceId: ws.id, view: 'finished' })).total).toBe(2)
    expect((await listJobHistory(appDb, { workspaceId: ws.id, status: 'succeeded' })).total).toBe(1)
    expect((await listJobHistory(appDb, { workspaceId: ws.id, jobType: 'orders.schedule' })).total).toBe(0)
    expect((await listJobHistory(appDb, { workspaceId: ws.id, accountId: acct.id })).total).toBe(1)
    expect((await listJobHistory(appDb, { workspaceId: ws.id, correlationId: 'corr-2' })).items).toHaveLength(1)
    const p2 = await listJobHistory(appDb, { workspaceId: ws.id, pageSize: 2, page: 2 })
    expect(p2.items).toHaveLength(1)
    expect(p2.total).toBe(3)
    expect((await listJobHistory(appDb, { workspaceId: ws.id, pageSize: 2, page: 9 })).total).toBe(3)
  })

  it('without a retry event, a failed job shows a code from its ledger line: lost, adopted or handler_error, never the text', async () => {
    const { ws } = await world()
    for (const text of ['ReconcileLost: x', 'ReconcileAdopted: y', 'Error: password=hunter2']) {
      const j = await ping(ws.id)
      await pool.query(`update job_records set status = 'failed', last_error = $2 where queue_job_id = $1`, [j.queueJobId, text])
    }
    const codes = (await listJobHistory(appDb, { workspaceId: ws.id })).items.map((j) => j.errorCode).sort()
    expect(codes).toEqual(['handler_error', 'queue_adopted', 'queue_lost'])
  })

  it('is scoped to the workspace', async () => {
    const { ws } = await world()
    await ping(ws.id)
    expect((await listJobHistory(appDb, { workspaceId: randomUUID() })).total).toBe(0)
  })

  it('shows how long a due job has waited, and nothing for a future one', async () => {
    const { ws } = await world()
    const due = await ping(ws.id)
    await ping(ws.id, { runAt: new Date(Date.now() + 3_600_000) })
    await pool.query(`update job_records set run_at = now() - interval '90 seconds' where queue_job_id = $1`, [due.queueJobId])
    const rows = (await listJobHistory(appDb, { workspaceId: ws.id })).items
    expect(rows.filter((r) => r.waitingSeconds !== null).map((r) => r.waitingSeconds! >= 90)).toEqual([true])
  })
})

describe('retryJob (safe retry)', () => {
  it('moves a failed job back with its own payload and correlation id, audits once, and a repeat changes nothing', async () => {
    const { ws, actor } = await world()
    const j = await ping(ws.id, { correlationId: 'sale-77' })
    await exhaust(j.queueJobId)
    const before = await queueRow(j.queueJobId)
    expect(before.attempts).toBe(before.max_attempts)

    const r = await retryJob(appDb, { ...actor, jobId: j.ledgerId })
    expect(r).toEqual({ ok: true, jobId: j.ledgerId, correlationId: 'sale-77' })
    expect((await queueRow(j.queueJobId)).attempts).toBe(0)
    const [row] = await db.select().from(schema.jobRecords).where(eq(schema.jobRecords.id, j.ledgerId))
    expect(row).toMatchObject({ status: 'queued', attempts: 0, lastError: null, finishedAt: null, correlationId: 'sale-77', queueJobId: j.queueJobId })
    expect(await auditActions()).toEqual(['automation.job.retry'])
    const [audit] = await db.select().from(schema.auditLogs)
    expect(audit).toMatchObject({ targetType: 'job_record', targetId: j.ledgerId, actorType: 'user', correlationId: actor.correlationId })
    expect(JSON.stringify(audit!.change)).not.toMatch(/ECONNREFUSED|secret/)
    expect((await pool.query(`select count(*)::int as n from graphile_worker._private_jobs`)).rows[0].n, 'nothing was enqueued').toBe(1)

    expect(await retryJob(appDb, { ...actor, jobId: j.ledgerId })).toEqual({ ok: false, code: 'not_failed' })
    expect(await auditActions()).toHaveLength(1)
  })

  it('two clicks at once retry it once', async () => {
    const { ws, actor } = await world()
    const j = await ping(ws.id)
    await exhaust(j.queueJobId)
    const results = await Promise.all([retryJob(appDb, { ...actor, jobId: j.ledgerId }), retryJob(appDb, { ...actor, jobId: j.ledgerId })])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(await auditActions()).toHaveLength(1)
  })

  it('refuses: another workspace, a job not failed, a job gone from the queue, a locked job, an unknown task', async () => {
    const { ws, actor } = await world()
    const j = await ping(ws.id)
    expect(await retryJob(appDb, { ...actor, workspaceId: randomUUID(), jobId: j.ledgerId })).toEqual({ ok: false, code: 'not_found' })
    expect(await retryJob(appDb, { ...actor, jobId: randomUUID() })).toEqual({ ok: false, code: 'not_found' })
    expect(await retryJob(appDb, { ...actor, jobId: j.ledgerId })).toEqual({ ok: false, code: 'not_failed' })
    await exhaust(j.queueJobId)
    await pool.query(`update graphile_worker._private_jobs set locked_at = now(), locked_by = 'worker-x' where id = $1`, [j.queueJobId])
    expect(await retryJob(appDb, { ...actor, jobId: j.ledgerId })).toEqual({ ok: false, code: 'job_busy' })
    await pool.query(`delete from graphile_worker._private_jobs where id = $1`, [j.queueJobId])
    expect(await retryJob(appDb, { ...actor, jobId: j.ledgerId })).toEqual({ ok: false, code: 'no_queue_job' })
    const [odd] = await db.insert(schema.jobRecords).values({ workspaceId: ws.id, jobType: 'unknown', status: 'failed', queueJobId: '999999' }).returning()
    expect(await retryJob(appDb, { ...actor, jobId: odd!.id })).toEqual({ ok: false, code: 'unknown_task' })
    expect(await auditActions(), 'a refusal writes nothing').toEqual([])
  })

  it('a job with an operation intent is retried only while the intent is open; uncertain and closed intents are refused', async () => {
    const { ws, actor } = await world()
    const mk = async (status: string) => {
      const [intent] = await db.insert(schema.operationIntents).values({ workspaceId: ws.id, operationKey: `k-${randomUUID()}`, operationType: 'publish', targetType: 'listing', status }).returning()
      const j = await ping(ws.id, { operationIntentId: intent!.id })
      await exhaust(j.queueJobId)
      return j
    }
    const uncertain = await mk('uncertain')
    const done = await mk('succeeded')
    const open = await mk('in_progress')
    expect(await retryJob(appDb, { ...actor, jobId: uncertain.ledgerId })).toEqual({ ok: false, code: 'intent_uncertain' })
    expect(await retryJob(appDb, { ...actor, jobId: done.ledgerId })).toEqual({ ok: false, code: 'intent_not_open' })
    expect((await retryJob(appDb, { ...actor, jobId: open.ledgerId })).ok).toBe(true)
    // the intent itself is untouched by the retry
    expect((await db.select().from(schema.operationIntents).where(and(eq(schema.operationIntents.workspaceId, ws.id), eq(schema.operationIntents.status, 'uncertain')))).length).toBe(1)
  })
})

describe('job detail and correlation', () => {
  it('shows the retry events, the intent, whether a retry is allowed, and links everything by the correlation id', async () => {
    const { ws, user, actor } = await world()
    const corr = 'sale-42'
    const product = await newProduct(db, ws.id)
    const [intent] = await db.insert(schema.operationIntents).values({ workspaceId: ws.id, operationKey: 'k1', operationType: 'delist', targetType: 'listing', status: 'pending', lastError: 'rate_limited' }).returning()
    const j = await ping(ws.id, { correlationId: corr, operationIntentId: intent!.id })
    await exhaust(j.queueJobId)
    await recordRetryEvent(db, { workspaceId: ws.id, jobType: 'system.ping', queueJobId: j.queueJobId, attempt: 1, maxAttempts: 3, reasonCode: 'rate_limited', outcome: 'retry_scheduled', nextRunAt: new Date() })
    const n = await appDb.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'product_received', params: { productId: product.id, photoCount: 1 }, correlationId: corr }))
    await db.insert(schema.auditLogs).values({ workspaceId: ws.id, actorType: 'user', actorUserId: user.id, action: 'sale.commit', targetType: 'order_line', targetId: 'x', correlationId: corr, change: { title: 'Secret title' } })

    const detail = (await getJobDetail(appDb, ws.id, j.ledgerId))!
    expect(detail.retry).toEqual({ allowed: true })
    expect(detail.retries).toHaveLength(1)
    expect(detail.retries[0]).toMatchObject({ reasonCode: 'rate_limited', outcome: 'retry_scheduled' })
    expect(detail.intent).toMatchObject({ operationType: 'delist', status: 'pending', errorCode: 'rate_limited' })
    expect(await getJobDetail(appDb, randomUUID(), j.ledgerId)).toBeNull()

    const c = (await getCorrelation(appDb, ws.id, corr))!
    expect(c.jobs.map((x) => x.jobType).sort()).toEqual(['notifications.send', 'system.ping'])
    expect(c.intents.map((i) => i.id)).toEqual([intent!.id])
    expect(c.audit.map((a) => a.action)).toEqual(['sale.commit'])
    expect(c.notifications.map((x) => x.id)).toEqual([n.notificationId])
    expect(JSON.stringify(c)).not.toMatch(/Secret title/)
    expect(await getCorrelation(appDb, ws.id, 'unknown-corr')).toBeNull()
    expect(await getCorrelation(appDb, ws.id, 'bad id with spaces')).toBeNull()
    expect(await getCorrelation(appDb, randomUUID(), corr)).toBeNull()
    void actor
  })
})

describe('overview', () => {
  it('counts the queue, the lag, the open intents, notifications, media and active rate limits; omits ended limits and unknown accounts', async () => {
    const { ws } = await world()
    const acct = await newAccount(db, ws.id)
    const other = await newAccount(db, ws.id)
    const due = await ping(ws.id)
    const retrying = await ping(ws.id)
    const failed = await ping(ws.id)
    const running = await ping(ws.id)
    await pool.query(`update job_records set run_at = now() - interval '5 minutes' where queue_job_id = $1`, [due.queueJobId])
    await pool.query(`update job_records set attempts = 2 where queue_job_id = $1`, [retrying.queueJobId])
    await exhaust(failed.queueJobId)
    await pool.query(`update job_records set status = 'running', started_at = now() - interval '2 hours' where queue_job_id = $1`, [running.queueJobId])
    await db.insert(schema.operationIntents).values([
      { workspaceId: ws.id, operationKey: 'u', operationType: 'publish', targetType: 'listing', status: 'uncertain' },
      { workspaceId: ws.id, operationKey: 'o', operationType: 'publish', targetType: 'listing', status: 'pending' },
    ])
    await recordRateLimit(appDb, { workspaceId: ws.id, accountId: acct.id, code: 'rate_limited', hintSeconds: 600, random: () => 0 })
    await recordRateLimit(appDb, { workspaceId: ws.id, accountId: other.id, code: 'unavailable', hintSeconds: 10, now: new Date(Date.now() - 3_600_000), random: () => 0 })
    await db.insert(schema.settings).values({ workspaceId: ws.id, key: `ratelimit.${randomUUID()}`, value: { until: new Date(Date.now() + 60_000).toISOString(), at: new Date().toISOString(), consecutive: 1, code: 'rate_limited' } })
    await db.insert(schema.settings).values({ workspaceId: ws.id, key: 'telegram.offset', value: { next: 5 } })

    const o = await readAutomationOverview(appDb, ws.id)
    expect(o.jobs).toMatchObject({ queued: 2, running: 1, retrying: 1, failed: 1, failedLastDay: 1, longRunning: 1 })
    expect(o.jobs.dueWaiting).toBe(2)
    expect(o.jobs.oldestDueSeconds!).toBeGreaterThanOrEqual(300)
    expect(o.intents).toMatchObject({ uncertain: 1, open: 1 })
    expect(o.rateLimits).toHaveLength(1)
    expect(o.rateLimits[0]).toMatchObject({ accountId: acct.id, code: 'rate_limited', consecutive: 1 })
    expect(JSON.stringify(o)).not.toMatch(/telegram/)
    expect((await readAutomationOverview(appDb, randomUUID())).jobs.queued).toBe(0)
  })

  it('reports reconciliation runs, retry events and the 24 h retry summary with codes only', async () => {
    const { ws } = await world()
    const acct = await newAccount(db, ws.id)
    await db.insert(schema.reconciliationRuns).values({ workspaceId: ws.id, accountId: acct.id, lastCode: 'ok', lastFinishedAt: new Date(), lastSuccessAt: new Date() })
    await recordRetryEvent(db, { workspaceId: ws.id, jobType: 'orders.poll_account', accountId: acct.id, attempt: 1, maxAttempts: 3, reasonCode: 'rate_limited', outcome: 'deferred' })
    await recordRetryEvent(db, { workspaceId: ws.id, jobType: 'orders.poll_account', accountId: acct.id, attempt: 3, maxAttempts: 3, reasonCode: 'timeout', outcome: 'exhausted' })
    const o = await readAutomationOverview(appDb, ws.id)
    expect(o.reconciliation).toMatchObject([{ accountId: acct.id, lastCode: 'ok' }])
    expect(o.retries.map((r) => r.reasonCode).sort()).toEqual(['rate_limited', 'timeout'])
    expect(o.retrySummary).toEqual({ events: 2, deferred: 1, exhausted: 1 })
  })
})

describe('alerts, failed photos and their retries', () => {
  async function failedAlert(ws: { id: string }, productId: string, state: 'failed' | 'suppressed' = 'failed') {
    const n = await appDb.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'product_received', params: { productId, photoCount: 1 } }))
    await pool.query(`update notifications set delivery_state = $2, last_error = $3, attempts = 4 where id = $1`, [n.notificationId, state, 'TelegramError: chat 123456 not found'])
    await pool.query(`update job_records set status = 'failed' where entity_id = $1`, [n.notificationId])
    return n.notificationId
  }

  it('lists alerts with a state, a fixed error code and whether they can be resent; the attention view leaves sent ones out', async () => {
    const { ws } = await world()
    const product = await newProduct(db, ws.id)
    const id = await failedAlert(ws, product.id)
    const sent = await appDb.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'ai_ready', params: { productId: product.id, revision: '1' } }))
    await pool.query(`update notifications set delivery_state = 'sent', delivered_at = now() where id = $1`, [sent.notificationId])
    const all = await listAlerts(appDb, { workspaceId: ws.id })
    expect(all.total).toBe(2)
    const f = all.items.find((a) => a.id === id)!
    expect(f).toMatchObject({ deliveryState: 'failed', attempts: 4, canResend: true, errorCode: 'unknown' })
    expect(JSON.stringify(all)).not.toMatch(/123456|TelegramError|Secret/)
    expect(all.items.find((a) => a.id === sent.notificationId)).toMatchObject({ canResend: false, errorCode: null })
    expect((await listAlerts(appDb, { workspaceId: ws.id, view: 'attention' })).items.map((a) => a.id)).toEqual([id])
    expect((await listAlerts(appDb, { workspaceId: ws.id, page: 5 })).total).toBe(2)
    expect((await listAlerts(appDb, { workspaceId: randomUUID() })).total).toBe(0)
  })

  it('resends a failed alert once with an audit event; a sent or unknown one is left alone', async () => {
    const { ws, actor } = await world()
    const product = await newProduct(db, ws.id)
    const id = await failedAlert(ws, product.id)
    expect(await resendAlert(appDb, { ...actor, notificationId: id })).toEqual({ ok: true, resent: true })
    expect((await db.select().from(schema.notifications).where(eq(schema.notifications.id, id)))[0]).toMatchObject({ deliveryState: 'pending', attempts: 0, lastError: null })
    expect(await resendAlert(appDb, { ...actor, notificationId: id })).toEqual({ ok: true, resent: false })
    expect(await resendAlert(appDb, { ...actor, notificationId: randomUUID() })).toEqual({ ok: false, code: 'not_found' })
    expect(await resendAlert(appDb, { ...actor, workspaceId: randomUUID(), notificationId: id })).toEqual({ ok: false, code: 'not_found' })
    expect(await auditActions()).toEqual(['automation.alert.resend'])
  })

  it('lists failed Telegram files by code and retries only a retryable one, with an audit event', async () => {
    const { ws, actor } = await world()
    const product = await newProduct(db, ws.id)
    const [sub] = await db.insert(schema.telegramSubmissions).values({ workspaceId: ws.id, chatId: 1n, senderId: 1n, state: 'product_created', productId: product.id }).returning()
    const [msg] = await db.insert(schema.telegramMessages).values({ workspaceId: ws.id, submissionId: sub!.id, updateId: 1n, chatId: 1n, messageId: 1n }).returning()
    const mk = async (fileId: string, lastError: string) => (await db.insert(schema.telegramFiles).values({ workspaceId: ws.id, messageId: msg!.id, fileId, downloadState: 'failed', lastError }).returning())[0]!
    const net = await mk('f1', 'network')
    const closed = await mk('f2', 'product_closed')
    await mk('f3', 'something with spaces and a URL https://x.test')
    const files = await listFailedFiles(appDb, ws.id)
    expect(files).toHaveLength(3)
    expect(files.find((f) => f.id === net.id)).toMatchObject({ reason: 'network', retryable: true })
    expect(files.find((f) => f.id === closed.id)).toMatchObject({ reason: 'product_closed', retryable: false })
    expect(files.find((f) => f.reason === 'unknown')).toBeDefined()
    expect(JSON.stringify(files)).not.toMatch(/https/)
    expect(await retryFailedFile(appDb, { ...actor, fileId: closed.id })).toEqual({ ok: false, code: 'not_retryable' })
    expect(await retryFailedFile(appDb, { ...actor, fileId: randomUUID() })).toEqual({ ok: false, code: 'not_found' })
    expect(await retryFailedFile(appDb, { ...actor, fileId: net.id })).toEqual({ ok: true })
    expect(await retryFailedFile(appDb, { ...actor, fileId: net.id })).toEqual({ ok: false, code: 'not_failed' })
    expect(await auditActions()).toEqual(['automation.file.retry'])
    expect((await pool.query(`select count(*)::int as n from job_records where job_type = 'media.download_file'`)).rows[0].n).toBe(1)
  })
})

describe('repairs', () => {
  it('repairJobLedger fixes a vanished queue job and audits the counts; repeating finds nothing', async () => {
    const { ws, actor } = await world()
    const j = await ping(ws.id)
    await pool.query(`delete from graphile_worker._private_jobs where id = $1`, [j.queueJobId])
    expect(await repairJobLedger(appDb, actor)).toEqual({ kind: 'job_ledger', counts: { lost: 1, exhausted: 0, requeued: 0, adopted: 0, untracked: 0 } })
    expect((await db.select().from(schema.jobRecords))[0]).toMatchObject({ status: 'failed' })
    expect((await repairJobLedger(appDb, actor)).counts.lost).toBe(0)
    expect(await auditActions()).toEqual(['automation.repair.job_ledger', 'automation.repair.job_ledger'])
  })

  it('repairNotifications re-queues a pending notification with no job; repairMedia has nothing to do on an empty workspace', async () => {
    const { ws, actor } = await world()
    const product = await newProduct(db, ws.id)
    const n = await appDb.transaction((tx) => enqueueNotification(tx, { workspaceId: ws.id, kind: 'product_received', params: { productId: product.id, photoCount: 1 } }))
    await pool.query(`delete from graphile_worker._private_jobs`)
    await pool.query(`update job_records set status = 'failed' where entity_id = $1`, [n.notificationId])
    expect(await repairNotifications(appDb, actor)).toEqual({ kind: 'notifications', counts: { notifications: 1 } })
    expect((await repairNotifications(appDb, actor)).counts.notifications).toBe(0)
    expect(await repairMedia(appDb, actor)).toEqual({ kind: 'media', counts: { downloads: 0, derives: 0 } })
    expect((await auditActions()).filter((a) => a.startsWith('automation.repair.'))).toHaveLength(3)
  })
})
