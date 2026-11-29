// The F03 behaviour contract of the worker process, kept through I04: fail fast without DATABASE_URL, redacted errors, a heartbeat
// file, a clean exit 0 on SIGTERM. Spawns the real entry (src/index.ts under Node's type stripping) as the TEST APP ROLE.
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { TEST_APP_ROLE } from '@marketplace/db/testing'
import { appUrl, newWorkspace, openPools, prepare, skipDb, spawnWorker, srcEntry, until, type Handles } from '../test-support/helpers.ts'

let h: Handles
before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
})
after(async () => {
  await h?.close()
})

const cleanEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? '', ...extra })

test('exits 1 quickly without DATABASE_URL and echoes no URL', () => {
  const started = Date.now()
  const r = spawnSync(process.execPath, [srcEntry], { env: cleanEnv({}), encoding: 'utf8', timeout: 10_000 })
  assert.equal(r.status, 1)
  assert.ok(Date.now() - started < 5000)
  assert.match(r.stderr, /DATABASE_URL is not set/)
  assert.doesNotMatch(r.stderr + r.stdout, /postgres:\/\//)
})

test('exits 1 for an unreachable database without leaking the URL or password', () => {
  const secret = 'sup3rsecretpw'
  const r = spawnSync(process.execPath, [srcEntry], {
    env: cleanEnv({ DATABASE_URL: `postgres://worker:${secret}@127.0.0.1:1/nodb`, HEARTBEAT_FILE: join(tmpdir(), 'unused-heartbeat') }),
    encoding: 'utf8',
    timeout: 20_000,
  })
  assert.equal(r.status, 1)
  const out = r.stderr + r.stdout
  assert.doesNotMatch(out, new RegExp(secret))
  assert.doesNotMatch(out, /postgres:\/\//)
})

test('exits 1 on an invalid tuning variable, naming the variable but not echoing the value or the URL', () => {
  const r = spawnSync(process.execPath, [srcEntry], {
    env: cleanEnv({ DATABASE_URL: 'postgres://u:pw-0123456789@127.0.0.1:1/x', WORKER_CONCURRENCY: '99' }),
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /WORKER_CONCURRENCY must be an integer/)
  assert.doesNotMatch(r.stderr + r.stdout, /pw-0123456789|postgres:\/\//)
})

test('starts as the app role, beats (file and database), and stops on SIGTERM with exit 0', { skip: skipDb }, async () => {
  const workspaceId = await newWorkspace(h.owner)
  const hbFile = join(tmpdir(), `worker-hb-${process.pid}`)
  const child = spawnWorker(srcEntry, { DATABASE_URL: appUrl as string, HEARTBEAT_FILE: hbFile, HEARTBEAT_INTERVAL_MS: '200' })
  try {
    await child.waitFor('started, database reachable', 15_000)
    assert.ok(existsSync(hbFile))
    const first = statSync(hbFile).mtimeMs
    await until('the heartbeat file mtime to advance', async () => statSync(hbFile).mtimeMs > first)
    const beat = await until('the database heartbeat row', async () => (await h.owner.query(`select value from settings where workspace_id = $1 and key = 'worker.heartbeat'`, [workspaceId])).rows[0])
    assert.equal(typeof beat.value.at, 'string')
    assert.equal(typeof beat.value.version, 'string')
    const app = (await h.owner.query(`select usename, application_name from pg_stat_activity where application_name = 'worker' and datname = current_database()`)).rows
    assert.ok(app.length >= 1, 'application_name is worker')
    assert.ok(app.every((r) => r.usename === TEST_APP_ROLE), 'connects as the app role')
    const t0 = Date.now()
    child.kill('SIGTERM')
    assert.equal(await child.exited, 0)
    assert.ok(Date.now() - t0 < 3500, 'an idle worker stops promptly')
    assert.doesNotMatch(child.output(), /postgres:\/\//)
    const left = (await h.owner.query(`select count(*)::int as n from pg_stat_activity where application_name = 'worker' and datname = current_database()`)).rows[0].n
    assert.equal(left, 0, 'all worker connections are closed')
  } finally {
    child.cleanup()
  }
})
