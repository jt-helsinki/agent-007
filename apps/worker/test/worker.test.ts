// Spawns the real worker entry. DB cases use the marketplace_test database derived from apps/web/.env (local hosts
// only) and are skipped, with a message, when it is not reachable.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import pg from 'pg'

const entry = new URL('../src/index.ts', import.meta.url).pathname
const webEnv = new URL('../../web/.env', import.meta.url).pathname
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function testDatabaseUrl(): string | undefined {
  if (!existsSync(webEnv)) return undefined
  const line = readFileSync(webEnv, 'utf8').split(/\r?\n/).find((l) => l.startsWith('DATABASE_URL='))
  if (!line) return undefined
  const raw = line.slice('DATABASE_URL='.length).trim().replace(/^["']|["']$/g, '')
  const url = new URL(raw)
  if (!LOCAL_HOSTS.has(url.hostname)) return undefined
  url.pathname = '/marketplace_test'
  return url.toString()
}

const url = testDatabaseUrl()
let reachable = false
if (url) {
  const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 2000 })
  try {
    await pool.query('select 1')
    reachable = true
  } catch {
    // skipped below
  } finally {
    await pool.end().catch(() => {})
  }
}
const skipDb = reachable ? false : 'test database not reachable (run `pnpm db:up` and `pnpm test` once to create it)'

function env(extra: Record<string, string>): NodeJS.ProcessEnv {
  const base = { ...process.env }
  delete base.DATABASE_URL
  return { ...base, ...extra }
}

test('exits 1 quickly without DATABASE_URL and echoes no URL', () => {
  const started = Date.now()
  const r = spawnSync(process.execPath, [entry], { env: env({}), encoding: 'utf8', timeout: 10_000 })
  assert.equal(r.status, 1)
  assert.ok(Date.now() - started < 5000)
  assert.match(r.stderr, /DATABASE_URL is not set/)
  assert.doesNotMatch(r.stderr + r.stdout, /postgres:\/\//)
})

test('exits 1 for an unreachable database without leaking the URL or password', () => {
  const secret = 'sup3rsecretpw'
  const r = spawnSync(process.execPath, [entry], {
    env: env({ DATABASE_URL: `postgres://worker:${secret}@127.0.0.1:1/nodb`, HEARTBEAT_FILE: join(tmpdir(), 'unused-heartbeat') }),
    encoding: 'utf8',
    timeout: 20_000,
  })
  assert.equal(r.status, 1)
  const out = r.stderr + r.stdout
  assert.doesNotMatch(out, new RegExp(secret))
  assert.doesNotMatch(out, /postgres:\/\//)
})

test('starts, beats, and stops on SIGTERM with exit 0', { skip: skipDb }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-test-'))
  const file = join(dir, 'hb')
  const child = spawn(process.execPath, [entry], {
    env: env({ DATABASE_URL: url as string, HEARTBEAT_FILE: file, HEARTBEAT_INTERVAL_MS: '200' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
  try {
    const deadline = Date.now() + 10_000
    while (!out.includes('started, database reachable') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    assert.match(out, /started, database reachable/)
    assert.ok(existsSync(file))
    const first = statSync(file).mtimeMs
    await new Promise((r) => setTimeout(r, 800))
    assert.ok(statSync(file).mtimeMs > first, 'heartbeat mtime advances')
    const t0 = Date.now()
    child.kill('SIGTERM')
    assert.equal(await exited, 0)
    assert.ok(Date.now() - t0 < 3500)
  } finally {
    child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  }
})
