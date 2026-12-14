// Real worker PROCESSES against PostgreSQL as the app role: crash recovery (SIGKILL mid-job, a new worker runs the job again),
// graceful shutdown by signal, and the import smoke test of the BUNDLED entry (dist/index.js) that the container runs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, beforeEach, describe, test } from 'node:test'
import { enqueueJob, type EnqueuedJob } from '@marketplace/db'
import { appUrl, distEntry, ledgerRow, newWorkspace, openPools, prepare, queueRow, skipDb, spawnWorker, srcEntry, until, workerDir, type Child, type Handles } from '../test-support/helpers.ts'

let h: Handles
let workspaceId: string
let children: Child[] = []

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
})
const track = (child: Child) => {
  children.push(child)
  return child
}
const cleanup = () => {
  for (const child of children) child.cleanup()
  children = []
}
const enqueue = (task: 'system.ping' | 'system.sleep', payload: Record<string, unknown>): Promise<EnqueuedJob> =>
  h.appDb.transaction((tx) => enqueueJob(tx, { workspaceId, task, payload } as never))
const env = (extra: Record<string, string> = {}) => ({ DATABASE_URL: appUrl as string, ...extra })

describe('crash recovery and shutdown (src entry)', { skip: skipDb }, () => {
  test('SIGKILL mid-job: the job stays locked in the queue, a new worker releases it at startup and runs it again', async () => {
    try {
      const job = await enqueue('system.sleep', { ms: 60_000 })
      const a = track(spawnWorker(srcEntry, env()))
      await a.waitFor('started, database reachable')
      await until('the job to be running', async () => (await ledgerRow(h.owner, job.queueJobId))?.status === 'running')
      const locked = (await queueRow(h.owner, job.queueJobId))!
      assert.ok(locked.locked_by && locked.locked_at, 'the queue holds a lock for the running job')
      assert.equal(locked.attempts, 1)

      a.kill('SIGKILL')
      await a.exited
      // Without recovery this lock would hold the job for Graphile's hard-coded 4 hours.
      const orphan = (await queueRow(h.owner, job.queueJobId))!
      assert.ok(orphan.locked_by, 'the dead worker left the job locked')
      assert.equal((await ledgerRow(h.owner, job.queueJobId))?.status, 'running', 'and the ledger still says running')

      const b = track(spawnWorker(srcEntry, env({ WORKER_SHUTDOWN_TIMEOUT_MS: '3000' })))
      await b.waitFor('started, database reachable')
      assert.match(b.output(), /released 1 job lock\(s\) left by a crashed worker/)
      await until('the job to run again', async () => {
        const row = await ledgerRow(h.owner, job.queueJobId)
        return row?.status === 'running' && row.attempts === 2 ? row : undefined
      })
      const again = (await queueRow(h.owner, job.queueJobId))!
      assert.equal(again.attempts, 2, 'the crashed attempt counted, this is the second')
      assert.notEqual(again.locked_by, orphan.locked_by, 'a different worker holds it now')

      // The sleeping job is told to stop shortly before the bound; the worker exits 0 and the job goes back to waiting for a retry.
      b.kill('SIGTERM')
      assert.equal(await b.exited, 0)
      assert.equal((await ledgerRow(h.owner, job.queueJobId))?.status, 'queued')
      assert.equal((await ledgerRow(h.owner, job.queueJobId))?.attempts, 2)
    } finally {
      cleanup()
    }
  })

  test('SIGTERM while a job runs: the worker waits for it, records it as succeeded, then exits 0', async () => {
    try {
      const job = await enqueue('system.sleep', { ms: 1500 })
      const worker = track(spawnWorker(srcEntry, env({ WORKER_SHUTDOWN_TIMEOUT_MS: '10000' })))
      await worker.waitFor('started, database reachable')
      await until('the job to be running', async () => (await ledgerRow(h.owner, job.queueJobId))?.status === 'running')
      const t0 = Date.now()
      worker.kill('SIGTERM')
      assert.equal(await worker.exited, 0)
      assert.equal((await ledgerRow(h.owner, job.queueJobId))?.status, 'succeeded', 'the in-flight job finished before the process exited')
      assert.ok(Date.now() - t0 >= 400, 'it really waited for the job')
      assert.match(worker.output(), /SIGTERM received, stopping/)
    } finally {
      cleanup()
    }
  })

  test('losing the single-instance lock connection (pg_terminate_backend) stops the worker with exit 1', async () => {
    try {
      const worker = track(spawnWorker(srcEntry, env()))
      await worker.waitFor('started, database reachable')
      const killed = await h.owner.query(
        `select pg_terminate_backend(l.pid) as ok from pg_locks l join pg_stat_activity a on a.pid = l.pid
         where l.locktype = 'advisory' and l.granted and a.application_name = 'worker' and a.datname = current_database()`,
      )
      assert.equal(killed.rowCount, 1, 'exactly one session holds the worker lock')
      assert.equal(await worker.exited, 1)
      assert.match(worker.output(), /single-instance lock connection/)
      assert.doesNotMatch(worker.output(), /postgres:\/\//)
    } finally {
      cleanup()
    }
  })

  test('a second worker process refuses to start while one runs (one replica) and exits 1', async () => {
    try {
      const first = track(spawnWorker(srcEntry, env()))
      await first.waitFor('started, database reachable')
      const second = track(spawnWorker(srcEntry, env({ WORKER_LOCK_WAIT_MS: '300' })))
      assert.equal(await second.exited, 1)
      assert.match(second.output(), /another worker instance is running/)
      assert.doesNotMatch(second.output(), /postgres:\/\//)
      first.kill('SIGTERM')
      assert.equal(await first.exited, 0)
    } finally {
      cleanup()
    }
  })
})

describe('import smoke test of the BUNDLED worker (what the container runs)', { skip: skipDb }, () => {
  test('vite build produces dist/index.js; running it, a system.ping enqueued through @marketplace/db succeeds in job_records', async () => {
    const build = spawnSync('pnpm', ['exec', 'vite', 'build'], { cwd: workerDir, encoding: 'utf8', timeout: 120_000 })
    assert.equal(build.status, 0, build.stdout + build.stderr)
    assert.ok(existsSync(distEntry))
    // The bundle is several files (dist/index.js, the derivation thread dist/derive-thread.js and shared chunks under dist/assets).
    const distDir = join(workerDir, 'dist')
    const bundleFiles = [join(distDir, 'index.js'), join(distDir, 'derive-thread.js'), ...(existsSync(join(distDir, 'assets')) ? readdirSync(join(distDir, 'assets')).map((f) => join(distDir, 'assets', f)) : [])]
    assert.ok(existsSync(join(distDir, 'derive-thread.js')), 'the derivation thread is built next to the entry')
    const bundle = bundleFiles.map((f) => readFileSync(f, 'utf8')).join('\n')
    assert.doesNotMatch(bundle, /better-auth|better_auth|@better-auth|BETTER_AUTH|@clerk\/|CLERK_SECRET_KEY|VITE_CLERK/i, 'the bundle contains no auth library or variable')
    // Workspace packages must be bundled in: no static, side-effect or dynamic import of @marketplace/* survives.
    assert.doesNotMatch(bundle, /(?:from|import)\s*\(?\s*["']@marketplace\//, 'no @marketplace/ import left at run time')
    // Every bare specifier still imported at run time must be a declared dependency of the worker (deploy --prod installs only those).
    const pkg = JSON.parse(readFileSync(join(workerDir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    const specifiers = [...bundle.matchAll(/(?:from|import)\s*\(?\s*["']([^"'.][^"']*)["']/g)].map((m) => m[1] as string).filter((spec) => !spec.startsWith('node:'))
    const packages = new Set(specifiers.map((spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0] as string)))
    assert.ok(packages.size >= 3, 'the check sees the external imports')
    for (const name of packages) assert.ok(name in pkg.dependencies, `${name} is imported by the bundle but is not in apps/worker dependencies`)
    // The BUNDLED thread (what the container runs) derives a real image with the external jSquash packages.
    const { createThreadDeriver } = await import('../src/media/derive-pool.ts')
    const derived = await createThreadDeriver({ threadUrl: pathToFileURL(join(distDir, 'derive-thread.js')) })(readFileSync(join(workerDir, '../../packages/storage/test/fixtures/photo.png')))
    assert.deepEqual(derived.variants.map((v) => v.variant), ['thumb-320', 'web-1600'])
    try {
      // HEARTBEAT_INTERVAL_MS is short so the database heartbeat is visible too. No auth variable is given or needed.
      const worker = track(spawnWorker(distEntry, env({ HEARTBEAT_INTERVAL_MS: '200' })))
      await worker.waitFor('started, database reachable')
      const job = await enqueue('system.ping', { note: 'smoke' })
      const row = await until('the ping to succeed', async () => ((await ledgerRow(h.owner, job.queueJobId))?.status === 'succeeded' ? await ledgerRow(h.owner, job.queueJobId) : undefined))
      assert.equal(row.attempts, 1)
      await until('the database heartbeat', async () => (await h.owner.query(`select 1 from settings where key = 'worker.heartbeat'`)).rowCount === 1)
      worker.kill('SIGTERM')
      assert.equal(await worker.exited, 0)
      assert.doesNotMatch(worker.output(), /Cannot find|ERR_|type stripping/i)
    } finally {
      cleanup()
    }
  })
})
