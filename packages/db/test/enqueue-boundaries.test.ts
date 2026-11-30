// Mutation-testing additions (task C10): every validation message of enqueueJob, key modes and the ledger row it writes.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { enqueueJob, JOB_PRIORITY, JobError } from '../src/jobs/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { newWorkspace, openDb } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(close)
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
})

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]
/** Runs `fn` in a transaction that is always rolled back (so nothing leaks between tests). */
async function inTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  let out!: T
  await db
    .transaction(async (tx) => {
      out = await fn(tx)
      tx.rollback()
    })
    .catch((e: Error) => {
      if (e.message !== 'Rollback') throw e
    })
  return out
}
const refusal = async (tx: Tx, input: Record<string, unknown>): Promise<{ code: string; message: string }> => {
  try {
    await enqueueJob(tx, input as never)
  } catch (e) {
    expect(e).toBeInstanceOf(JobError)
    return { code: (e as JobError).code, message: (e as JobError).message }
  }
  throw new Error('expected a JobError')
}
const ping = (workspaceId: string, over: Record<string, unknown> = {}) => ({ workspaceId, task: 'system.ping', payload: { note: 'x' }, ...over })

describe('validation', () => {
  it('needs a transaction handle', async () => {
    const ws = await newWorkspace(db)
    const message = 'enqueueJob must be called with a transaction handle (db.transaction(async (tx) => ...)), not a plain connection'
    for (const handle of [db, null, undefined, 5, 'tx', {}, { rollback: 1 }]) {
      await expect(enqueueJob(handle as never, ping(ws.id) as never)).rejects.toThrow(expect.objectContaining({ code: 'not_in_transaction', message }))
    }
  })
  it('names the problem and the code for every bad option, and writes nothing', async () => {
    const ws = await newWorkspace(db)
    await inTx(async (tx) => {
      const r = (over: Record<string, unknown>) => refusal(tx, ping(ws.id, over))
      expect(await r({ task: 'nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope' })).toEqual({
        code: 'unknown_task', message: `unknown task "${'nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope.nope'.slice(0, 60)}"`,
      })
      expect(await r({ task: 5 })).toEqual({ code: 'unknown_task', message: 'unknown task "5"' })
      expect(await r({ priority: 'urgent' })).toEqual({ code: 'invalid_options', message: 'priority must be one of critical, normal, low' })
      for (const maxAttempts of [0, -1, 1.5, 26, Number.NaN]) {
        expect(await r({ maxAttempts })).toEqual({ code: 'invalid_options', message: 'maxAttempts must be an integer from 1 to 25' })
      }
      for (const runAt of ['2026-01-01', new Date('nope'), 5]) expect(await r({ runAt })).toEqual({ code: 'invalid_options', message: 'runAt must be a valid Date' })
      for (const name of ['queueName', 'correlationId']) {
        for (const bad of ['', 'a b', 'x'.repeat(101), 'a\n']) {
          expect(await r({ [name]: bad })).toEqual({ code: 'invalid_options', message: `${name} must be 1 to 100 characters of A-Z a-z 0-9 . _ : / -` })
        }
      }
      expect(await r({ entity: { type: 'bad type', id: randomUUID() } })).toEqual({ code: 'invalid_options', message: 'entity.type must be 1 to 100 characters of A-Z a-z 0-9 . _ : / -' })
      for (const bad of ['', 'a b', 'x'.repeat(256), 'a\n']) {
        expect(await r({ jobKey: bad })).toEqual({ code: 'invalid_options', message: 'jobKey must be 1 to 255 characters of A-Z a-z 0-9 . _ : / % ~ -' })
      }
      expect(await r({ entity: { type: 'product', id: 'nope' } })).toEqual({ code: 'invalid_options', message: 'entity.id must be a uuid' })
      expect(await r({ entity: { type: 'product', id: `${randomUUID()}x` } })).toMatchObject({ code: 'invalid_options' })
      expect(await r({ operationIntentId: 'nope' })).toEqual({ code: 'invalid_options', message: 'operationIntentId must be a uuid' })
      expect(await r({ operationIntentId: `x${randomUUID()}` })).toMatchObject({ code: 'invalid_options' })
      expect(await r({ keyMode: 'merge' })).toEqual({ code: 'invalid_options', message: 'keyMode must be replace, preserve_run_at or unsafe_dedupe' })
      expect(await r({ payload: { note: 5 } })).toMatchObject({ code: 'invalid_payload' })
      expect(await r({ payload: { note: 'x', extra: 1 } })).toMatchObject({ code: 'invalid_payload' })
    })
    expect((await pool.query('select count(*)::int as n from job_records')).rows[0].n).toBe(0)
  })
  it('accepts the boundary values', async () => {
    const ws = await newWorkspace(db)
    await inTx(async (tx) => {
      const ok = (over: Record<string, unknown>) => enqueueJob(tx, ping(ws.id, over) as never)
      await ok({ maxAttempts: 1 })
      await ok({ maxAttempts: 25 })
      await ok({ queueName: 'q'.repeat(100), correlationId: 'c'.repeat(100), jobKey: 'k'.repeat(255) })
      await ok({ queueName: 'A-z0.9_:/', jobKey: 'A-z0.9_:/%~-' })
      await ok({ entity: { type: 'product', id: randomUUID().toUpperCase() } })
      await ok({ runAt: new Date(Date.now() + 60_000) })
      await ok({ priority: 'critical' })
    })
  })
  it('refuses a test-only task unless enabled', async () => {
    const ws = await newWorkspace(db)
    const saved = process.env.WORKER_ENABLE_TEST_TASKS
    try {
      delete process.env.WORKER_ENABLE_TEST_TASKS
      await inTx(async (tx) => {
        expect(await refusal(tx, { workspaceId: ws.id, task: 'system.sleep', payload: { ms: 1 } })).toEqual({ code: 'test_task_disabled', message: 'task system.sleep is a test aid and is disabled here' })
      })
    } finally {
      if (saved === undefined) delete process.env.WORKER_ENABLE_TEST_TASKS
      else process.env.WORKER_ENABLE_TEST_TASKS = saved
    }
    await inTx(async (tx) => {
      expect(await enqueueJob(tx, { workspaceId: ws.id, task: 'system.sleep', payload: { ms: 1 } })).toMatchObject({ replaced: false })
    })
  })
})

describe('the ledger row and key modes', () => {
  it('writes a queued row with the options, the task default priority and the deduplication key', async () => {
    const ws = await newWorkspace(db)
    const entityId = randomUUID()
    const runAt = new Date(Date.now() + 3_600_000)
    const out = await db.transaction((tx) =>
      enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'hi' }, queueName: 'q1', correlationId: 'corr', entity: { type: 'product', id: entityId }, maxAttempts: 7, runAt, priority: 'critical', jobKey: 'once' }),
    )
    const [row] = (await pool.query('select * from job_records where id = $1', [out.ledgerId])).rows
    expect(row).toMatchObject({
      workspace_id: ws.id, job_type: 'system.ping', queue_job_id: out.queueJobId, queue_name: 'q1', entity_type: 'product', entity_id: entityId, operation_intent_id: null,
      status: 'queued', priority: JOB_PRIORITY.critical, attempts: 0, max_attempts: 7, started_at: null, finished_at: null, last_error: null, correlation_id: 'corr',
    })
    expect(new Date(row.run_at).getTime()).toBe(runAt.getTime())
    const queued = (await pool.query('select key, priority, max_attempts, payload from graphile_worker._private_jobs where id = $1', [out.queueJobId])).rows[0]
    expect(queued).toMatchObject({ key: 'system.ping:once', priority: JOB_PRIORITY.critical, max_attempts: 7, payload: { note: 'hi' } })
    const plain = await db.transaction((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} }))
    const [def] = (await pool.query('select priority, max_attempts, queue_name, entity_id, correlation_id from job_records where id = $1', [plain.ledgerId])).rows
    expect(def).toEqual({ priority: JOB_PRIORITY.low, max_attempts: 3, queue_name: null, entity_id: null, correlation_id: null })
  })
  it('replace updates the pending job and its ledger row; unsafe_dedupe returns the first untouched', async () => {
    const ws = await newWorkspace(db)
    const one = await db.transaction((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'a' }, jobKey: 'k', maxAttempts: 2 }))
    expect(one.replaced).toBe(false)
    const two = await db.transaction((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'b' }, jobKey: 'k', maxAttempts: 4 }))
    expect(two).toEqual({ ledgerId: one.ledgerId, queueJobId: one.queueJobId, replaced: true })
    expect((await pool.query('select count(*)::int as n, max(max_attempts) as m, max(version) as v from job_records')).rows[0]).toEqual({ n: 1, m: 4, v: 2 })
    const three = await db.transaction((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: { note: 'c' }, jobKey: 'k', maxAttempts: 9, keyMode: 'unsafe_dedupe' }))
    expect(three).toEqual({ ledgerId: one.ledgerId, queueJobId: one.queueJobId, replaced: true })
    expect((await pool.query('select max_attempts, version from job_records')).rows).toEqual([{ max_attempts: 4, version: 2 }])
    expect((await pool.query(`select payload from graphile_worker._private_jobs where key = 'system.ping:k'`)).rows).toEqual([{ payload: { note: 'b' } }])
    const fresh = await db.transaction((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {}, jobKey: 'other', keyMode: 'unsafe_dedupe' }))
    expect(fresh.replaced).toBe(false)
    expect((await pool.query('select count(*)::int as n from job_records')).rows[0].n).toBe(2)
  })
  it('a rolled back enqueue leaves neither the job nor the ledger row', async () => {
    const ws = await newWorkspace(db)
    await inTx((tx) => enqueueJob(tx, { workspaceId: ws.id, task: 'system.ping', payload: {} }))
    expect((await pool.query('select count(*)::int as n from job_records')).rows[0].n).toBe(0)
    expect((await pool.query('select count(*)::int as n from graphile_worker._private_jobs')).rows[0].n).toBe(0)
  })
})
