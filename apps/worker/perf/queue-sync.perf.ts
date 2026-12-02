// Queue and sync latency (task H05, docs/performance.md): the real Graphile Worker on PostgreSQL with trivial handlers (throughput and enqueue-to-start), and the real
// quantity-sync path against the M02 mock provider (sale committed -> remote quantity updated), plus one reconciliation run. NOT in `pnpm test`: `pnpm perf`.
// Budgets are generous multiples of the measured figures (a lost wake-up, a poll-only loop or an N+1 fails them; a slow laptop does not). PERF_SKIP=1 skips.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'
import { enqueueJob, runCommitSale, type Db } from '@marketplace/db'
import { perfSkipped, report } from '@marketplace/db/perf-measure'
import { readSettings } from '../src/config.ts'
import { reconcileAccount } from '../src/reconcile/run.ts'
import { handlers } from '../src/tasks/index.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { appUrl, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'
import { makeContext } from '../test-support/media.ts'
import { createWorld, type World } from '../test-support/reliability.ts'

const skip = skipDb || (perfSkipped ? 'PERF_SKIP=1' : false)
let h: Handles
let w: World
let dir: string
let running: RunningWorker | undefined

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
  dir = mkdtempSync(join(tmpdir(), 'worker-perf-'))
})
after(async () => {
  await running?.stop()
  await h?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  if (skipDb) return
  await running?.stop()
  running = undefined
  await h.reset()
  w = await createWorld(h)
})

const settings = (extra: Record<string, string> = {}) =>
  readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '1000', WORKER_CONCURRENCY: '2', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0', ...extra })

describe('queue throughput and enqueue-to-start latency', { skip }, () => {
  test('2,000 jobs drain; then single jobs start within a second of being enqueued (the worker is woken, not polled)', async () => {
    const JOBS = 2000
    for (let from = 0; from < JOBS; from += 100) {
      await h.appDb.transaction(async (tx) => {
        for (let i = from; i < from + 100; i++) await enqueueJob(tx, { workspaceId: w.workspaceId, task: 'system.ping', payload: { note: `n-${i}` } })
      })
    }
    assert.equal((await h.owner.query(`select count(*)::int n from job_records where status = 'queued'`)).rows[0].n, JOBS, 'every job has a ledger row')
    let done = 0
    const started = new Map<string, number>()
    running = await startWorker({ settings: settings(), version: 'perf', handlers: { ...handlers, 'system.ping': async ({ note }) => { done += 1; started.set(String(note), Date.now()) } }, log: () => undefined })
    const t0 = performance.now()
    await until(`${JOBS} jobs`, async () => done >= JOBS || undefined, 120_000, 50)
    const seconds = (performance.now() - t0) / 1000
    report('worker', 'queue: jobs per second (2,000 trivial jobs, concurrency 2)', [JOBS / seconds], null, { unit: 'jobs/s', note: 'informational' })
    assert.ok(JOBS / seconds > 20, `throughput ${Math.round(JOBS / seconds)} jobs/s is below the 20 jobs/s floor`)
    await until('ledger settled', async () => (await h.owner.query(`select count(*)::int n from job_records where status = 'succeeded'`)).rows[0].n === JOBS || undefined, 60_000)

    const samples: number[] = []
    for (let i = 0; i < 30; i++) {
      const note = `lat-${i}`
      const enqueued = Date.now()
      await h.appDb.transaction((tx) => enqueueJob(tx, { workspaceId: w.workspaceId, task: 'system.ping', payload: { note } }))
      await until(`job ${note}`, async () => started.get(note) || undefined, 10_000, 5)
      samples.push(started.get(note)! - enqueued)
    }
    report('worker', 'queue: enqueue-to-handler-start latency (idle worker)', samples, 1000)
  })
})

describe('sync latency with the mock provider', { skip }, () => {
  test('sale committed -> remote quantity updated (the quantity-sync path, critical queue)', async () => {
    const account = await w.connected()
    const { productId, remoteId } = await w.liveProduct(60, account)
    running = await startWorker({ settings: settings(), version: 'perf', handlers, services: { marketplace: w.resolver, accounts: w.rt }, log: () => undefined })
    const remoteQuantity = () => w.mock.remote.listings().find((l) => l.ref.listingId === remoteId)?.quantity
    const samples: number[] = []
    for (let n = 1; n <= 20; n++) {
      const lineId = await w.orderLine(account, productId, 1)
      const t = performance.now()
      const result = await runCommitSale(w.db() as Db, { workspaceId: w.workspaceId, orderLineId: lineId })
      assert.equal(result.status, 'committed')
      await until(`remote quantity ${60 - n}`, async () => remoteQuantity() === 60 - n || undefined, 20_000, 5)
      samples.push(performance.now() - t)
    }
    assert.equal(await w.onHand(productId), 40)
    assert.equal(await w.ledgerSum(productId), 40 - 60, 'the ledger holds exactly the 20 sales')
    assert.equal(w.mock.scenarios.callCount('listing.set_quantity'), 20, 'one remote write per sale, no repeats')
    report('worker', 'sync: sale committed to remote quantity updated', samples, 3000)
  })

  test('reconciliation of one account with 1,000 live listings (read only, through the mock)', async () => {
    const account = await w.connected()
    for (let i = 0; i < 1000; i++) await w.liveProduct(3, account)
    const ctx = makeContext(w.db(), w.services())
    const t = performance.now()
    const outcome = await reconcileAccount({ workspaceId: w.workspaceId, accountId: account }, ctx)
    const ms = performance.now() - t
    assert.deepEqual(outcome, { code: 'ok', status: 'succeeded' })
    assert.equal(await w.count('reconciliation_differences'), 0, 'a clean account records nothing')
    report('worker', 'reconcile: one account, 1,000 listings, 10 pages', [ms], 30_000, { note: 'one run' })
  })
})
