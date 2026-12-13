// The BUNDLED migration runner (task H10, decision #152): the file the Railway worker runs as its pre-deploy command (dist/migrate.js). The test builds it
// from the real sources, copies the drizzle SQL beside it the way the image does (../drizzle), and runs it with `node` against the scratch database
// `<test db>_empty`. Not covered here: `--ensure-app-role` (it changes a cluster-wide role; the role step has its own tests in packages/db).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { promisify } from 'node:util'
import pg from 'pg'
import { createDatabaseIfMissing, databaseUrlFor, dropDatabase, testEmptyDatabaseName } from '@marketplace/db/testing'
import { ownerUrl, skipDb, workerDir } from '../test-support/helpers.ts'

const run = promisify(execFile)
const repoRoot = join(workerDir, '../..')
let root = ''
let scratchUrl = ''
let ownerPassword = ''

const migrate = async (env: Record<string, string>, ...args: string[]) => {
  const base: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }
  try {
    const { stdout, stderr } = await run(process.execPath, [join(root, 'dist/migrate.js'), ...args], { env: { ...base, ...env }, timeout: 60_000 })
    return { code: 0, out: stdout + stderr }
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string }
    return { code: typeof err.code === 'number' ? err.code : 1, out: (err.stdout ?? '') + (err.stderr ?? '') }
  }
}

describe('dist/migrate.js (the worker pre-deploy command)', { skip: skipDb }, () => {
  before(async () => {
    if (skipDb) return
    // Inside apps/worker so the bundle's bare imports (pg, drizzle-orm, graphile-worker) resolve like they do in the image (node_modules above it).
    root = mkdtempSync(join(workerDir, '.tmp-migrate-bundle-'))
    await run('pnpm', ['exec', 'vite', 'build', '--outDir', join(root, 'dist'), '--emptyOutDir'], { cwd: workerDir, timeout: 120_000 })
    cpSync(join(repoRoot, 'packages/db/drizzle'), join(root, 'drizzle'), { recursive: true })
    const scratch = testEmptyDatabaseName()
    await dropDatabase(ownerUrl!, scratch)
    await createDatabaseIfMissing(ownerUrl!, scratch)
    scratchUrl = databaseUrlFor(ownerUrl!, scratch)
    ownerPassword = decodeURIComponent(new URL(scratchUrl).password)
  })
  after(async () => {
    if (root) rmSync(root, { recursive: true, force: true })
    if (!skipDb && ownerUrl) await dropDatabase(ownerUrl, testEmptyDatabaseName()).catch(() => undefined)
  })

  const tables = async () => {
    const pool = new pg.Pool({ connectionString: scratchUrl })
    try {
      const t = await pool.query(`select count(*)::int n from information_schema.tables where table_schema = 'public' and table_name in ('products', 'audit_logs', 'job_records')`)
      const g = await pool.query(`select count(*)::int n from information_schema.schemata where schema_name = 'graphile_worker'`)
      const m = await pool.query(`select count(*)::int n from drizzle.__drizzle_migrations`)
      return { tables: t.rows[0].n as number, graphile: g.rows[0].n as number, migrations: m.rows[0].n as number }
    } finally {
      await pool.end()
    }
  }

  test('applies every migration to an empty database and installs the Graphile Worker schema, from MIGRATION_DATABASE_URL', async () => {
    // DATABASE_URL is the app role's in the Railway worker: here it is unreachable on purpose, so only MIGRATION_DATABASE_URL can make this succeed.
    const r = await migrate({ MIGRATION_DATABASE_URL: scratchUrl, DATABASE_URL: 'postgres://nobody:wrong@127.0.0.1:1/none' })
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /migrations applied/)
    assert.match(r.out, /graphile worker schema ready/)
    const t = await tables()
    assert.equal(t.tables, 3)
    assert.equal(t.graphile, 1)
    assert.ok(t.migrations >= 20, `migrations recorded: ${t.migrations}`)
  })

  test('is idempotent: a second run changes nothing and succeeds', async () => {
    const before = await tables()
    const r = await migrate({ MIGRATION_DATABASE_URL: scratchUrl })
    assert.equal(r.code, 0, r.out)
    assert.deepEqual(await tables(), before)
  })

  test('falls back to DATABASE_URL (Compose and host runs are unchanged)', async () => {
    const r = await migrate({ DATABASE_URL: scratchUrl })
    assert.equal(r.code, 0, r.out)
  })

  test('with no URL it fails, names the variables, and prints nothing secret', async () => {
    const r = await migrate({})
    assert.equal(r.code, 1)
    assert.match(r.out, /MIGRATION_DATABASE_URL or DATABASE_URL is not set/)
  })

  test('a wrong password fails with a non-zero exit and never prints the password or the url', async () => {
    const url = new URL(scratchUrl)
    url.password = 'WRONG-PASSWORD-123'
    const r = await migrate({ MIGRATION_DATABASE_URL: url.toString() })
    assert.notEqual(r.code, 0)
    assert.ok(!r.out.includes('WRONG-PASSWORD-123') && !r.out.includes(url.host + url.pathname), 'no secret in the output')
  })

  test('--ensure-app-role refuses an app password equal to the owner password, before touching the database', async () => {
    const r = await migrate({ MIGRATION_DATABASE_URL: scratchUrl, APP_DB_PASSWORD: ownerPassword }, '--ensure-app-role')
    assert.equal(r.code, 1)
    assert.match(r.out, /APP_DB_PASSWORD must differ from the owner password/)
    assert.ok(!r.out.includes(ownerPassword), 'the password is not echoed')
  })
})
