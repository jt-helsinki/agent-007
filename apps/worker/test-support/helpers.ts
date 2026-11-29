// Shared helpers for the worker tests. Every database test runs against the guarded test database (marketplace_test, or marketplace_test_<suffix> from MARKETPLACE_TEST_DB) (derived from the
// OWNER url in apps/web/.env, local hosts only) and connects as the TEST app role, like the container does. Tests are skipped, with a
// message, when the database is not reachable. One test run at a time: the database is shared and prepared (truncated) per file.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { dbFromPool, type Db } from '@marketplace/db'
import { prepareTestDatabase, testAppRoleUrl, testDatabaseName, truncateAllPublicTables, truncateGraphileTables } from '@marketplace/db/testing'

// The test aids (system.sleep, system.fail_n_times) exist only when this is set; production never sets it.
process.env.WORKER_ENABLE_TEST_TASKS = '1'

export const workerDir = new URL('..', import.meta.url).pathname
export const srcEntry = join(workerDir, 'src/index.ts')
export const distEntry = join(workerDir, 'dist/index.js')
const webEnv = new URL('../../web/.env', import.meta.url).pathname
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** The OWNER url pointed at the test database, or undefined (no env file, or a non-local host). Never printed. */
export function ownerTestUrl(): string | undefined {
  let raw = process.env.DATABASE_URL
  if (!raw && existsSync(webEnv)) {
    const line = readFileSync(webEnv, 'utf8').split(/\r?\n/).find((l) => l.startsWith('DATABASE_URL='))
    raw = line?.slice('DATABASE_URL='.length).trim().replace(/^["']|["']$/g, '')
  }
  if (!raw) return undefined
  const url = new URL(raw)
  if (!LOCAL_HOSTS.has(url.hostname)) return undefined
  url.pathname = `/${testDatabaseName()}`
  return url.toString()
}

export const ownerUrl = ownerTestUrl()
export const appUrl = ownerUrl ? testAppRoleUrl(ownerUrl) : undefined

async function reachable(): Promise<boolean> {
  if (!ownerUrl) return false
  const pool = new pg.Pool({ connectionString: ownerUrl, max: 1, connectionTimeoutMillis: 2000 })
  try {
    await pool.query('select 1')
    return true
  } catch {
    return false
  } finally {
    await pool.end().catch(() => undefined)
  }
}
export const dbReachable = await reachable()
// Under CI=1 (scripts/check.sh sets it) an unreachable test database is a FAILURE, never a silent skip.
if (!dbReachable && process.env.CI) throw new Error('CI is set but the test database is not reachable: refusing to skip the database tests (run `pnpm db:up`)')
export const skipDb: string | false = dbReachable ? false : 'test database not reachable (run `pnpm db:up`, then `pnpm test` once)'

/** Migrates, installs the Graphile schema, (re)creates the test app role and empties tables and jobs. Call in `before`. */
export async function prepare(): Promise<void> {
  await prepareTestDatabase(ownerUrl)
}

export type Handles = { owner: pg.Pool; app: pg.Pool; appDb: Db; close(): Promise<void>; reset(): Promise<void> }
export function openPools(): Handles {
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 4 })
  const app = new pg.Pool({ connectionString: appUrl, max: 4 })
  return {
    owner,
    app,
    appDb: dbFromPool(app),
    close: async () => {
      await app.end()
      await owner.end()
    },
    reset: async () => {
      await truncateAllPublicTables(owner)
      await truncateGraphileTables(owner)
    },
  }
}

export async function newWorkspace(owner: pg.Pool): Promise<string> {
  return (await owner.query(`insert into workspaces (name) values ('worker test') returning id`)).rows[0].id as string
}

/** Polls (bounded, no fixed sleeps) until `fn` returns a truthy value. */
export async function until<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 20_000, intervalMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

export const ledgerRow = async (pool: pg.Pool, queueJobId: string) =>
  (await pool.query('select status, attempts, max_attempts, last_error, run_at, started_at, finished_at from job_records where queue_job_id = $1', [queueJobId])).rows[0] as
    | { status: string; attempts: number; max_attempts: number; last_error: string | null; run_at: Date; started_at: Date | null; finished_at: Date | null }
    | undefined

export const queueRow = async (pool: pg.Pool, queueJobId: string) =>
  (await pool.query(`select attempts, max_attempts, last_error, locked_by, locked_at, extract(epoch from (run_at - now()))::float8 as due_in_s from graphile_worker.jobs where id = $1`, [queueJobId])).rows[0] as
    | { attempts: number; max_attempts: number; last_error: string | null; locked_by: string | null; locked_at: Date | null; due_in_s: number }
    | undefined

/** Test admin action: make a waiting retry due now (what waiting out the backoff would do). Uses Graphile's public function. */
export const makeDueNow = (pool: pg.Pool, queueJobId: string) => pool.query('select graphile_worker.reschedule_jobs(ARRAY[$1::bigint], run_at => now())', [queueJobId])

// Never leave an orphan worker behind, whatever happens to the test run.
const spawned = new Set<ChildProcess>()
process.on('exit', () => {
  for (const proc of spawned) proc.kill('SIGKILL')
})

export type Child = { proc: ChildProcess; output: () => string; exited: Promise<number | null>; waitFor(text: string, timeoutMs?: number): Promise<void>; kill(signal: NodeJS.Signals): void; cleanup(): void }

/** Spawns the real worker process. The environment is built from scratch (only PATH plus what is given), so no auth variable leaks in. */
export function spawnWorker(entry: string, env: Record<string, string>): Child {
  const dir = mkdtempSync(join(tmpdir(), 'worker-test-'))
  const proc = spawn(process.execPath, [entry], {
    env: { PATH: process.env.PATH ?? '', HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_ENABLE_TEST_TASKS: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  proc.stdout?.on('data', (d) => (out += d))
  proc.stderr?.on('data', (d) => (out += d))
  spawned.add(proc)
  proc.once('exit', () => spawned.delete(proc))
  const exited = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)))
  return {
    proc,
    output: () => out,
    exited,
    waitFor: (text, timeoutMs = 20_000) => until(`worker output "${text}"`, async () => out.includes(text) || undefined, timeoutMs).then(() => undefined),
    kill: (signal) => void proc.kill(signal),
    cleanup: () => {
      proc.kill('SIGKILL')
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
