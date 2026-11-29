// Telegram submission finalisation through the REAL worker (task C02): the persisted completion timer survives a restart (nothing is
// held in memory between recording the parts and starting the worker), a re-delivered or duplicated job creates no second product,
// racing handlers create one, /cancel removes the timer. Runs as the TEST APP ROLE (DML-only), like the container does.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { cancelSubmission, enqueueJob, getSubmission, recordIncomingMessage, type IncomingMessage } from '@marketplace/db'
import { readSettings } from '../src/config.ts'
import { handlers } from '../src/tasks/index.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { appUrl, ledgerRow, newWorkspace, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'

let h: Handles
let workspaceId: string
let dir: string
let running: RunningWorker | undefined
let lines: string[] = []

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
  dir = mkdtempSync(join(tmpdir(), 'worker-telegram-'))
})
after(async () => {
  await h?.close()
  if (h) {
    // Every pool this file opened is closed: fewer leaked connections against the app role's cluster-wide limit.
    assert.equal(h.app.totalCount, 0, 'app pool closed')
    assert.equal(h.owner.totalCount, 0, 'owner pool closed')
  }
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

// WORKER_POOL_MAX is explicit and minimal (concurrency + 3, the smallest the worker accepts); the test pools of `openPools` are 4 each.
const start = async (concurrency = 1, over: Partial<typeof handlers> = {}) => {
  const settings = readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: String(concurrency), WORKER_POOL_MAX: String(concurrency + 3), WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0' })
  running = await startWorker({ settings, version: 'test', handlers: { ...handlers, ...over }, log: (line) => lines.push(line) })
  return running
}
// Canaries: unique values that cannot appear in a log line by chance (random ids, timestamps) so the leak assertion below is exact.
const CHAT = 7100200300n
let update = 1n
// Parts "received" a minute ago: their persisted timer is already due when the worker starts.
const part = (messageId: number, over: Partial<IncomingMessage> = {}): IncomingMessage => ({
  workspaceId, updateId: update++, chatId: CHAT, senderId: 7n, messageId: BigInt(messageId), mediaGroupId: 'album-1', receivedAt: new Date(Date.now() - 60_000),
  files: [{ fileId: `leak-canary-file-${messageId}` }], ...over,
})
const record = (m: IncomingMessage) => recordIncomingMessage(h.appDb, m)
const products = async () => (await h.owner.query(`select id, original_title, status, review_status, on_hand from products`)).rows
const submissionState = async (id: string) => (await getSubmission(h.appDb, workspaceId, id))?.state
const recordAlbum = async (): Promise<string> => {
  const r = await record(part(1, { caption: 'Brass candle holder\nPrice: 12.50' }))
  assert.equal(r.outcome, 'recorded')
  await record(part(3))
  await record(part(2))
  return (r as { submissionId: string }).submissionId
}

describe('telegram.finalise_submission', { skip: skipDb }, () => {
  test('after a restart (parts recorded, no worker running, nothing in memory) the persisted timer creates exactly one product', async () => {
    const id = await recordAlbum()
    assert.equal((await products()).length, 0)
    await start() // the "restart": a worker that has never seen the parts
    await until('the product', async () => (await products()).length === 1)
    const [p] = await products()
    assert.deepEqual({ t: p.original_title, s: p.status, r: p.review_status, n: p.on_hand }, { t: 'Brass candle holder', s: 'UNLISTED', r: 'draft', n: 1 })
    assert.equal(await submissionState(id), 'product_created')
    const job = (await h.owner.query(`select status, attempts from job_records where job_type = 'telegram.finalise_submission'`)).rows
    assert.deepEqual(job, [{ status: 'succeeded', attempts: 1 }])
    const files = (await h.owner.query(`select download_state from telegram_files`)).rows
    assert.equal(files.length, 3)
    assert.ok(lines.some((l) => l.includes('finalise submission: created')))
    // personal data never reaches the log
    const log = lines.join('\n')
    for (const canary of ['Brass candle holder', '7100200300', 'leak-canary-file-']) assert.ok(!log.includes(canary), `the log leaks ${canary}`)
  })

  test('a re-delivered job (same task enqueued again, as after a crash) and duplicate jobs racing at concurrency 3 create no second product', async () => {
    const id = await recordAlbum()
    const payload = { workspaceId, submissionId: id }
    // three more jobs for the same submission WITHOUT a job key: nothing dedupes them except the handler's own idempotency
    for (let i = 0; i < 3; i++) await h.appDb.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'telegram.finalise_submission', payload, runAt: new Date(Date.now() - 1000) }))
    await start(3)
    await until('all four jobs done', async () => (await h.owner.query(`select count(*)::int as n from job_records where status = 'succeeded' and job_type = 'telegram.finalise_submission'`)).rows[0].n === 4)
    assert.equal((await products()).length, 1)
    assert.equal((await h.owner.query(`select count(*)::int as n from inventory_movements`)).rows[0].n, 1)
    const outcomes = lines.filter((l) => l.includes('finalise submission:'))
    assert.equal(outcomes.filter((l) => l.includes(': created')).length, 1)
    assert.equal(outcomes.filter((l) => l.includes('already_created')).length, 3)
  })

  test('/cancel before the worker runs removes the timer: no product, ledger cancelled', async () => {
    const id = await recordAlbum()
    assert.deepEqual(await cancelSubmission(h.appDb, { workspaceId, submissionId: id }), { outcome: 'cancelled' })
    assert.equal((await h.owner.query(`select count(*)::int as n from graphile_worker._private_jobs`)).rows[0].n, 0)
    await start()
    // Proof that the worker is polling and running jobs: a ping goes through. No fixed sleep.
    const ping = await h.appDb.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'system.ping', payload: {} }))
    await until('the ping job', async () => (await ledgerRow(h.owner, ping.queueJobId))?.status === 'succeeded')
    assert.equal((await products()).length, 0)
    assert.equal(await submissionState(id), 'discarded')
    assert.deepEqual((await h.owner.query(`select status from job_records where job_type = 'telegram.finalise_submission'`)).rows, [{ status: 'cancelled' }])
  })

  test('a job that runs before a newer part moved the timer re-arms it and creates nothing yet', async () => {
    const id = await recordAlbum()
    // a part arriving "now": the persisted timer moves to now + 4 s, the pending job is replaced (one job)
    await record(part(4, { receivedAt: new Date() }))
    assert.equal((await h.owner.query(`select count(*)::int as n from graphile_worker._private_jobs`)).rows[0].n, 1)
    // an extra stale job, due now, runs first
    const stale = await h.appDb.transaction((tx) => enqueueJob(tx, { workspaceId, task: 'telegram.finalise_submission', payload: { workspaceId, submissionId: id }, runAt: new Date(Date.now() - 1000) }))
    await start()
    await until('the stale job', async () => (await ledgerRow(h.owner, stale.queueJobId))?.status === 'succeeded')
    assert.equal((await products()).length, 0, 'not finalised while the quiet window is open')
    await until('the real timer', async () => (await products()).length === 1, 20_000)
    assert.equal((await h.owner.query(`select count(*)::int as n from telegram_files`)).rows[0].n, 4)
  })

  test('a job for a submission that does not exist fails once, without retry', async () => {
    const job = await h.appDb.transaction((tx) =>
      enqueueJob(tx, { workspaceId, task: 'telegram.finalise_submission', payload: { workspaceId, submissionId: '00000000-0000-4000-8000-000000000000' } }))
    await start()
    const row = await until('the failed ledger row', async () => {
      const r = await ledgerRow(h.owner, job.queueJobId)
      return r?.status === 'failed' ? r : undefined
    })
    assert.equal(row.attempts, 1)
  })

  test('a job that is RUNNING while another part arrives: no product yet, one replacement job, then exactly one product with every file', async () => {
    await h.owner.query(`insert into settings (workspace_id, key, value) values ($1, 'telegram.capture', '{"quietMs": 1000}')`, [workspaceId])
    const id = await recordAlbum()
    let entered!: () => void
    const inHandler = new Promise<void>((resolve) => (entered = resolve))
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let first = true
    await start(2, {
      'telegram.finalise_submission': async (payload, context) => {
        if (first) {
          first = false
          entered()
          await gate
        }
        await handlers['telegram.finalise_submission'](payload, context)
      },
    })
    await inHandler
    // the part arrives while the first job is running (locked): the timer moves, Graphile adds a NEW pending job (the key was cleared)
    await record(part(4, { receivedAt: new Date() }))
    const pending = (await h.owner.query(`select count(*)::int as n from graphile_worker._private_jobs where locked_at is null`)).rows[0].n
    assert.equal(pending, 1, 'one replacement job is pending')
    release()
    await until('the product', async () => (await products()).length === 1, 20_000)
    await until('both jobs done', async () => (await h.owner.query(`select count(*)::int as n from job_records where status = 'succeeded' and job_type = 'telegram.finalise_submission'`)).rows[0].n === 2)
    assert.equal((await products()).length, 1)
    assert.equal((await h.owner.query(`select count(*)::int as n from telegram_files`)).rows[0].n, 4)
    assert.equal(await submissionState(id), 'product_created')
    // scoped to the finalise task: the product also queues its media downloads and the received notification (default hooks)
    assert.equal((await h.owner.query(`select count(*)::int as n from job_records where job_type = 'telegram.finalise_submission'`)).rows[0].n, 2)
    assert.equal((await h.owner.query(`select count(*)::int as n from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'telegram.finalise_submission'`)).rows[0].n, 0)
    const outcomes = lines.filter((l) => l.includes('finalise submission:'))
    assert.equal(outcomes.filter((l) => l.includes(': created')).length, 1)
  })
})
