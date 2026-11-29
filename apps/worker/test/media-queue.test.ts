// The media pipeline through the real queue (task C03): Graphile Worker on PostgreSQL, the app role, a real FilesystemStorage and the
// fake Telegram client. Retry with backoff, the ledger, scrubbed reasons, derivation chained after download, and the tmp sweep schedule.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { enqueueJob, type EnqueuedJob, type TaskName, type TaskPayload } from '@marketplace/db'
import { readSettings } from '../src/config.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { ensureSweepScheduled, SWEEP_INTERVAL_MS } from '../src/tasks/storage-sweep.ts'
import { TelegramFileError } from '../src/telegram/file-client.ts'
import { createThreadDeriver } from '../src/media/derive-pool.ts'
import { DeriveInfrastructureError } from '../src/media/derive-pool.ts'
import { fileRow, fixture, imageRows, makeContext, makePng, makeServices, seedFile, seedProduct, type Harness } from '../test-support/media.ts'
import { mediaDownloadFile } from '../src/tasks/media-download.ts'
import { appUrl, ledgerRow, makeDueNow, newWorkspace, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'

const SECRET = 'FILEID-SECRET-AgACAgQAAxkBAAIB'
let h: Handles
let workspaceId: string
let dir: string
let env: Harness
let running: RunningWorker | undefined
let lines: string[] = []

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
})
after(async () => {
  await h?.close()
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  workspaceId = await newWorkspace(h.owner)
  dir = mkdtempSync(join(tmpdir(), 'media-queue-'))
  env = makeServices(join(dir, 'storage'))
  lines = []
})
afterEach(async () => {
  await running?.stop()
  running = undefined
  rmSync(dir, { recursive: true, force: true })
})

const start = async (extra: Record<string, string> = {}, services = env.services) => {
  const settings = readSettings({
    DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: '2', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0', ...extra,
  })
  running = await startWorker({ settings, version: 'test', services, log: (line) => lines.push(line) })
}
const enqueue = <T extends TaskName>(task: T, payload: TaskPayload<T>, more: Record<string, unknown> = {}): Promise<EnqueuedJob> =>
  h.appDb.transaction((tx) => enqueueJob(tx, { workspaceId, task, payload, ...more } as never))
const jobOf = async (task: string) => (await h.owner.query('select queue_job_id, status, attempts, last_error from job_records where job_type = $1 order by created_at', [task])).rows as Array<{ queue_job_id: string; status: string; attempts: number; last_error: string | null }>

describe('download and derive through the queue', { skip: skipDb }, () => {
  test('download then derive: the ledger shows both succeeded, the image ends uploaded, no file id anywhere', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const fileRowId = await seedFile(h.owner, s, SECRET)
    env.fake.add(SECRET, fixture('photo.jpg'))
    await enqueue('media.download_file', { workspaceId, fileRowId })
    await start()
    await until('the image to be derived', async () => (await imageRows(h.owner, s.productId))[0]?.upload_state === 'uploaded' || undefined)
    await until('both ledger rows succeeded', async () => ((await jobOf('media.derive_image'))[0]?.status === 'succeeded' && (await jobOf('media.download_file'))[0]?.status === 'succeeded') || undefined)
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'downloaded')
    assert.ok(!lines.join('\n').includes('FILEID-SECRET'))
  })

  test('a transient Telegram failure retries with Graphile backoff and finishes with one original; the ledger shows the scrubbed reason meanwhile', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const fileRowId = await seedFile(h.owner, s, SECRET)
    env.fake.add(SECRET, fixture('photo.png'))
    env.fake.script.push(new TelegramFileError('network'))
    const job = await enqueue('media.download_file', { workspaceId, fileRowId })
    await start()
    const failed = await until('the first attempt to fail', async () => {
      const row = await ledgerRow(h.owner, job.queueJobId)
      return row?.status === 'queued' && row.attempts === 1 ? row : undefined
    })
    assert.match(failed.last_error ?? '', /^Error: telegram download failed: network$/)
    // Robust to scheduler stalls: compare two absolute times (next run vs the start of the attempt), not "seconds from now".
    const gapS = (new Date(failed.run_at).getTime() - new Date(failed.started_at!).getTime()) / 1000
    assert.ok(gapS > 2.3 && gapS < 3.5, `backoff exp(1) = 2.72 s after the attempt, got ${gapS}`)
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'pending')
    await makeDueNow(h.owner, job.queueJobId)
    await until('success', async () => (await ledgerRow(h.owner, job.queueJobId))?.status === 'succeeded' || undefined)
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'downloaded')
    assert.equal((await env.storage.list()).filter((e) => e.key.startsWith('originals/')).length, 1)
  })

  test('a permanent failure ends the job failed on the first attempt with a scrubbed reason; the file row is failed too', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const fileRowId = await seedFile(h.owner, s, SECRET)
    env.fake.add(SECRET, fixture('vector.svg'))
    const job = await enqueue('media.download_file', { workspaceId, fileRowId })
    await start()
    const row = await until('the job to fail', async () => {
      const r = await ledgerRow(h.owner, job.queueJobId)
      return r?.status === 'failed' ? r : undefined
    })
    assert.equal(row.attempts, 1)
    assert.equal(row.last_error, 'NonRetryableError: image_rejected_unsupported_type')
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'failed')
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
    assert.ok(!lines.join('\n').includes('FILEID-SECRET'))
  })
})

describe('storage schedules', { skip: skipDb }, () => {
  const pendingSweeps = async () => (await h.owner.query(`select id, run_at, attempts, key from graphile_worker.jobs where task_identifier = 'storage.sweep_tmp'`)).rows as Array<{ id: string; run_at: Date; attempts: number; key: string }>

  test('the sweep is seeded once at start and restarts do not double it or push it out', async () => {
    await start({ STORAGE_ROOT: env.root })
    const first = await until('the seeded sweep', async () => ((await pendingSweeps()).length === 1 ? (await pendingSweeps())[0] : undefined))
    assert.equal(first.key, 'storage.sweep_tmp:sweep')
    await running!.stop()
    running = undefined
    await ensureSweepScheduled(h.appDb)
    await ensureSweepScheduled(h.appDb)
    const again = await pendingSweeps()
    assert.equal(again.length, 1)
    assert.equal(again[0]!.id, first.id)
    assert.equal(new Date(again[0]!.run_at).getTime(), new Date(first.run_at).getTime(), 'run_at preserved')
  })

  test('without STORAGE_ROOT nothing is scheduled; with it but before the owner exists, the schedule waits (no workspace, no job)', async () => {
    await start({}, { ...env.services, storage: null, sweepTmp: null }) // what the process builds when STORAGE_ROOT is not set
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal((await pendingSweeps()).length, 0)
    await running!.stop()
    running = undefined
    await h.reset() // no workspace: the owner has not set up yet
    assert.equal(await ensureSweepScheduled(h.appDb), false)
    assert.equal((await pendingSweeps()).length, 0)
  })

  test('a due sweep removes stale temp files only, keeps fresh ones, and schedules the next run 6 hours out (one pending job)', async () => {
    mkdirSync(join(env.root, 'tmp'), { recursive: true })
    const stale = join(env.root, 'tmp', 'stale.part')
    const fresh = join(env.root, 'tmp', 'fresh.part')
    writeFileSync(stale, 'x')
    writeFileSync(fresh, 'y')
    const old = new Date(Date.now() - 2 * 3600_000)
    utimesSync(stale, old, old)
    await start({ STORAGE_ROOT: env.root })
    const seeded = await until('the seeded sweep', async () => ((await pendingSweeps()).length === 1 ? (await pendingSweeps())[0] : undefined))
    await makeDueNow(h.owner, seeded.id)
    await until('the next sweep to be scheduled', async () => {
      const jobs = await pendingSweeps()
      return jobs.length === 1 && jobs[0]!.id !== seeded.id ? jobs[0] : undefined
    })
    const [next] = await pendingSweeps()
    const dueInMs = new Date(next!.run_at).getTime() - Date.now()
    assert.ok(dueInMs > SWEEP_INTERVAL_MS - 60_000 && dueInMs <= SWEEP_INTERVAL_MS, `next run about 6 h out, got ${Math.round(dueInMs / 60_000)} min`)
    assert.deepEqual(readdirSync(join(env.root, 'tmp')), ['fresh.part'])
    assert.ok(lines.some((l) => l.includes('tmp sweep removed 1 stale file(s)')))
  })

  test('the orphan report is age-aware and REPORT-ONLY: it counts old unreferenced files, ignores young and referenced ones, deletes nothing', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const fileRowId = await seedFile(h.owner, s, SECRET)
    env.fake.add(SECRET, fixture('photo.png'))
    await enqueue('media.download_file', { workspaceId, fileRowId })
    await start({ STORAGE_ROOT: env.root })
    await until('the download and its derivation', async () => (await imageRows(h.owner, s.productId))[0]?.upload_state === 'uploaded' || undefined)
    const base = join(env.root, 'originals', workspaceId, s.productId)
    const oldOrphan = join(base, '11111111-1111-4111-8111-111111111111.png')
    const youngOrphan = join(base, '22222222-2222-4222-8222-222222222222.png')
    writeFileSync(oldOrphan, 'o')
    writeFileSync(youngOrphan, 'y')
    const longAgo = new Date(Date.now() - 3 * 24 * 3600_000)
    utimesSync(oldOrphan, longAgo, longAgo)
    const before = (await env.storage.list()).length
    const job = await enqueue('storage.report_orphans', { olderThanMs: 24 * 3600_000 })
    await until('the report', async () => (await ledgerRow(h.owner, job.queueJobId))?.status === 'succeeded' || undefined)
    assert.ok(lines.some((l) => l.includes('orphan report: 1 object(s) older than 24 h, 1 bytes')), lines.filter((l) => l.includes('orphan')).join('|'))
    assert.equal((await env.storage.list()).length, before, 'nothing deleted')
    assert.ok(!lines.join('\n').includes('originals/'), 'keys are not logged')
  })
})

describe('derive queue behaviour', { skip: skipDb }, () => {
  /** Puts `n` pending images in place (downloaded by the real handler, so their derive jobs are enqueued on `media:derive` like production). */
  const pendingImages = async (n: number) => {
    const s = await seedProduct(h.owner, workspaceId)
    for (let i = 0; i < n; i++) {
      env.fake.add(`f${i}`, makePng(32 + i, 16, i))
      await mediaDownloadFile({ workspaceId, fileRowId: await seedFile(h.owner, s, `f${i}`) }, makeContext(h.appDb, env.services))
    }
    return s
  }

  test('media:derive is serial: with worker concurrency 4 and 3 queued derivations at most ONE runs at a time (queue, not just the thread mutex)', async () => {
    const s = await pendingImages(3)
    const real = createThreadDeriver()
    let active = 0
    let maxActive = 0
    const instrumented = async (bytes: Uint8Array, o?: { signal?: AbortSignal }) => {
      active++
      maxActive = Math.max(maxActive, active)
      try {
        await new Promise((resolve) => setTimeout(resolve, 150))
        return await real(bytes, o)
      } finally {
        active--
      }
    }
    await start({ WORKER_CONCURRENCY: '4' }, { ...env.services, derive: instrumented })
    await until('all three derived', async () => (await imageRows(h.owner, s.productId)).every((i) => i.upload_state === 'uploaded') || undefined)
    assert.equal(maxActive, 1)
  })

  test('shutdown with a derivation in flight: stop does not hang, the job goes back to the queue, the image stays pending', async () => {
    const s = await pendingImages(1)
    let started = false
    const hanging = (_bytes: Uint8Array, o?: { signal?: AbortSignal }) =>
      new Promise<never>((_, reject) => {
        started = true
        o?.signal?.addEventListener('abort', () => reject(new DeriveInfrastructureError('aborted')), { once: true })
      })
    await start({ WORKER_SHUTDOWN_TIMEOUT_MS: '3000' }, { ...env.services, derive: hanging })
    await until('the derivation to start', async () => started || undefined)
    const began = performance.now()
    const result = await running!.stop()
    running = undefined
    assert.ok(performance.now() - began < 6000, 'stop returned within its bound')
    assert.equal(result.clean, true)
    const [job] = await jobOf('media.derive_image')
    assert.equal(job!.status, 'queued', 'the attempt failed and the job waits for its retry')
    assert.equal((await imageRows(h.owner, s.productId))[0]!.upload_state, 'pending')
  })
})

describe('sweep wiring through startWorker (no services override)', { skip: skipDb }, () => {
  const bare = async (extra: Record<string, string>) => {
    const settings = readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0', HEARTBEAT_INTERVAL_MS: '100', ...extra })
    running = await startWorker({ settings, version: 'test', log: (line) => lines.push(line) })
  }
  const sweeps = async () => (await h.owner.query(`select id from graphile_worker.jobs where task_identifier = 'storage.sweep_tmp'`)).rows.length

  test('with STORAGE_ROOT and no workspace yet, the heartbeat tick seeds the schedule once the workspace exists', async () => {
    await h.reset() // no workspace
    await bare({ STORAGE_ROOT: env.root })
    await new Promise((resolve) => setTimeout(resolve, 350))
    assert.equal(await sweeps(), 0)
    await newWorkspace(h.owner)
    await until('the sweep to be seeded', async () => (await sweeps()) === 1 || undefined)
    await new Promise((resolve) => setTimeout(resolve, 350))
    assert.equal(await sweeps(), 1, 'later ticks do not add more')
  })

  test('without STORAGE_ROOT nothing is ever scheduled', async () => {
    await bare({})
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(await sweeps(), 0)
  })
})
