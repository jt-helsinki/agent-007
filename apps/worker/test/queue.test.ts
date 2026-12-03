// The queue end to end, in-process (startWorker with test handlers) on real PostgreSQL as the app role: retry with backoff,
// permanent failure, priority order, jobKey dedupe, at-least-once with an idempotent handler, redaction, the single-instance lock
// and bounded graceful shutdown. Deterministic: the worker is started AFTER the jobs are enqueued where order matters, a waiting
// retry is made due with Graphile's own reschedule_jobs instead of sleeping, and every wait is a bounded poll.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { enqueueJob, NonRetryableError, type EnqueuedJob, type TaskName, type TaskPayload } from '@marketplace/db'
import { readSettings } from '../src/config.ts'
import { handlers, type TaskHandlers } from '../src/tasks/index.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { appUrl, ledgerRow, makeDueNow, newWorkspace, openPools, prepare, queueRow, skipDb, until, type Handles } from '../test-support/helpers.ts'

let h: Handles
let workspaceId: string
let dir: string
let running: RunningWorker | undefined
let lines: string[] = []

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
  dir = mkdtempSync(join(tmpdir(), 'worker-queue-'))
})
after(async () => {
  await h?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  workspaceId = await newWorkspace(h.owner)
  lines = []
})
afterEach(async () => {
  await running?.stop()
  running = undefined
})

const settings = (extra: Record<string, string> = {}) =>
  readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: '1', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0', ...extra })
const start = async (over: Partial<TaskHandlers> = {}, extra: Record<string, string> = {}) => {
  running = await startWorker({ settings: settings(extra), version: 'test', handlers: { ...handlers, ...over }, log: (line) => lines.push(line) })
  return running
}
const enqueue = <T extends TaskName>(task: T, payload: TaskPayload<T>, more: Record<string, unknown> = {}): Promise<EnqueuedJob> =>
  h.appDb.transaction((tx) => enqueueJob(tx, { workspaceId, task, payload, ...more } as never))
const status = async (job: EnqueuedJob) => (await ledgerRow(h.owner, job.queueJobId))?.status

describe('retry, backoff and permanent failure', { skip: skipDb }, () => {
  test('a failing job is retried with exp(attempts) seconds of backoff, then succeeds; the ledger follows', async () => {
    const job = await enqueue('system.fail_n_times', { failures: 2 }, { maxAttempts: 4 })
    await start()
    // attempt 1 fails: queued again, due in exp(1) = 2.718 s (Graphile's formula exp(least(attempts, 10)) seconds)
    const first = await until('the first failed attempt', async () => {
      const row = await ledgerRow(h.owner, job.queueJobId)
      return row?.status === 'queued' && row.attempts === 1 ? row : undefined
    })
    assert.equal(first.last_error, 'Error: planned failure 1 of 2')
    let q = (await queueRow(h.owner, job.queueJobId))!
    assert.equal(q.attempts, 1)
    assert.equal(q.last_error, 'Error: planned failure 1 of 2')
    assert.ok(q.due_in_s > 1.5 && q.due_in_s < 2.75, `first backoff ~2.7 s, got ${q.due_in_s}`)
    assert.ok(new Date(first.run_at).getTime() - Date.now() > 1000, 'the ledger shows the next attempt time')
    await makeDueNow(h.owner, job.queueJobId)
    // attempt 2 fails: due in exp(2) = 7.389 s
    await until('the second failed attempt', async () => (await ledgerRow(h.owner, job.queueJobId))?.attempts === 2 && (await status(job)) === 'queued')
    q = (await queueRow(h.owner, job.queueJobId))!
    assert.ok(q.due_in_s > 6.2 && q.due_in_s < 7.4, `second backoff ~7.4 s, got ${q.due_in_s}`)
    await makeDueNow(h.owner, job.queueJobId)
    const done = await until('success on attempt 3', async () => ((await status(job)) === 'succeeded' ? await ledgerRow(h.owner, job.queueJobId) : undefined))
    assert.equal(done.attempts, 3)
    assert.ok(done.finished_at)
    assert.equal(await queueRow(h.owner, job.queueJobId), undefined, 'Graphile deletes finished jobs; the ledger keeps the history')
  })

  test('after max attempts the failure is permanent: the ledger says failed with the attempts and a redacted error', async () => {
    const job = await enqueue('system.fail_n_times', { failures: 9 }, { maxAttempts: 2 })
    await start()
    await until('attempt 1', async () => (await ledgerRow(h.owner, job.queueJobId))?.attempts === 1 && (await status(job)) === 'queued')
    await makeDueNow(h.owner, job.queueJobId)
    const row = await until('permanent failure', async () => ((await status(job)) === 'failed' ? await ledgerRow(h.owner, job.queueJobId) : undefined))
    assert.equal(row.attempts, 2)
    assert.equal(row.max_attempts, 2)
    assert.equal(row.last_error, 'Error: planned failure 2 of 9')
    assert.ok(row.finished_at)
    const q = (await queueRow(h.owner, job.queueJobId))!
    assert.equal(q.attempts, q.max_attempts, 'Graphile keeps the exhausted job and will not run it again')
    assert.equal(q.locked_by, null)
  })

  test('a payload that is invalid at run time (a job added by hand) fails the attempt with a message that names no value', async () => {
    await h.owner.query(`select graphile_worker.add_job('system.sleep', '{"ms":"sup3r-secret-value"}'::json, max_attempts => 1)`)
    await start() // reconciliation at start adopts the hand-made job into the ledger
    const row = await until('the failed hand-made job', async () => (await h.owner.query(`select status, last_error from job_records where job_type = 'system.sleep'`)).rows.find((r) => r.status === 'failed'))
    assert.match(row.last_error, /^JobError: payload for system\.sleep refused: ms: invalid_type$/)
    assert.doesNotMatch(String(row.last_error) + lines.join('\n'), /sup3r-secret-value/)
  })

  test('errors that quote a URL, a token or a payload value never reach the ledger, the queue or the logs', async () => {
    const dbUrl = 'postgres://marketplace_app:hunter2hunter2hunter2@db:5432/x'
    const job = await enqueue('system.ping', { note: 'private-note-value' }, { maxAttempts: 1 })
    await start({
      'system.ping': async (payload) => {
        throw new Error(`could not reach ${dbUrl} with token=abcdef123456 for ${payload.note}`)
      },
    })
    const row = await until('the failed job', async () => ((await status(job)) === 'failed' ? await ledgerRow(h.owner, job.queueJobId) : undefined))
    const q = (await queueRow(h.owner, job.queueJobId))!
    for (const text of [row.last_error ?? '', q.last_error ?? '', lines.join('\n')]) {
      assert.doesNotMatch(text, /hunter2|postgres:\/\/|abcdef123456/)
    }
    assert.match(row.last_error ?? '', /^Error: could not reach \[url\]/)
    assert.doesNotMatch(lines.join('\n'), /\n\s+at /, 'no stack traces in the log')
  })
})

describe('priority, dedupe and at-least-once', { skip: skipDb }, () => {
  test('a critical job overtakes queued normal and low jobs (lower number first), equal priorities run in enqueue order', async () => {
    const jobs = {
      low: await enqueue('system.ping', { note: 'low' }, { priority: 'low' }),
      n1: await enqueue('system.ping', { note: 'n1' }, { priority: 'normal' }),
      n2: await enqueue('system.ping', { note: 'n2' }, { priority: 'normal' }),
      n3: await enqueue('system.ping', { note: 'n3' }, { priority: 'normal' }),
      critical: await enqueue('system.ping', { note: 'critical' }, { priority: 'critical' }), // enqueued LAST
    }
    const order: string[] = []
    await start({ 'system.ping': async (_payload, context) => void order.push(context.jobId) }, { WORKER_CONCURRENCY: '1' })
    await until('all five to run', async () => order.length === 5)
    const names = Object.fromEntries(Object.entries(jobs).map(([name, job]) => [job.queueJobId, name]))
    assert.deepEqual(order.map((id) => names[id]), ['critical', 'n1', 'n2', 'n3', 'low'])
  })

  test('jobKey dedupe: two enqueues with one key run ONCE, with the latest payload', async () => {
    const a = await enqueue('system.ping', { note: 'first' }, { jobKey: 'listing-1' })
    const b = await enqueue('system.ping', { note: 'second' }, { jobKey: 'listing-1' })
    assert.equal(b.queueJobId, a.queueJobId)
    const seen: Array<string | undefined> = []
    await start({ 'system.ping': async (payload) => void seen.push(payload.note) })
    await until('the job to finish', async () => (await status(a)) === 'succeeded')
    assert.deepEqual(seen, ['second'])
    assert.equal((await h.owner.query('select count(*)::int as n from job_records')).rows[0].n, 1)
  })

  test('at-least-once with an idempotent handler: a run that did its work but failed is repeated, and the effect is applied once', async () => {
    const effects = new Set<string>()
    let runs = 0
    const job = await enqueue('system.ping', { note: 'idem' }, { maxAttempts: 3 })
    await start({
      'system.ping': async (_payload, context) => {
        runs += 1
        effects.add(`effect:${context.jobId}`) // the idempotent side effect: a keyed write, a no-op the second time
        if (context.attempt === 1) throw new Error('failed after the side effect')
      },
    })
    await until('attempt 1 to fail', async () => (await ledgerRow(h.owner, job.queueJobId))?.attempts === 1 && (await status(job)) === 'queued')
    await makeDueNow(h.owner, job.queueJobId)
    await until('attempt 2 to succeed', async () => (await status(job)) === 'succeeded')
    assert.equal(runs, 2, 'the handler ran twice')
    assert.equal(effects.size, 1, 'the effect exists once')
    assert.equal((await ledgerRow(h.owner, job.queueJobId))?.attempts, 2)
  })

  test('the built-in ping goes through the whole path (enqueue as the app role, run, ledger, queue emptied)', async () => {
    const job = await enqueue('system.ping', {})
    await start()
    const row = await until('ping', async () => ((await status(job)) === 'succeeded' ? await ledgerRow(h.owner, job.queueJobId) : undefined))
    assert.equal(row.attempts, 1)
    assert.ok(row.started_at && row.finished_at)
    assert.equal(await queueRow(h.owner, job.queueJobId), undefined)
  })
})

describe('single instance and shutdown', { skip: skipDb }, () => {
  test('a second worker refuses to start while the first holds the lock, and can start after it stops', async () => {
    const first = await start()
    await assert.rejects(startWorker({ settings: settings(), version: 'test', log: (line) => lines.push(line) }), /another worker instance is running/)
    await first.stop()
    running = undefined
    const second = await startWorker({ settings: settings(), version: 'test', log: (line) => lines.push(line) })
    running = second
  })

  test('graceful stop waits for the in-flight job (it finishes and is recorded) and reports clean', async () => {
    const job = await enqueue('system.sleep', { ms: 700 })
    const worker = await start()
    await until('the job to run', async () => (await status(job)) === 'running')
    const t0 = Date.now()
    const { clean } = await worker.stop()
    running = undefined
    assert.equal(clean, true)
    assert.equal(await status(job), 'succeeded', 'the in-flight job completed before stop() returned')
    assert.ok(Date.now() - t0 >= 300, 'it did wait')
  })

  test('a job that ignores the stop request is forced after the bound: stop() reports not clean, within the bound plus a few seconds', async () => {
    const job = await enqueue('system.sleep', { ms: 20_000 })
    const worker = await start({ 'system.sleep': () => new Promise<void>(() => undefined) }, { WORKER_SHUTDOWN_TIMEOUT_MS: '1000' })
    await until('the job to run', async () => (await status(job)) === 'running')
    const t0 = Date.now()
    const { clean } = await worker.stop()
    running = undefined
    assert.equal(clean, false)
    assert.ok(Date.now() - t0 < 6000, `forced within the bound (took ${Date.now() - t0} ms)`)
    assert.match(lines.join('\n'), /forcing shutdown/)
    const q = (await queueRow(h.owner, job.queueJobId))!
    assert.equal(q.locked_by, null, 'the forced job is released, so a restart retries it at once')
    assert.equal(q.attempts, 1, 'the interrupted attempt counts')
    assert.equal(await status(job), 'running', 'the ledger still says running until the next start reconciles it')
  })

  test('startup releases locks left by a crashed worker and reconciles the ledger', async () => {
    const job = await enqueue('system.ping', {})
    await h.owner.query(`update graphile_worker._private_jobs set locked_at = now(), locked_by = 'worker-dead', attempts = 1`)
    await h.owner.query(`update job_records set status = 'running', attempts = 1`)
    const seen: string[] = []
    await start({ 'system.ping': async (_payload, context) => void seen.push(`${context.attempt}`) })
    await until('the orphaned job to run again', async () => (await status(job)) === 'succeeded')
    assert.deepEqual(seen, ['2'], 'it ran again, as attempt 2 (the crashed attempt counted)')
    assert.match(lines.join('\n'), /released 1 job lock\(s\) left by a crashed worker/)
  })
})

describe('hardening: unknown tasks, hand-made payloads, non-retryable errors, correlation, queues, backoff', { skip: skipDb }, () => {
  const handMade = (task: string, payload: string, attempts = 5) =>
    h.owner.query(`select id::text as id from graphile_worker.add_job($1, $2::json, max_attempts => $3)`, [task, payload, attempts]).then((r) => r.rows[0].id as string)
  const finalRow = (id: string) => until('the job to be failed in the ledger', async () => (await ledgerRow(h.owner, id))?.status === 'failed' ? ledgerRow(h.owner, id) : undefined)

  test('an unknown task identifier in the queue fails in ONE attempt (ledgered as job_type unknown), completes, and is not retried', async () => {
    const id = await handMade('evil.unknown_task', '{}')
    await start()
    const row = await finalRow(id)
    assert.match(row.last_error ?? '', /^NonRetryableError: unknown task "evil\.unknown_task"/)
    assert.equal(row.attempts, 1)
    assert.equal((await h.owner.query('select job_type from job_records where queue_job_id = $1', [id])).rows[0].job_type, 'unknown')
    assert.equal(await queueRow(h.owner, id), undefined, 'completed, so Graphile does not retry it')
  })

  test('a hand-added payload that is oversize, secret-keyed or the wrong shape fails once with a message naming the rule, never the value', async () => {
    const big = JSON.stringify({ note: 'a b c '.repeat(30), k1: 'x y '.repeat(40), k2: 'x y '.repeat(40), k3: 'x y '.repeat(40), k4: 'x y '.repeat(40), k5: 'x y '.repeat(40) })
    const ids = [
      await handMade('system.ping', big),
      await handMade('system.ping', '{"accessToken":"sup3r-secret-token-value"}'),
      await handMade('system.ping', '{"note":{"nested":true}}'),
    ]
    await start()
    for (const id of ids) {
      const row = await finalRow(id)
      assert.equal(row.attempts, 1, 'no retries for a payload that cannot become valid')
      assert.doesNotMatch(row.last_error ?? '', /sup3r-secret/)
      assert.match(row.last_error ?? '', /^JobError: payload/)
    }
    assert.doesNotMatch(lines.join('\n'), /sup3r-secret/)
  })

  test('NonRetryableError: the ledger row is failed after ONE attempt and the job is completed (no retry), the message redacted', async () => {
    const job = await enqueue('system.ping', {}, { maxAttempts: 5 })
    await start({
      'system.ping': async () => {
        throw new NonRetryableError('provider says never, see https://u:pw@host/x')
      },
    })
    const row = await finalRow(job.queueJobId)
    assert.equal(row.attempts, 1)
    assert.equal(row.last_error, 'NonRetryableError: provider says never, see [url]')
    assert.equal(await queueRow(h.owner, job.queueJobId), undefined)
  })

  test('a failed retry-ledger write is logged by class and code and does not change the outcome (task H04)', async () => {
    await h.owner.query('alter table job_retry_events add constraint h04_refuse_all check (false) not valid')
    try {
      const job = await enqueue('system.ping', { note: 'h04-private-note' }, { maxAttempts: 1 })
      await start({ 'system.ping': async () => { throw new NonRetryableError('never') } })
      const row = await finalRow(job.queueJobId)
      assert.equal(row.attempts, 1)
      const text = lines.join('\n')
      assert.match(text, new RegExp(`could not record the retry for job ${job.queueJobId}: \\w+ code=\\w+`))
      assert.doesNotMatch(text, /h04-private-note|h04_refuse_all/)
    } finally {
      await running?.stop()
      running = undefined
      await h.owner.query('alter table job_retry_events drop constraint if exists h04_refuse_all')
    }
  })

  test('the correlation id reaches the handler context and the log lines', async () => {
    const job = await enqueue('system.ping', {}, { correlationId: 'sale:order-77' })
    let seen: string | null = 'unset'
    await start({
      'system.ping': async (_p, context) => {
        seen = context.correlationId
        context.log('hello')
      },
    })
    await until('the job', async () => (await status(job)) === 'succeeded')
    assert.equal(seen, 'sale:order-77')
    assert.ok(lines.some((l) => l.includes('corr=sale:order-77') && l.includes('hello')))
  })

  test('two jobs in one named queue never overlap even with concurrency 3, while unnamed jobs do run concurrently', async () => {
    let active = 0
    let maxActive = 0
    const slow = async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 250))
      active -= 1
    }
    const queued = [await enqueue('system.ping', {}, { queueName: 'acct:one' }), await enqueue('system.ping', {}, { queueName: 'acct:one' }), await enqueue('system.ping', {}, { queueName: 'acct:one' })]
    await start({ 'system.ping': slow }, { WORKER_CONCURRENCY: '3' })
    await until('all three', async () => (await Promise.all(queued.map(status))).every((st) => st === 'succeeded'))
    assert.equal(maxActive, 1, 'one job at a time in a named queue')
    maxActive = 0
    const free = [await enqueue('system.ping', {}), await enqueue('system.ping', {}), await enqueue('system.ping', {})]
    await until('the unnamed jobs', async () => (await Promise.all(free.map(status))).every((st) => st === 'succeeded'))
    assert.ok(maxActive >= 2, `unnamed jobs run in parallel (saw ${maxActive})`)
  })

  test('backoff at attempt 3 is exp(3) s, and at attempt 11 it is capped at exp(10) s; the ledger run_at matches the queue within 1 s', async () => {
    const job = await enqueue('system.fail_n_times', { failures: 30 }, { maxAttempts: 25 })
    await start()
    const failedAt = async (n: number) => {
      await until(`attempt ${n} to fail`, async () => (await ledgerRow(h.owner, job.queueJobId))?.attempts === n && (await status(job)) === 'queued')
      const q = (await queueRow(h.owner, job.queueJobId))!
      const ledgerWait = (new Date((await ledgerRow(h.owner, job.queueJobId))!.run_at).getTime() - Date.now()) / 1000
      assert.ok(Math.abs(ledgerWait - q.due_in_s) < 1, `ledger run_at ${ledgerWait} vs queue ${q.due_in_s}`)
      return q.due_in_s
    }
    await failedAt(1)
    await makeDueNow(h.owner, job.queueJobId)
    await failedAt(2)
    await makeDueNow(h.owner, job.queueJobId)
    const third = await failedAt(3)
    assert.ok(Math.abs(third - Math.exp(3)) < 1.2, `attempt 3 backoff ${third}`)
    await h.owner.query('select graphile_worker.reschedule_jobs(ARRAY[$1::bigint], run_at => now(), attempts => 10)', [job.queueJobId])
    const eleventh = await failedAt(11)
    assert.ok(Math.abs(eleventh - Math.exp(10)) < 5, `capped backoff ${eleventh}`)
  })
})
