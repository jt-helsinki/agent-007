// Task S06 on the queue (real Graphile Worker on PostgreSQL, in-process worker with test handlers): critical priority against a full queue, head-of-line blocking
// across the per-account queues, the retry ledger written by the task wrapper, per-account serial queues under load, and the bounded worker concurrency.
// Deterministic: jobs are enqueued BEFORE the worker starts where order matters, handlers wait on explicit gates, every wait is a bounded poll.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { enqueueJob, JOB_PRIORITY, listRetries, NonRetryableError, TASKS, type EnqueuedJob, type TaskName, type TaskPayload } from '@marketplace/db'
import { ConfigError, readSettings } from '../src/config.ts'
import { handlers, type TaskHandlers } from '../src/tasks/index.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { appUrl, ledgerRow, makeDueNow, newWorkspace, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'

let h: Handles
let workspaceId: string
let dir: string
let running: RunningWorker | undefined

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
  dir = mkdtempSync(join(tmpdir(), 'worker-s06-'))
})
after(async () => {
  await h?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  workspaceId = await newWorkspace(h.owner)
})
afterEach(async () => {
  await running?.stop()
  running = undefined
})

const settings = (extra: Record<string, string> = {}) =>
  readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: '1', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0', ...extra })
const start = async (over: Partial<TaskHandlers>, extra: Record<string, string> = {}) => {
  running = await startWorker({ settings: settings(extra), version: 'test', handlers: { ...handlers, ...over }, log: () => undefined })
  return running
}
const enqueue = <T extends TaskName>(task: T, payload: TaskPayload<T>, more: Record<string, unknown> = {}): Promise<EnqueuedJob> =>
  h.appDb.transaction((tx) => enqueueJob(tx, { workspaceId, task, payload, ...more } as never))
const gate = () => {
  let open!: () => void
  const promise = new Promise<void>((resolve) => (open = resolve))
  return { promise, open }
}
const delistPayload = () => ({ workspaceId, intentId: randomUUID() })

describe('critical priority end to end', { skip: skipDb }, () => {
  test('the priorities of the catalogue: delist is critical, the sale and quantity producers and critical notifications use it, everything periodic is low', () => {
    assert.equal(TASKS['listing.delist'].priority, 'critical')
    assert.equal(JOB_PRIORITY.critical < JOB_PRIORITY.normal && JOB_PRIORITY.normal < JOB_PRIORITY.low, true, 'a smaller number runs first')
    for (const task of ['orders.schedule', 'listing.reconcile_schedule', 'listing.reconcile_account', 'account.maintenance', 'listing.sync_pending_quantities', 'listing.reconcile_uncertain', 'storage.sweep_tmp'] as const) {
      assert.equal(TASKS[task].priority, 'low', task)
    }
  })

  test('with a backlog of 40 low and 40 normal jobs, three critical jobs enqueued LAST run first, then every normal job, then every low job', async () => {
    const order: string[] = []
    const record = (label: string) => async () => void order.push(label)
    for (let i = 0; i < 40; i++) await enqueue('system.ping', { note: `low-${i}` }, { priority: 'low' })
    for (let i = 0; i < 40; i++) await enqueue('system.ping', { note: `normal-${i}` }, { priority: 'normal' })
    await enqueue('listing.delist', delistPayload()) // critical by the catalogue default
    await enqueue('listing.sync_quantity', delistPayload(), { priority: 'critical' }) // a reduction
    await enqueue('notifications.send', { workspaceId, notificationId: randomUUID() }, { priority: 'critical' }) // an order conflict
    await start({
      'system.ping': async ({ note }) => void order.push(String(note)),
      'listing.delist': record('critical-delist'),
      'listing.sync_quantity': record('critical-quantity'),
      'notifications.send': record('critical-notification'),
    })
    await until('all 83 jobs', async () => order.length === 83 || undefined)
    assert.deepEqual(order.slice(0, 3), ['critical-delist', 'critical-quantity', 'critical-notification'], 'critical first, in enqueue order among themselves')
    const classes = order.slice(3).map((l) => l.split('-')[0])
    assert.equal(classes.slice(0, 40).every((c) => c === 'normal'), true)
    assert.equal(classes.slice(40).every((c) => c === 'low'), true)
  })

  test('a critical job that arrives while the worker is busy with low jobs runs next, ahead of the low ones still queued', async () => {
    const order: string[] = []
    const first = gate()
    let started = false
    for (let i = 0; i < 10; i++) await enqueue('system.ping', { note: `low-${i}` }, { priority: 'low' })
    await start({
      'system.ping': async ({ note }) => {
        order.push(String(note))
        if (!started) {
          started = true
          await first.promise // the first low job is running (the only slot is taken)
        }
      },
      'listing.delist': async () => void order.push('critical'),
    })
    await until('the first low job', async () => order.length === 1 || undefined)
    await enqueue('listing.delist', delistPayload())
    first.open()
    await until('everything', async () => order.length === 11 || undefined)
    assert.equal(order[1], 'critical', 'next after the running job, ahead of nine low jobs')
  })
})

describe('head-of-line blocking between the queues', { skip: skipDb }, () => {
  test('a long publish on acct:A, a long poll on orders:A and a long run on recon:A do not hold back a critical delist on acct:B', async () => {
    const a = randomUUID()
    const b = randomUUID()
    const hold = gate()
    const entered: string[] = []
    const ran: string[] = []
    await enqueue('listing.publish', { workspaceId, intentId: randomUUID() }, { queueName: `acct:${a}` })
    await enqueue('orders.poll_account', { workspaceId, accountId: a }, { queueName: `orders:${a}` })
    await enqueue('listing.reconcile_account', { workspaceId, accountId: a }, { queueName: `recon:${a}` })
    await start({
      'listing.publish': async () => { entered.push('publish'); await hold.promise },
      'orders.poll_account': async () => { entered.push('poll'); await hold.promise },
      'listing.reconcile_account': async () => { entered.push('recon'); await hold.promise },
      'listing.delist': async () => void ran.push('delist-B'),
    }, { WORKER_CONCURRENCY: '4' })
    await until('the three long jobs', async () => entered.length === 3 || undefined)
    await enqueue('listing.delist', delistPayload(), { queueName: `acct:${b}` })
    await until('the delist on the other account', async () => ran.length === 1 || undefined)
    hold.open()
  })

  test('on the SAME account queue a delist waits for the running publish (serial by design) and then runs before the other queued normal job of that account', async () => {
    const a = randomUUID()
    const hold = gate()
    const order: string[] = []
    await enqueue('listing.publish', { workspaceId, intentId: randomUUID() }, { queueName: `acct:${a}` })
    await start({
      'listing.publish': async ({ intentId }) => { order.push(`publish:${String(intentId).slice(0, 4)}`); if (order.length === 1) await hold.promise },
      'listing.delist': async () => void order.push('delist'),
    }, { WORKER_CONCURRENCY: '3' })
    await until('the first publish running', async () => order.length === 1 || undefined)
    await enqueue('listing.publish', { workspaceId, intentId: randomUUID() }, { queueName: `acct:${a}` }) // normal, queued first
    await enqueue('listing.delist', delistPayload(), { queueName: `acct:${a}` }) // critical, queued second
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.equal(order.length, 1, 'nothing else on the account runs while the publish is in flight (never two writes for one account)')
    hold.open()
    await until('all three', async () => order.length === 3 || undefined)
    assert.equal(order[1], 'delist', 'priority orders the queue behind the running job')
  })

  test('KNOWN LIMIT (documented, docs/worker.md *Reliability*): when every worker slot is held by long jobs of OTHER queues a critical job waits for a free slot', async () => {
    const hold = gate()
    const entered: string[] = []
    const ran: string[] = []
    await enqueue('media.derive_image', { workspaceId, imageId: randomUUID() }, { queueName: 'media:derive' })
    await enqueue('media.download_file', { workspaceId, fileRowId: randomUUID() }, { queueName: 'media:download' })
    await start({
      'media.derive_image': async () => { entered.push('derive'); await hold.promise },
      'media.download_file': async () => { entered.push('download'); await hold.promise },
      'listing.delist': async () => void ran.push('delist'),
    }, { WORKER_CONCURRENCY: '2' })
    await until('both slots taken', async () => entered.length === 2 || undefined)
    await enqueue('listing.delist', delistPayload(), { queueName: `acct:${randomUUID()}` })
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(ran.length, 0, 'no free slot: the critical job waits (graphile cannot preempt a running job)')
    hold.open()
    await until('the delist once a slot frees', async () => ran.length === 1 || undefined)
  })

  test('worker concurrency is bounded: 5 and 0 are refused, 4 is the maximum, 2 the default', () => {
    const base = { DATABASE_URL: 'postgres://x:y@h/z' }
    assert.throws(() => readSettings({ ...base, WORKER_CONCURRENCY: '5' }), ConfigError)
    assert.throws(() => readSettings({ ...base, WORKER_CONCURRENCY: '0' }), ConfigError)
    assert.equal(readSettings({ ...base, WORKER_CONCURRENCY: '4' }).concurrency, 4)
    assert.equal(readSettings(base).concurrency, 2)
  })
})

describe('serial per-account queues under load', { skip: skipDb }, () => {
  test('20 jobs on each of two account queues and a poll queue: never two at once on one queue, yet the queues overlap each other', async () => {
    const a = randomUUID()
    const b = randomUUID()
    const live = new Map<string, number>()
    let violations = 0
    let overlapAcrossQueues = false
    let done = 0
    const body = (queue: () => string) => async () => {
      const q = queue()
      live.set(q, (live.get(q) ?? 0) + 1)
      if ((live.get(q) ?? 0) > 1) violations += 1
      if ([...live.values()].filter((n) => n > 0).length > 1) overlapAcrossQueues = true
      await new Promise((resolve) => setTimeout(resolve, 15))
      live.set(q, (live.get(q) ?? 0) - 1)
      done += 1
    }
    const byIntent = new Map<string, string>()
    for (const q of [`acct:${a}`, `acct:${b}`]) {
      for (let i = 0; i < 20; i++) {
        const intentId = randomUUID()
        byIntent.set(intentId, q)
        await enqueue('listing.publish', { workspaceId, intentId }, { queueName: q })
      }
    }
    for (let i = 0; i < 20; i++) await enqueue('orders.poll_account', { workspaceId, accountId: randomUUID() }, { queueName: `orders:${a}`, jobKey: `p-${i}` })
    await start({
      'listing.publish': async ({ intentId }) => body(() => byIntent.get(String(intentId))!)(),
      'orders.poll_account': async () => body(() => `orders:${a}`)(),
    }, { WORKER_CONCURRENCY: '4' })
    await until('all 60 jobs', async () => done === 60 || undefined, 40_000)
    assert.equal(violations, 0, 'never two jobs of one queue at the same time')
    assert.equal(overlapAcrossQueues, true, 'different accounts still run in parallel')
  })
})

describe('the retry ledger written by the task wrapper', { skip: skipDb }, () => {
  test('a failing job leaves one event per failed attempt (attempt, fixed reason, next run, outcome) and exhaustion is recorded; no error text is stored', async () => {
    const job = await enqueue('system.fail_n_times', { failures: 9 }, { maxAttempts: 2 })
    await start({})
    await until('attempt 1', async () => (await ledgerRow(h.owner, job.queueJobId))?.attempts === 1 && (await ledgerRow(h.owner, job.queueJobId))?.status === 'queued')
    await makeDueNow(h.owner, job.queueJobId)
    await until('failure', async () => (await ledgerRow(h.owner, job.queueJobId))?.status === 'failed')
    const events = (await listRetries(h.appDb, { workspaceId, queueJobId: job.queueJobId })).reverse()
    assert.deepEqual(events.map((e) => [e.attempt, e.maxAttempts, e.outcome, e.reasonCode]), [[1, 2, 'retry_scheduled', 'handler_error'], [2, 2, 'exhausted', 'handler_error']])
    assert.ok(events[0]!.nextRunAt && events[0]!.nextRunAt.getTime() > Date.now(), 'the next run is recorded for a scheduled retry')
    assert.equal(events[1]!.nextRunAt, null, 'nothing is queued after exhaustion')
    assert.doesNotMatch(JSON.stringify(events), /planned failure/, 'the error text never reaches the ledger')
  })

  test('a NonRetryableError is one non_retryable event and stores no text', async () => {
    const dead = await enqueue('listing.publish', { workspaceId, intentId: randomUUID() })
    await start({ 'listing.publish': async () => { throw new NonRetryableError(`${'Secret brass lamp'} token=abc123abc123abc123abc123`) } })
    await until('failed', async () => (await ledgerRow(h.owner, dead.queueJobId))?.status === 'failed')
    const [event] = await listRetries(h.appDb, { workspaceId, queueJobId: dead.queueJobId })
    assert.deepEqual([event?.outcome, event?.reasonCode, event?.attempt], ['non_retryable', 'non_retryable', 1])
    const raw = JSON.stringify((await h.owner.query('select * from job_retry_events')).rows)
    assert.doesNotMatch(raw, /Secret brass lamp|abc123/)
  })

  test('a recovered job keeps its history: the earlier attempts stay in the ledger after it succeeds', async () => {
    const job = await enqueue('system.fail_n_times', { failures: 1 }, { maxAttempts: 3 })
    await start({})
    await until('attempt 1', async () => (await ledgerRow(h.owner, job.queueJobId))?.attempts === 1 && (await ledgerRow(h.owner, job.queueJobId))?.status === 'queued')
    await makeDueNow(h.owner, job.queueJobId)
    await until('success', async () => (await ledgerRow(h.owner, job.queueJobId))?.status === 'succeeded')
    const events = await listRetries(h.appDb, { workspaceId, queueJobId: job.queueJobId })
    assert.equal(events.length, 1)
    assert.equal(events[0]!.jobStatus, 'succeeded')
    assert.equal(events[0]!.outcome, 'retry_scheduled')
  })
})
