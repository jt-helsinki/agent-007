// Task S06 on real PostgreSQL: the per-account rate-limit state (settings rows) and the retry ledger (`job_retry_events`: append-only, fixed codes only).
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { dbFromPool, jobRetryEvents, type Db } from '../src/index.ts'
import { clearRateLimit, rateLimitKey, readRateLimit, readRateLimits, recordRateLimit } from '../src/rate-limit.ts'
import { listRetries, pruneRetryEvents, recordJobRetry, recordRetryEvent, retrySummaryByAccount } from '../src/retry-ledger.ts'
import { enqueueJob } from '../src/jobs/index.ts'
import { testAppRoleUrl, truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { expectDbError, newAccount, newWorkspace, openDb, PG } from './helpers.ts'

const owner = openDb()
const app = new Pool({ connectionString: testAppRoleUrl(process.env.DATABASE_URL!), max: 8 })
const appDb: Db = dbFromPool(app)
const { db, pool } = owner
const T0 = new Date('2026-04-01T08:00:00.000Z')
const zero = () => 0

beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
})
afterAll(async () => {
  await app.end()
  await owner.close()
})

describe('per-account rate-limit state', () => {
  it('records, escalates for a limit in a row, isolates accounts and clears on success', async () => {
    const ws = await newWorkspace(db)
    const a = await newAccount(db, ws.id)
    const b = await newAccount(db, ws.id)
    const one = await recordRateLimit(appDb, { workspaceId: ws.id, accountId: a.id, code: 'rate_limited', hintSeconds: 30, now: T0, random: zero })
    expect(one.delayMs).toBe(30_000)
    expect(one.state.consecutive).toBe(1)
    const two = await recordRateLimit(appDb, { workspaceId: ws.id, accountId: a.id, code: 'rate_limited', hintSeconds: 30, now: new Date(T0.getTime() + 31_000), random: zero })
    expect(two.state.consecutive).toBe(2)
    expect(two.delayMs).toBe(60_000)
    expect(await readRateLimit(appDb, ws.id, a.id)).toEqual(two.state)
    expect(await readRateLimit(appDb, ws.id, b.id), 'another account is unaffected').toBeNull()
    await recordRateLimit(appDb, { workspaceId: ws.id, accountId: b.id, code: 'unavailable', hintSeconds: undefined, now: T0, random: zero })
    const all = await readRateLimits(appDb, ws.id)
    expect([...all.keys()].sort()).toEqual([a.id, b.id].sort())
    expect(all.get(b.id)!.code).toBe('unavailable')
    expect(all.get(b.id)!.consecutive).toBe(1)
    await clearRateLimit(appDb, ws.id, a.id)
    expect(await readRateLimit(appDb, ws.id, a.id)).toBeNull()
    expect((await readRateLimit(appDb, ws.id, b.id))?.consecutive).toBe(1)
    await clearRateLimit(appDb, ws.id, a.id) // a no-op
  })

  it('counts concurrent limits of one account one by one (row lock), never losing one', async () => {
    const ws = await newWorkspace(db)
    const a = await newAccount(db, ws.id)
    await Promise.all(Array.from({ length: 6 }, () => recordRateLimit(appDb, { workspaceId: ws.id, accountId: a.id, code: 'rate_limited', hintSeconds: 20, now: T0, random: zero })))
    expect((await readRateLimit(appDb, ws.id, a.id))!.consecutive).toBe(6)
  })

  it('treats a malformed stored value as no state, and keeps the state out of other workspaces', async () => {
    const ws = await newWorkspace(db)
    const a = await newAccount(db, ws.id)
    await pool.query(`insert into settings (workspace_id, key, value) values ($1, $2, '{"until":"nope"}')`, [ws.id, rateLimitKey(a.id)])
    expect(await readRateLimit(appDb, ws.id, a.id)).toBeNull()
    expect((await readRateLimits(appDb, ws.id)).size).toBe(0)
    expect(await readRateLimit(appDb, randomUUID(), a.id)).toBeNull()
    const after = await recordRateLimit(appDb, { workspaceId: ws.id, accountId: a.id, code: 'rate_limited', hintSeconds: 10, now: T0, random: zero })
    expect(after.state.consecutive).toBe(1)
  })
})

describe('retry ledger', () => {
  const queued = async (workspaceId: string, accountId: string | null, queueName: string | null = null) => {
    const job = await appDb.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'system.ping', payload: {}, ...(queueName ? { queueName } : {}), ...(accountId ? { entity: { type: 'marketplace_account', id: accountId } } : {}) }))
    return job
  }

  it('appends an event with fixed fields, refuses an update, enforces its constraints and allows the prune delete', async () => {
    const ws = await newWorkspace(db)
    const a = await newAccount(db, ws.id)
    const base = { workspaceId: ws.id, jobType: 'orders.poll_account', queueJobId: '77', queueName: `orders:${a.id}`, accountId: a.id, attempt: 1, maxAttempts: 3, reasonCode: 'rate_limited', outcome: 'deferred' as const, nextRunAt: T0 }
    expect(await recordRetryEvent(appDb, base)).toBe(true)
    expect(await recordRetryEvent(appDb, { ...base, reasonCode: 'Some provider text: secret' }), 'free text is refused before the database').toBe(false)
    const [row] = await db.select().from(jobRetryEvents)
    expect(row).toMatchObject({ jobType: 'orders.poll_account', attempt: 1, reasonCode: 'rate_limited', outcome: 'deferred' })
    await expectDbError(pool.query(`update job_retry_events set reason_code = 'x' where id = $1`, [row!.id]), { code: PG.restrict, message: /append-only/ })
    const values = { workspaceId: ws.id, jobType: 'j', attempt: 1, maxAttempts: 1, reasonCode: 'handler_error', outcome: 'exhausted' }
    await expectDbError(db.insert(jobRetryEvents).values({ ...values, outcome: 'whatever' }), { code: PG.check, constraint: 'job_retry_events_outcome_valid' })
    await expectDbError(db.insert(jobRetryEvents).values({ ...values, reasonCode: 'Has Space' }), { code: PG.check, constraint: 'job_retry_events_reason_code_format' })
    await expectDbError(db.insert(jobRetryEvents).values({ ...values, attempt: 0 }), { code: PG.check, constraint: 'job_retry_events_attempt_positive' })
    await expectDbError(db.insert(jobRetryEvents).values({ ...values, maxAttempts: 0 }), { code: PG.check, constraint: 'job_retry_events_max_attempts_positive' })
    await expectDbError(db.insert(jobRetryEvents).values({ ...values, accountId: randomUUID() }), { code: PG.fk, constraint: 'job_retry_events_account_id_marketplace_accounts_id_fk' })
    await expectDbError(db.insert(jobRetryEvents).values({ ...values, operationIntentId: randomUUID() }), { code: PG.fk, constraint: 'job_retry_events_operation_intent_id_operation_intents_id_fk' })
    await expectDbError(db.insert(jobRetryEvents).values({ ...values, workspaceId: randomUUID() }), { code: PG.fk, constraint: 'job_retry_events_workspace_id_workspaces_id_fk' })
  })

  it('recordJobRetry copies the job type, queue, intent and account from the job ledger and defaults the next run to the ledger run_at', async () => {
    const ws = await newWorkspace(db)
    const a = await newAccount(db, ws.id)
    const job = await queued(ws.id, null, `orders:${a.id}`)
    expect(await recordJobRetry(appDb, job.queueJobId, { attempt: 2, maxAttempts: 3, reasonCode: 'internal', outcome: 'retry_scheduled' })).toBe(true)
    const [e] = await listRetries(appDb, { workspaceId: ws.id, queueJobId: job.queueJobId })
    expect(e).toMatchObject({ jobType: 'system.ping', queueName: `orders:${a.id}`, accountId: a.id, attempt: 2, maxAttempts: 3, reasonCode: 'internal', outcome: 'retry_scheduled', jobStatus: 'queued' })
    expect(e!.nextRunAt).toBeInstanceOf(Date)
    const entityJob = await queued(ws.id, a.id)
    await recordJobRetry(appDb, entityJob.queueJobId, { attempt: 1, maxAttempts: 3, reasonCode: 'timeout', outcome: 'retry_scheduled' })
    expect((await listRetries(appDb, { workspaceId: ws.id, queueJobId: entityJob.queueJobId }))[0]!.accountId).toBe(a.id)
    // no ledger row, or a bad code: nothing written
    expect(await recordJobRetry(appDb, '999999', { attempt: 1, maxAttempts: 1, reasonCode: 'internal', outcome: 'deferred' })).toBe(false)
    expect(await recordJobRetry(appDb, job.queueJobId, { attempt: 1, maxAttempts: 1, reasonCode: 'Bad Code', outcome: 'deferred' })).toBe(false)
  })

  it('lists newest first with filters and a limit, scoped to the workspace', async () => {
    const ws = await newWorkspace(db)
    const a = await newAccount(db, ws.id)
    const b = await newAccount(db, ws.id)
    for (let i = 1; i <= 3; i++) await recordRetryEvent(appDb, { workspaceId: ws.id, jobType: 'listing.delist', accountId: a.id, attempt: i, maxAttempts: 8, reasonCode: 'rate_limited', outcome: 'deferred' })
    await recordRetryEvent(appDb, { workspaceId: ws.id, jobType: 'orders.poll_account', accountId: b.id, attempt: 1, maxAttempts: 3, reasonCode: 'unavailable', outcome: 'exhausted' })
    const all = await listRetries(appDb, { workspaceId: ws.id })
    expect(all).toHaveLength(4)
    expect(all[0]!.accountId).toBe(b.id)
    expect((await listRetries(appDb, { workspaceId: ws.id, accountId: a.id })).map((r) => r.attempt)).toEqual([3, 2, 1])
    expect(await listRetries(appDb, { workspaceId: ws.id, limit: 2 })).toHaveLength(2)
    expect(await listRetries(appDb, { workspaceId: ws.id, since: new Date(Date.now() + 60_000) })).toHaveLength(0)
    expect(await listRetries(appDb, { workspaceId: randomUUID() })).toHaveLength(0)
    const summary = await retrySummaryByAccount(appDb, ws.id, new Date(Date.now() - 3_600_000))
    expect(summary.find((s) => s.accountId === a.id)).toMatchObject({ events: 3, deferred: 3, exhausted: 0, topReason: 'rate_limited' })
    expect(summary.find((s) => s.accountId === b.id)).toMatchObject({ events: 1, deferred: 0, exhausted: 1, topReason: 'unavailable' })
  })

  it('prunes only what is older than the retention (30 days by default)', async () => {
    const ws = await newWorkspace(db)
    await recordRetryEvent(appDb, { workspaceId: ws.id, jobType: 'x', attempt: 1, maxAttempts: 1, reasonCode: 'internal', outcome: 'exhausted' })
    await pool.query(`insert into job_retry_events (workspace_id, job_type, attempt, max_attempts, reason_code, outcome, created_at) values ($1, 'old', 1, 1, 'internal', 'exhausted', now() - interval '31 days'), ($1, 'edge', 1, 1, 'internal', 'exhausted', now() - interval '29 days')`, [ws.id])
    expect(await pruneRetryEvents(appDb)).toBe(1)
    expect((await listRetries(appDb, { workspaceId: ws.id })).map((r) => r.jobType).sort()).toEqual(['edge', 'x'])
    expect(await pruneRetryEvents(appDb, { olderThanDays: 1, now: new Date(Date.now() + 5 * 86_400_000) })).toBe(2)
  })
})
