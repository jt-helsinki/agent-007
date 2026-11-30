// Mutation-testing additions (task C10): the less common repairs of the job ledger reconciliation.
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { enqueueJob, markJobRunning, reconcileJobLedger } from '../src/jobs/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { newWorkspace, openDb } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(close)
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
})
const enqueue = (workspaceId: string, over: Record<string, unknown> = {}) => db.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'system.ping', payload: {}, ...over } as never))
const ledger = async () => (await pool.query('select * from job_records order by created_at, id')).rows
const empty = { lost: [], failedFromQueue: [], requeued: [], adopted: [], untracked: [] }

describe('reconcileJobLedger repairs', () => {
  it('leaves rows without a queue job id, finished rows and healthy open rows alone', async () => {
    const ws = await newWorkspace(db)
    await pool.query(`insert into job_records (workspace_id, job_type, status, queue_job_id) values ($1, 'system.ping', 'queued', null)`, [ws.id])
    await pool.query(`insert into job_records (workspace_id, job_type, status, queue_job_id, finished_at) values ($1, 'system.ping', 'succeeded', '999999', now())`, [ws.id])
    await enqueue(ws.id)
    expect(await reconcileJobLedger(db)).toEqual(empty)
    expect((await ledger()).map((r) => r.status).sort()).toEqual(['queued', 'queued', 'succeeded'])
  })
  it('a running ledger row whose queue job is still locked is left alone', async () => {
    const ws = await newWorkspace(db)
    const a = await enqueue(ws.id)
    await markJobRunning(db, a.queueJobId, 1)
    await pool.query(`update graphile_worker._private_jobs set locked_at = now(), locked_by = 'w' where id = $1`, [a.queueJobId])
    expect(await reconcileJobLedger(db)).toEqual(empty)
    expect((await ledger())[0]).toMatchObject({ status: 'running' })
  })
  it('a job that is running its LAST attempt (locked, attempts at the maximum) is not failed', async () => {
    const ws = await newWorkspace(db)
    const a = await enqueue(ws.id, { maxAttempts: 2 })
    await markJobRunning(db, a.queueJobId, 2)
    await pool.query(`update graphile_worker._private_jobs set attempts = 2, locked_at = now(), locked_by = 'w' where id = $1`, [a.queueJobId])
    expect(await reconcileJobLedger(db)).toEqual(empty)
    expect((await ledger())[0]).toMatchObject({ status: 'running' })
  })
  it('a queued row whose queue job is unlocked and not exhausted is left alone; exhausted unlocked jobs fail with the scrubbed, truncated queue error', async () => {
    const ws = await newWorkspace(db)
    const a = await enqueue(ws.id, { maxAttempts: 3 })
    const b = await enqueue(ws.id, { maxAttempts: 2 })
    const c = await enqueue(ws.id, { maxAttempts: 2 })
    await pool.query(`update graphile_worker._private_jobs set attempts = 2 where id = $1`, [a.queueJobId]) // one short of exhausted (max 3)
    await pool.query(`update graphile_worker._private_jobs set attempts = 2, last_error = $2 where id = $1`, [b.queueJobId, `Error: ${'x '.repeat(400)}password=hunter2`])
    await pool.query(`update graphile_worker._private_jobs set attempts = 2, last_error = null where id = $1`, [c.queueJobId])
    const result = await reconcileJobLedger(db)
    expect(result.failedFromQueue.sort()).toEqual([b.ledgerId, c.ledgerId].sort())
    const rows = Object.fromEntries((await ledger()).map((r) => [r.id, r]))
    expect(rows[a.ledgerId]).toMatchObject({ status: 'queued' })
    expect(rows[b.ledgerId]).toMatchObject({ status: 'failed', attempts: 2 })
    expect(rows[b.ledgerId].last_error.length).toBeLessThanOrEqual(300)
    expect(rows[b.ledgerId].last_error).not.toContain('hunter2')
    expect(rows[b.ledgerId].finished_at).not.toBeNull()
    expect(rows[c.ledgerId]).toMatchObject({ status: 'failed', last_error: 'attempts exhausted' })
  })
  it('a lost job is failed only while the row is still open', async () => {
    const ws = await newWorkspace(db)
    const a = await enqueue(ws.id)
    await pool.query('delete from graphile_worker._private_jobs where id = $1', [a.queueJobId])
    const result = await reconcileJobLedger(db)
    expect(result.lost).toEqual([a.ledgerId])
    const [row] = await ledger()
    expect(row).toMatchObject({ status: 'failed', last_error: 'ReconcileLost: the queue job vanished without a terminal ledger state' })
    expect(row.finished_at).not.toBeNull()
  })
  it('adopts queue jobs by their state, never copying an unknown task name', async () => {
    const ws = await newWorkspace(db)
    const add = async (task: string, attempts: number, max: number, locked: boolean) => {
      const id = (await pool.query(`select id::text as id from graphile_worker.add_job($1, '{}'::json, queue_name => 'q-${task.length}', priority => 7, max_attempts => $2)`, [task, max])).rows[0].id as string
      await pool.query(`update graphile_worker._private_jobs set attempts = $2, ${locked ? `locked_at = now(), locked_by = 'w'` : `locked_at = null`} where id = $1`, [id, attempts])
      return id
    }
    const running = await add('system.ping', 1, 3, true)
    const exhausted = await add('system.ping', 3, 3, false)
    const justBelow = await add('system.ping', 2, 3, false)
    const unknown = await add('someone.elses.task', 0, 3, false)
    const result = await reconcileJobLedger(db)
    expect(result.adopted.sort()).toEqual([running, exhausted, justBelow, unknown].sort())
    expect(result.untracked).toEqual([])
    const byQueue = Object.fromEntries((await ledger()).map((r) => [r.queue_job_id, r]))
    expect(byQueue[running]).toMatchObject({ status: 'running', job_type: 'system.ping', attempts: 1, max_attempts: 3, priority: 7, workspace_id: ws.id })
    expect(byQueue[exhausted]).toMatchObject({ status: 'failed', attempts: 3 })
    expect(byQueue[justBelow]).toMatchObject({ status: 'queued', attempts: 2 })
    expect(byQueue[unknown]).toMatchObject({ job_type: 'unknown', status: 'queued' })
    expect(byQueue[running].queue_name).toBe(`q-${'system.ping'.length}`)
    expect(byQueue[running].last_error).toBe('ReconcileAdopted: queue job had no ledger row')
    expect(await reconcileJobLedger(db)).toEqual(empty)
  })
  it('with no queue jobs at all nothing is found and nothing is untracked', async () => {
    await newWorkspace(db)
    expect(await reconcileJobLedger(db)).toEqual(empty)
  })
})
