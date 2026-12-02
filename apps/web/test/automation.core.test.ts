// Task OPS01, web layer on real PostgreSQL: the automation reads as JSON-safe DTOs with codes only, the owner's retry / resend / repair actions through the core functions,
// input schemas (untrusted input) and workspace denial. The stateful rules are proven in packages/db/test/automation.test.ts.
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { enqueueJob, getDb, schema } from '@marketplace/db'
import {
  getAutomationOverviewCore, getCorrelationCore, getJobDetailCore, listAlertsCore, listFailedFilesCore, listJobsCore, resendAlertCore, retryFailedFileCore, retryJobCore, runRepairCore,
} from '../src/server/automation.core'
import { QUEUE_LAG_ALERT_SECONDS, automationAttention } from '../src/server/automation-dto'
import { correlationInput, fileIdInput, jobIdInput, listAlertsInput, listJobsInput, notificationIdInput, repairInput } from '../src/server/automation-schemas'
import { toClientError } from '../src/server/fn-errors'
import type { Ctx } from '../src/server/products.core'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  await db.execute(sql`truncate graphile_worker._private_jobs cascade`)
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

const code = async (p: Promise<unknown>) => (await p.then(() => null, (e) => toClientError('t', e))) as (Error & { status?: number }) | null
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v))
const ping = (c: Ctx = ctx, over: Record<string, unknown> = {}) => db.transaction((tx) => enqueueJob(tx, { workspaceId: c.workspace.id, task: 'system.ping', payload: {}, ...over }))
async function fail(queueJobId: string) {
  await db.execute(sql`update graphile_worker._private_jobs set attempts = max_attempts where id = ${queueJobId}::bigint`)
  await db.update(schema.jobRecords).set({ status: 'failed', lastError: 'TaskError: https://secret.example.test/x?token=abc', finishedAt: new Date() }).where(eq(schema.jobRecords.queueJobId, queueJobId))
}

describe('input schemas', () => {
  const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => s.safeParse(v).success
  it('are strict, take no workspace id, bound every number and use closed lists', () => {
    const id = randomUUID()
    expect(ok(listJobsInput, {})).toBe(true)
    expect(ok(listJobsInput, { workspaceId: id })).toBe(false)
    expect(ok(listJobsInput, { pageSize: 51 })).toBe(false)
    expect(ok(listJobsInput, { page: 0 })).toBe(false)
    expect(ok(listJobsInput, { view: 'nope' })).toBe(false)
    expect(ok(listJobsInput, { status: 'failed', view: 'attention', jobType: 'orders.poll_account', accountId: id, correlationId: 'sale-1' })).toBe(true)
    expect(ok(listJobsInput, { jobType: "orders'; drop table" })).toBe(false)
    expect(ok(listJobsInput, { correlationId: 'has space' })).toBe(false)
    expect(ok(listJobsInput, { accountId: 'not-a-uuid' })).toBe(false)
    expect(ok(jobIdInput, { jobId: id })).toBe(true)
    expect(ok(jobIdInput, { jobId: id, workspaceId: id })).toBe(false)
    expect(ok(jobIdInput, { jobId: '1' })).toBe(false)
    expect(ok(correlationInput, { correlationId: 'x'.repeat(101) })).toBe(false)
    expect(ok(listAlertsInput, { view: 'attention' })).toBe(true)
    expect(ok(listAlertsInput, { view: 'sent' })).toBe(false)
    expect(ok(notificationIdInput, { notificationId: 'x' })).toBe(false)
    expect(ok(fileIdInput, { fileId: id })).toBe(true)
    expect(ok(repairInput, { kind: 'media' })).toBe(true)
    expect(ok(repairInput, { kind: 'drop_everything' })).toBe(false)
  })
})

describe('reads', () => {
  it('lists jobs as plain JSON with a code and no error text, and shows a detail with its retry permission', async () => {
    const j = await ping(ctx, { correlationId: 'sale-9' })
    await fail(j.queueJobId)
    const list = json(await listJobsCore(db, ctx, listJobsInput.parse({ view: 'attention' })))
    expect(list.total).toBe(1)
    expect(list.items[0]).toMatchObject({ id: j.ledgerId, status: 'failed', errorCode: 'handler_error', correlationId: 'sale-9' })
    expect(JSON.stringify(list)).not.toMatch(/secret\.example|token=abc/)
    const detail = json(await getJobDetailCore(db, ctx, j.ledgerId))
    expect(detail.retry).toEqual({ allowed: true })
    const corr = json(await getCorrelationCore(db, ctx, 'sale-9'))
    expect(corr.jobs).toHaveLength(1)
  })

  it('answers not_found (404) for an id of another workspace or no id, and an unknown correlation id', async () => {
    const j = await ping()
    const other = await secondWorkspace()
    const foreign: Ctx = { ...ctx, workspace: other }
    expect((await code(getJobDetailCore(db, foreign, j.ledgerId)))?.message).toBe('not_found')
    expect((await code(getJobDetailCore(db, ctx, randomUUID())))?.status).toBe(404)
    expect((await code(getCorrelationCore(db, ctx, 'nothing-here')))?.message).toBe('not_found')
    expect((await listJobsCore(db, foreign, listJobsInput.parse({}))).total).toBe(0)
    expect((await listAlertsCore(db, foreign, listAlertsInput.parse({}))).total).toBe(0)
    expect(await listFailedFilesCore(db, foreign)).toEqual([])
  })

  it('builds the overview with the health facts and the attention codes, as JSON', async () => {
    const j = await ping()
    await fail(j.queueJobId)
    await db.insert(schema.operationIntents).values({ workspaceId: ctx.workspace.id, operationKey: 'u', operationType: 'publish', targetType: 'listing', status: 'uncertain' })
    const o = json(await getAutomationOverviewCore(db, ctx))
    expect(o.health.worker.state).toBe('none')
    expect(o.attention.map((a: { code: string }) => a.code)).toEqual(['jobs_failed', 'intents_uncertain'])
    expect(o.jobs.failed).toBe(1)
    expect(Object.keys(o.health)).toContain('sync')
  })

  it('derives attention from counts: lag only from five minutes, stuck, failed alerts and photos, rate limits as information', () => {
    const base = {
      now: new Date(), jobs: { queued: 0, running: 0, retrying: 0, failed: 0, succeededLastDay: 0, failedLastDay: 0, dueWaiting: 3, oldestDueSeconds: QUEUE_LAG_ALERT_SECONDS - 1, longRunning: 0 }, rateLimits: [],
      intents: { uncertain: 0, open: 0, failedLastWeek: 0 }, notifications: { pending: 0, failed: 0, suppressed: 0, sentLastDay: 0 }, media: { filesPending: 0, filesFailed: 0, imagesPending: 0, imagesFailed: 0 },
      reconciliation: [], retries: [], retrySummary: { events: 0, deferred: 0, exhausted: 0 },
    }
    expect(automationAttention(base)).toEqual([])
    expect(automationAttention({ ...base, jobs: { ...base.jobs, oldestDueSeconds: QUEUE_LAG_ALERT_SECONDS } })).toEqual([{ code: 'queue_lag', severity: 'warning', count: 3 }])
    expect(automationAttention({
      ...base, jobs: { ...base.jobs, longRunning: 1 }, notifications: { ...base.notifications, failed: 2 }, media: { ...base.media, filesFailed: 1, imagesFailed: 2 },
      rateLimits: [{ accountId: 'a', accountName: 'A', code: 'rate_limited', until: new Date(), consecutive: 1 }],
    }).map((a) => [a.code, a.severity, a.count])).toEqual([['jobs_stuck', 'warning', 1], ['alerts_failed', 'warning', 2], ['photos_failed', 'warning', 3], ['rate_limited', 'info', 1]])
  })
})

describe('actions', () => {
  it('retries a failed job once and records who did it; another workspace cannot', async () => {
    const j = await ping()
    await fail(j.queueJobId)
    const other = await secondWorkspace()
    expect(await retryJobCore(db, { ...ctx, workspace: other }, j.ledgerId)).toEqual({ ok: false, code: 'not_found' })
    expect(await retryJobCore(db, ctx, j.ledgerId)).toMatchObject({ ok: true, jobId: j.ledgerId })
    expect(await retryJobCore(db, ctx, j.ledgerId)).toEqual({ ok: false, code: 'not_failed' })
    const [audit] = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, 'automation.job.retry'))
    expect(audit).toMatchObject({ actorUserId: ctx.userId, actorType: 'user', targetId: j.ledgerId })
    expect(audit!.correlationId).toBeTruthy()
  })

  it('runs each repair and reports counts only; resend and file retry answer with codes', async () => {
    for (const kind of ['job_ledger', 'media', 'notifications'] as const) {
      const r = await runRepairCore(db, ctx, { kind })
      expect(r.kind).toBe(kind)
      expect(Object.values(r.counts).every((n) => Number.isInteger(n))).toBe(true)
    }
    expect(await resendAlertCore(db, ctx, randomUUID())).toEqual({ ok: false, code: 'not_found' })
    expect(await retryFailedFileCore(db, ctx, randomUUID())).toEqual({ ok: false, code: 'not_found' })
    expect((await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.targetType, 'workspace'))).length).toBe(3)
  })
})
