import { randomUUID } from 'node:crypto'
import { operationIntentKey, orderLineMovementKey } from '@marketplace/domain'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { dbFromPool, type Db } from '../src/index.ts'
import {
  assertSafePayload,
  describeError,
  enqueueJob,
  NonRetryableError,
  isTaskName,
  JOB_PRIORITY,
  JobError,
  markJobAttemptFailed,
  markJobRunning,
  markJobSucceeded,
  MAX_PAYLOAD_BYTES,
  parsePayload,
  readWorkerHeartbeat,
  reconcileJobLedger,
  releaseOrphanedLocks,
  TASK_NAMES,
  TASKS,
  workerHeartbeatSchema,
  writeWorkerHeartbeat,
} from '../src/jobs/index.ts'
import { testAppRoleUrl, truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { newWorkspace, openDb } from './helpers.ts'

const owner = openDb()
const app = new Pool({ connectionString: testAppRoleUrl(process.env.DATABASE_URL!) })
const appDb: Db = dbFromPool(app)
const { db, pool } = owner

beforeAll(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
})
afterAll(async () => {
  await app.end()
  await owner.close()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
})

// The public `jobs` view has no payload column, so tests read Graphile's private tables (as the OWNER; application code never does).
const queueJobs = async () =>
  (
    await pool.query(`select j.id::text as id, t.identifier as task_identifier, j.priority, j.max_attempts, j.attempts, j.key, q.queue_name, j.payload, j.run_at, j.locked_at, j.revision
      from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id
      left join graphile_worker._private_job_queues q on q.id = j.job_queue_id order by j.id`)
  ).rows
const ledger = async () => (await pool.query('select * from job_records order by created_at, id')).rows
class Rollback extends Error {}
const ROLLBACK = new Rollback('rollback on purpose')
const inTx = <T>(fn: (tx: Parameters<Parameters<Db['transaction']>[0]>[0]) => Promise<T>) => db.transaction(fn)

describe('task catalogue and payload rules', () => {
  it('has the infrastructure tasks, every schema strict (an unknown key is refused); feature tasks are covered by their own tests', () => {
    // Feature tasks (media.*, storage.*, ...) are added by their own tasks and checked in their own test files (e.g. media-jobs.test.ts).
    const system = TASK_NAMES.filter((name) => name.startsWith('system.')).sort()
    expect(system).toEqual(['system.fail_n_times', 'system.ping', 'system.sleep'])
    const samples: Record<string, unknown> = { 'system.ping': { note: 'hi' }, 'system.fail_n_times': { failures: 1 }, 'system.sleep': { ms: 10 } }
    for (const name of system) {
      expect(() => parsePayload(name, samples[name])).not.toThrow()
      expect(() => parsePayload(name, { ...(samples[name] as object), extra: 1 })).toThrow(JobError)
      expect(TASKS[name].maxAttempts).toBeGreaterThanOrEqual(1)
    }
    expect(isTaskName('system.ping')).toBe(true)
    expect(isTaskName('constructor')).toBe(false)
    expect(isTaskName('toString')).toBe(false)
  })

  it('refuses payloads that are not ids and small scalars: blobs, credentials, nesting, arrays, oversize, bad keys', () => {
    const refused: Array<[string, unknown]> = [
      ['a blob in a string', { note: 'A'.repeat(500) }],
      ['base64-looking data', { note: 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9wcXJzdHV2d3h5ejAxMjM0NTY3ODk=' }],
      ['a credential key', { password: 'hunter2' }],
      ['a token key', { token: 'abc' }],
      ['an api key key', { apiKey: 'abc' }],
      ['an access token key (case-insensitive)', { AccessToken: 'abc' }],
      ['a refresh token key', { refreshToken: 'abc' }],
      ['a private key key', { privateKey: 'abc' }],
      ['an authorization key', { authorization: 'Bearer x' }],
      ['a nested object', { note: { a: 1 } }],
      ['an array value', { note: ['a'] }],
      ['an array payload', [{ note: 'a' }]],
      ['a snake_case key', { some_key: 1 }],
      ['an upper-case key', { Note: 'x' }],
      ['too many keys', Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, i]))],
      ['null', null],
      ['a string', 'text'],
    ]
    for (const [label, payload] of refused) expect(() => assertSafePayload(payload), label).toThrow(JobError)
    const big = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, 'a b c '.repeat(25)]))
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(MAX_PAYLOAD_BYTES)
    expect(() => assertSafePayload(big)).toThrow(/larger than/)
    expect(() => assertSafePayload({ listingId: randomUUID(), count: 3, ok: true, none: null })).not.toThrow()
    // Exact names, not substrings: ids that merely contain "image", "file" or "token" are fine.
    expect(() => assertSafePayload({ imageId: randomUUID(), fileId: randomUUID(), telegramFileId: 'AgACAgIAAxkBAAI' })).not.toThrow()
    expect(() => assertSafePayload({ accessToken: 'x' })).toThrow(/deny-list/)
  })

  it('names the key or rule in the error, never the value', () => {
    try {
      assertSafePayload({ note: 'sup3r-secret-value-' + 'x'.repeat(300) })
      expect.unreachable()
    } catch (error) {
      expect(String(error)).toMatch(/note/)
      expect(String(error)).not.toMatch(/sup3r-secret/)
    }
    try {
      parsePayload('system.sleep', { ms: 'sup3r-secret' })
      expect.unreachable()
    } catch (error) {
      expect(String(error)).not.toMatch(/sup3r-secret/)
    }
  })

  it('has named priorities where a smaller number runs first: critical < normal < low', () => {
    expect(JOB_PRIORITY.critical).toBeLessThan(JOB_PRIORITY.normal)
    expect(JOB_PRIORITY.normal).toBeLessThan(JOB_PRIORITY.low)
  })
})

describe('enqueueJob: same-transaction handoff', () => {
  it('commit makes the queue job and the ledger row visible together, with matching ids and settings', async () => {
    const ws = await newWorkspace(db)
    const entityId = randomUUID()
    const runAt = new Date(Date.now() + 3_600_000)
    const out = await inTx((tx) =>
      enqueueJob(tx, {
        workspaceId: ws.id,
        task: 'system.ping',
        payload: { note: 'hello' },
        priority: 'critical',
        runAt,
        maxAttempts: 7,
        queueName: 'listing-sync',
        entity: { type: 'listing', id: entityId },
        correlationId: 'sale:abc-123',
      }),
    )
    const jobs = await queueJobs()
    const rows = await ledger()
    expect(jobs).toHaveLength(1)
    expect(rows).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ id: out.queueJobId, task_identifier: 'system.ping', priority: JOB_PRIORITY.critical, max_attempts: 7, queue_name: 'listing-sync', payload: { note: 'hello' }, key: null })
    expect(new Date(jobs[0].run_at).getTime()).toBe(runAt.getTime())
    expect(rows[0]).toMatchObject({
      id: out.ledgerId,
      workspace_id: ws.id,
      job_type: 'system.ping',
      queue_job_id: out.queueJobId,
      queue_name: 'listing-sync',
      entity_type: 'listing',
      entity_id: entityId,
      status: 'queued',
      priority: JOB_PRIORITY.critical,
      attempts: 0,
      max_attempts: 7,
      correlation_id: 'sale:abc-123',
    })
    expect(out.replaced).toBe(false)
  })

  it('uses the task defaults when nothing is overridden', async () => {
    const ws = await newWorkspace(db)
    await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.fail_n_times', payload: { failures: 2 } }))
    expect((await queueJobs())[0]).toMatchObject({ max_attempts: TASKS['system.fail_n_times'].maxAttempts, priority: JOB_PRIORITY.low })
    expect((await ledger())[0]).toMatchObject({ max_attempts: TASKS['system.fail_n_times'].maxAttempts, priority: JOB_PRIORITY.low })
  })

  it('rollback leaves NO queue job and NO ledger row', async () => {
    const ws = await newWorkspace(db)
    await expect(
      inTx(async (tx) => {
        await enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} })
        await enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'two' } })
        throw ROLLBACK
      }),
    ).rejects.toBe(ROLLBACK)
    expect(await queueJobs()).toEqual([])
    expect(await ledger()).toEqual([])
  })

  it('an error AFTER add_job and BEFORE the ledger row exists (foreign key) rolls both back', async () => {
    const ghost = randomUUID() // a workspace that does not exist: the ledger insert fails after add_job succeeded
    await expect(inTx((tx) => enqueueJob(tx, { workspaceId: ghost, task: 'system.ping', payload: {} }))).rejects.toThrow()
    expect(await queueJobs()).toEqual([])
    expect(await ledger()).toEqual([])
  })

  it('a failing statement later in the same transaction also removes an enqueue that already succeeded', async () => {
    const ws = await newWorkspace(db)
    await expect(
      inTx(async (tx) => {
        await enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} })
        await tx.execute(`select 1/0` as never)
      }),
    ).rejects.toThrow()
    expect(await queueJobs()).toEqual([])
    expect(await ledger()).toEqual([])
  })

  it('refuses a plain connection (not a transaction) and writes nothing', async () => {
    const ws = await newWorkspace(db)
    await expect(enqueueJob(db as never, { workspaceId: ws.id, task: 'system.ping', payload: {} })).rejects.toMatchObject({ code: 'not_in_transaction' })
    expect(await queueJobs()).toEqual([])
    expect(await ledger()).toEqual([])
  })

  it('refuses an unknown task, a bad payload and bad options BEFORE writing anything', async () => {
    const ws = await newWorkspace(db)
    const attempt = (over: Record<string, unknown>) =>
      inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, ...over } as never))
    await expect(attempt({ task: 'orders.explode' })).rejects.toMatchObject({ code: 'unknown_task' })
    await expect(attempt({ task: '__proto__' })).rejects.toMatchObject({ code: 'unknown_task' })
    await expect(attempt({ payload: { note: 'x', surprise: 1 } })).rejects.toMatchObject({ code: 'invalid_payload' })
    await expect(attempt({ payload: { password: 'x' } })).rejects.toMatchObject({ code: 'invalid_payload' })
    await expect(attempt({ task: 'system.sleep', payload: { ms: 999_999_999 } })).rejects.toMatchObject({ code: 'invalid_payload' })
    await expect(attempt({ priority: 'urgent' })).rejects.toMatchObject({ code: 'invalid_options' })
    await expect(attempt({ maxAttempts: 0 })).rejects.toMatchObject({ code: 'invalid_options' })
    await expect(attempt({ maxAttempts: 26 })).rejects.toMatchObject({ code: 'invalid_options' })
    await expect(attempt({ maxAttempts: 1.5 })).rejects.toMatchObject({ code: 'invalid_options' })
    await expect(attempt({ runAt: new Date('nope') })).rejects.toMatchObject({ code: 'invalid_options' })
    await expect(attempt({ jobKey: 'has space' })).rejects.toMatchObject({ code: 'invalid_options' })
    await expect(attempt({ queueName: "x'; drop table job_records; --" })).rejects.toMatchObject({ code: 'invalid_options' })
    await expect(attempt({ entity: { type: 'listing', id: 'not-a-uuid' } })).rejects.toMatchObject({ code: 'invalid_options' })
    expect(await queueJobs()).toEqual([])
    expect(await ledger()).toEqual([])
  })

  it('jobKey: a second enqueue with the same key UPDATES the pending job (one queue job, one ledger row, attempts reset)', async () => {
    const ws = await newWorkspace(db)
    const first = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'one' }, jobKey: 'listing-42', priority: 'low' }))
    await pool.query(`update graphile_worker._private_jobs set attempts = 2, last_error = 'x'`) // as if it had failed twice
    const second = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'two' }, jobKey: 'listing-42', priority: 'critical' }))
    expect(second).toMatchObject({ queueJobId: first.queueJobId, ledgerId: first.ledgerId, replaced: true })
    const jobs = await queueJobs()
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ key: 'system.ping:listing-42', payload: { note: 'two' }, priority: JOB_PRIORITY.critical, attempts: 0 })
    const rows = await ledger()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'queued', priority: JOB_PRIORITY.critical, attempts: 0, last_error: null })
  })

  it('jobKey is scoped by task name, and a key whose job is RUNNING gets a second job (both run: handlers must be idempotent)', async () => {
    const ws = await newWorkspace(db)
    const a = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, jobKey: 'k1' }))
    const b = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.sleep', payload: { ms: 1 }, jobKey: 'k1' }))
    expect(b.queueJobId).not.toBe(a.queueJobId)
    await pool.query(`update graphile_worker._private_jobs set locked_at = now(), locked_by = 'worker-test' where key = 'system.ping:k1'`)
    const c = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, jobKey: 'k1' }))
    expect(c.queueJobId).not.toBe(a.queueJobId)
    expect(c.replaced).toBe(false)
    expect(await queueJobs()).toHaveLength(3)
    expect(await ledger()).toHaveLength(3)
  })

  it('the app role can enqueue (and a rollback still removes both)', async () => {
    const ws = await newWorkspace(db)
    const out = await appDb.transaction((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'from web' }, priority: 'normal' }))
    expect((await queueJobs())[0].id).toBe(out.queueJobId)
    expect((await ledger())[0].id).toBe(out.ledgerId)
    await expect(
      appDb.transaction(async (tx) => {
        await enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} })
        throw ROLLBACK
      }),
    ).rejects.toBe(ROLLBACK)
    expect(await queueJobs()).toHaveLength(1)
    expect(await ledger()).toHaveLength(1)
  })
})

describe('enqueueJob: key modes, long keys, operation intents, test aids', () => {
  it('accepts a real domain idempotency key (percent-encoded, long) as jobKey', async () => {
    const ws = await newWorkspace(db)
    const key = orderLineMovementKey({ orderLineId: randomUUID(), transition: 'sale' })
    const intent = operationIntentKey({ operationType: 'delist', targetType: 'listing', targetId: randomUUID(), discriminator: 'r3 caf\u00e9' })
    const out = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, jobKey: key }))
    expect((await queueJobs())[0].key).toBe(`system.ping:${key}`)
    expect(out.replaced).toBe(false)
    const long = 'k~' + 'a%2F'.repeat(60)
    expect(long.length).toBeLessThanOrEqual(255)
    await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, jobKey: long }))
    await expect(inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, jobKey: 'x'.repeat(256) }))).rejects.toMatchObject({ code: 'invalid_options' })
    await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, jobKey: intent }))
    expect(intent).toMatch(/%C3%A9/)
    expect(await queueJobs()).toHaveLength(3)
  })

  it('preserve_run_at keeps the run_at of an untouched pending job (not one in backoff); replace schedules a NEW job after a permanent failure; unsafe_dedupe keeps the run_at of an untouched pending job; unsafe_dedupe changes nothing', async () => {
    const ws = await newWorkspace(db)
    const later = new Date(Date.now() + 3_600_000)
    const later2 = new Date(Date.now() + 7_200_000)
    const a = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'a' }, jobKey: 'p1', runAt: later }))
    const b = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'b' }, jobKey: 'p1', runAt: later2, keyMode: 'preserve_run_at' }))
    expect(b).toMatchObject({ queueJobId: a.queueJobId, replaced: true })
    let job = (await queueJobs())[0]
    expect(job.payload).toEqual({ note: 'b' })
    expect(new Date(job.run_at).getTime()).toBe(later.getTime()) // kept
    expect(new Date((await ledger())[0].run_at).getTime()).toBe(later.getTime())
    // In backoff (attempts > 0) Graphile takes the NEW run_at even in preserve_run_at mode (its SQL: only while attempts = 0).
    await pool.query(`update graphile_worker._private_jobs set attempts = 2, last_error = 'x'`)
    await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'c' }, jobKey: 'p1', runAt: later2, keyMode: 'preserve_run_at' }))
    job = (await queueJobs())[0]
    expect(new Date(job.run_at).getTime()).toBe(later2.getTime())
    expect(job.attempts).toBe(0)
    // replace on a PERMANENTLY failed job does not revive it (verified in Graphile 0.18's add_jobs): the old row loses its key and
    // stays as it is, and a NEW job is scheduled.
    await pool.query(`update graphile_worker._private_jobs set attempts = max_attempts, last_error = 'gave up'`)
    await pool.query(`update job_records set status = 'failed', attempts = max_attempts, last_error = 'gave up'`)
    const d = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'd' }, jobKey: 'p1' }))
    expect(d.queueJobId).not.toBe(a.queueJobId)
    expect(d.replaced).toBe(false)
    const jobs = await queueJobs()
    expect(jobs).toHaveLength(2)
    expect(jobs[0]).toMatchObject({ key: null, attempts: 3 })
    expect(jobs[1]).toMatchObject({ attempts: 0, payload: { note: 'd' }, key: 'system.ping:p1' })
    expect((await ledger()).map((r) => r.status)).toEqual(['failed', 'queued'])
    // unsafe_dedupe: the existing keyed job is returned as it is, payload and ledger untouched
    const before = (await ledger())[1]
    const e = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'ignored' }, jobKey: 'p1', keyMode: 'unsafe_dedupe', priority: 'critical' }))
    expect(e).toMatchObject({ queueJobId: d.queueJobId, ledgerId: d.ledgerId, replaced: true })
    expect((await queueJobs())[1].payload).toEqual({ note: 'd' })
    expect((await ledger())[1].priority).toBe(before.priority)
    const fresh = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, jobKey: 'new', keyMode: 'unsafe_dedupe' }))
    expect(fresh.replaced).toBe(false)
    await expect(inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, keyMode: 'weird' as never }))).rejects.toMatchObject({ code: 'invalid_options' })
  })

  it('records operationIntentId (a uuid of an existing intent) and refuses a malformed one', async () => {
    const ws = await newWorkspace(db)
    await expect(inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, operationIntentId: 'nope' }))).rejects.toMatchObject({ code: 'invalid_options' })
    await expect(inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, operationIntentId: randomUUID() }))).rejects.toThrow() // foreign key
    expect(await queueJobs()).toEqual([])
  })

  it('test-aid tasks are refused unless WORKER_ENABLE_TEST_TASKS=1', async () => {
    const ws = await newWorkspace(db)
    const saved = process.env.WORKER_ENABLE_TEST_TASKS
    delete process.env.WORKER_ENABLE_TEST_TASKS
    try {
      await expect(inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.sleep', payload: { ms: 1 } }))).rejects.toMatchObject({ code: 'test_task_disabled' })
      await expect(inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.fail_n_times', payload: { failures: 1 } }))).rejects.toMatchObject({ code: 'test_task_disabled' })
      await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} })) // production tasks still work
    } finally {
      process.env.WORKER_ENABLE_TEST_TASKS = saved
    }
    expect(await queueJobs()).toHaveLength(1)
    expect(new NonRetryableError('x').name).toBe('NonRetryableError')
  })

  it('ledger run_at follows Graphile backoff incl. attempts >= 3 and the cap at exp(10) seconds', async () => {
    const ws = await newWorkspace(db)
    const out = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, maxAttempts: 25 }))
    for (const [attempts, seconds] of [[3, Math.exp(3)], [5, Math.exp(5)], [10, Math.exp(10)], [11, Math.exp(10)], [24, Math.exp(10)]] as const) {
      await markJobAttemptFailed(appDb, out.queueJobId, attempts, 25, new Error('x'))
      const wait = (new Date((await ledger())[0].run_at).getTime() - Date.now()) / 1000
      expect(Math.abs(wait - seconds), `attempt ${attempts}`).toBeLessThan(1.5)
    }
  })
})

describe('ledger lifecycle updates', () => {
  const enqueue = async (maxAttempts = 3) => {
    const ws = await newWorkspace(db)
    const out = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, maxAttempts }))
    return out.queueJobId
  }
  const row = async () => (await ledger())[0]

  it('queued -> running -> succeeded', async () => {
    const id = await enqueue()
    expect(await markJobRunning(appDb, id, 1)).toEqual({ correlationId: null })
    expect(await markJobRunning(appDb, '424242', 1)).toBeUndefined()
    expect(await row()).toMatchObject({ status: 'running', attempts: 1 })
    expect((await row()).started_at).not.toBeNull()
    await markJobSucceeded(appDb, id, 1)
    expect(await row()).toMatchObject({ status: 'succeeded', attempts: 1 })
    expect((await row()).finished_at).not.toBeNull()
  })

  it('a failed attempt goes back to queued with the next attempt time; the last one is failed and final; the error is redacted', async () => {
    const id = await enqueue(2)
    const secret = 'postgres://marketplace_app:pw-12345678901234567@db:5432/x'
    expect(await markJobAttemptFailed(appDb, id, 1, 2, new Error(`connect failed ${secret} token=abc123def`))).toBe('retrying')
    let r = await row()
    expect(r).toMatchObject({ status: 'queued', attempts: 1 })
    const waitMs = new Date(r.run_at).getTime() - Date.now()
    expect(waitMs).toBeGreaterThan(1500) // exp(1) s = 2.7 s from now
    expect(waitMs).toBeLessThan(2800)
    expect(r.last_error).toMatch(/^Error: connect failed/)
    expect(r.last_error).not.toMatch(/pw-1234|abc123def|postgres:\/\//)
    expect(await markJobAttemptFailed(appDb, id, 2, 2, new TypeError('boom'))).toBe('failed')
    r = await row()
    expect(r).toMatchObject({ status: 'failed', attempts: 2, last_error: 'TypeError: boom' })
    expect(r.finished_at).not.toBeNull()
  })

  it('describeError keeps the name and a short scrubbed message, never a stack, a URL, a token or a long blob', () => {
    const e = new Error('x'.repeat(500))
    expect(describeError(e).length).toBeLessThanOrEqual(220)
    expect(describeError(new Error('Bearer abc.def.ghi and password: hunter2 at https://u:p@host/path'))).toBe('Error: Bearer [redacted] and password=[redacted] at [url]')
    expect(describeError(new Error('key ' + 'A'.repeat(64)))).not.toMatch(/AAAA/)
    expect(describeError('plain string')).toBe('Error: plain string')
    expect(describeError(undefined)).toBe('Error: unknown error')
    expect(describeError(new Error('the secret is s3cr3t-value'), ['s3cr3t-value'])).not.toMatch(/s3cr3t-value/)
    class WeirdError extends Error {
      override name = 'bad name with spaces and a very long suffix that is not an identifier at all'
    }
    expect(describeError(new WeirdError('m'))).toBe('Error: m')
  })
})

describe('reconcileJobLedger', () => {
  it('finds a ledger row whose queue job vanished without a terminal state and marks it failed (lost)', async () => {
    const ws = await newWorkspace(db)
    const a = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} }))
    const b = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} }))
    await markJobRunning(db, a.queueJobId, 1)
    await pool.query('delete from graphile_worker._private_jobs where id = $1', [a.queueJobId]) // gone: crash, manual removal, restore
    const result = await reconcileJobLedger(db)
    expect(result.lost).toEqual([a.ledgerId])
    const rows = Object.fromEntries((await ledger()).map((r) => [r.id, r]))
    expect(rows[a.ledgerId]).toMatchObject({ status: 'failed' })
    expect(rows[a.ledgerId].last_error).toMatch(/ReconcileLost/)
    expect(rows[b.ledgerId]).toMatchObject({ status: 'queued' })
    expect(await reconcileJobLedger(db)).toEqual({ lost: [], failedFromQueue: [], requeued: [], adopted: [], untracked: [] }) // idempotent
  })

  it('finds a queue job with no ledger row (added without enqueueJob) and adopts it, or reports it when there is no workspace', async () => {
    await pool.query(`select graphile_worker.add_job('system.ping', '{}'::json, priority => 10, max_attempts => 3)`)
    const none = await reconcileJobLedger(db)
    expect(none.untracked).toHaveLength(1)
    expect(none.adopted).toEqual([])
    expect(await ledger()).toEqual([])
    const ws = await newWorkspace(db)
    const adopted = await reconcileJobLedger(db)
    expect(adopted.adopted).toHaveLength(1)
    const rows = await ledger()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ workspace_id: ws.id, job_type: 'system.ping', status: 'queued', priority: 10, max_attempts: 3, queue_job_id: adopted.adopted[0] })
    expect(rows[0].last_error).toMatch(/ReconcileAdopted/)
    expect((await reconcileJobLedger(db)).adopted).toEqual([]) // now tracked
  })

  it('requeues a ledger row that says running while the queue job is unlocked, and fails one whose attempts are exhausted', async () => {
    const ws = await newWorkspace(db)
    const a = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} }))
    const b = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, maxAttempts: 2 }))
    await markJobRunning(db, a.queueJobId, 1) // queue side: unlocked
    await markJobRunning(db, b.queueJobId, 2)
    await pool.query(`update graphile_worker._private_jobs set attempts = max_attempts, last_error = 'Error: gave up' where id = $1`, [b.queueJobId])
    const result = await reconcileJobLedger(db)
    expect(result.requeued).toEqual([a.ledgerId])
    expect(result.failedFromQueue).toEqual([b.ledgerId])
    const rows = Object.fromEntries((await ledger()).map((r) => [r.id, r]))
    expect(rows[a.ledgerId]).toMatchObject({ status: 'queued' })
    expect(rows[b.ledgerId]).toMatchObject({ status: 'failed', last_error: 'Error: gave up' })
  })

  it('leaves a row alone while its job is genuinely locked (running) and leaves terminal rows alone', async () => {
    const ws = await newWorkspace(db)
    const a = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} }))
    const done = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} }))
    await markJobRunning(db, a.queueJobId, 1)
    await pool.query(`update graphile_worker._private_jobs set locked_at = now(), locked_by = 'worker-live', attempts = 1 where id = $1`, [a.queueJobId])
    await markJobSucceeded(db, done.queueJobId, 1)
    await pool.query('delete from graphile_worker._private_jobs where id = $1', [done.queueJobId]) // Graphile deletes finished jobs
    expect(await reconcileJobLedger(db)).toEqual({ lost: [], failedFromQueue: [], requeued: [], adopted: [], untracked: [] })
    const rows = Object.fromEntries((await ledger()).map((r) => [r.id, r]))
    expect(rows[a.ledgerId].status).toBe('running')
    expect(rows[done.ledgerId].status).toBe('succeeded')
  })

  it('runs as the app role', async () => {
    const ws = await newWorkspace(db)
    const a = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} }))
    await pool.query('delete from graphile_worker._private_jobs where id = $1', [a.queueJobId])
    expect((await reconcileJobLedger(appDb)).lost).toEqual([a.ledgerId])
  })
})

describe('releaseOrphanedLocks', () => {
  it('unlocks every lock held by a dead worker (so its jobs run again at once) and reports them; nothing to do is a no-op', async () => {
    const ws = await newWorkspace(db)
    expect(await releaseOrphanedLocks(appDb)).toEqual({ workers: [], jobs: 0 })
    const a = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.sleep', payload: { ms: 1 } }))
    const b = await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.sleep', payload: { ms: 1 }, queueName: 'serial' }))
    await pool.query(`update graphile_worker._private_jobs set locked_at = now(), locked_by = 'worker-dead', attempts = 1`)
    await pool.query(`update graphile_worker._private_job_queues set locked_at = now(), locked_by = 'worker-dead'`)
    const out = await releaseOrphanedLocks(appDb)
    expect(out).toEqual({ workers: ['worker-dead'], jobs: 2 })
    const jobs = await queueJobs()
    expect(jobs.every((j) => j.locked_at === null)).toBe(true)
    expect(jobs.map((j) => j.attempts)).toEqual([1, 1]) // the crashed attempt still counts
    const queues = (await pool.query('select locked_by from graphile_worker._private_job_queues')).rows
    expect(queues.every((q) => q.locked_by === null)).toBe(true)
    expect([a.queueJobId, b.queueJobId].sort()).toEqual(jobs.map((j) => j.id).sort())
  })
})

describe('worker heartbeat setting', () => {
  it('writes nothing until the workspace exists, then upserts ONE typed row with the database clock', async () => {
    expect(await writeWorkerHeartbeat(appDb, '1.2.3')).toBe(false)
    expect(await readWorkerHeartbeat(appDb)).toBeNull()
    await newWorkspace(db)
    expect(await writeWorkerHeartbeat(appDb, '1.2.3')).toBe(true)
    expect(await writeWorkerHeartbeat(appDb, '1.2.4')).toBe(true)
    const rows = (await pool.query(`select value from settings where key = 'worker.heartbeat'`)).rows
    expect(rows).toHaveLength(1)
    expect(workerHeartbeatSchema.safeParse(rows[0].value).success).toBe(true)
    const beat = await readWorkerHeartbeat(appDb)
    expect(beat?.version).toBe('1.2.4')
    expect(beat!.ageMs).toBeGreaterThanOrEqual(0)
    expect(beat!.ageMs).toBeLessThan(5000)
    expect(Math.abs(Date.now() - new Date(beat!.at).getTime())).toBeLessThan(5000)
  })

  it('a malformed stored value reads as null, not as a healthy worker', async () => {
    const ws = await newWorkspace(db)
    await pool.query(`insert into settings (workspace_id, key, value) values ($1, 'worker.heartbeat', '{"at":"yesterday"}')`, [ws.id])
    expect(await readWorkerHeartbeat(appDb)).toBeNull()
  })
})
