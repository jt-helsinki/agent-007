import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { toJSON } from 'seroval'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { TEST_APP_PASSWORD, TEST_APP_ROLE, testAppRoleUrl } from '@marketplace/db/testing'

// Fake Clerk keys of the right SHAPE (no Clerk account, no network): enough to start the server and to see what it answers WITHOUT a Clerk session. The publishable
// key is the base64 of a frontend API host plus `$`. Signing in needs the real Clerk, so this smoke test covers the signed-out surface only (task H13); the
// signed-in paths run against real PostgreSQL in the unit tests (session identity faked at src/server/session-user.ts).
const CLERK_FAKE = {
  VITE_CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from('smoke-test.clerk.accounts.dev$').toString('base64')}`,
  CLERK_SECRET_KEY: 'sk_test_smokeSmokeSmoke0123456789abcdefghij',
}

// Runs the PRODUCTION build (.output, created by `vite build`) as a real Node process against the test database.
const entry = '.output/server/index.mjs'
const publicDir = '.output/public'
const children: ChildProcess[] = []
// Private image storage of the production server (task I05): a fresh temp directory per run.
const storageRoot = mkdtempSync(join(tmpdir(), 'mm-smoke-storage-'))

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
    probe.on('error', reject)
  })
}

/** The server must see production semantics: NODE_ENV=production and none of the variables that make a library think it is under test. */
function productionEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'TEST' || key === 'VITEST' || key.startsWith('VITEST_')) continue
    env[key] = value
  }
  return { ...env, NODE_ENV: 'production', ...extra }
}

async function startServer(databaseUrl: string): Promise<string> {
  const port = await freePort()
  let stderr = ''
  const child = spawn('node', [entry], {
    env: productionEnv({ PORT: String(port), DATABASE_URL: databaseUrl, STORAGE_ROOT: storageRoot, HOST: '127.0.0.1', APP_URL: `http://127.0.0.1:${port}`, ...CLERK_FAKE }),
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  child.stderr?.on('data', (chunk) => (stderr += String(chunk)))
  children.push(child)
  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) break
    try {
      await fetch(`${base}/api/health`)
      return base
    } catch {
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  throw new Error(`production server did not start:\n${stderr.slice(-1500)}`)
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
  await exited
  clearTimeout(timer)
}

afterAll(async () => {
  await Promise.all(children.map(stop))
  rmSync(storageRoot, { recursive: true, force: true })
})

type Reply = { status: number; headers: Headers; value: { result?: any; error?: Error } }

/**
 * Decodes the subset of the seroval wire format these tests need. TanStack adds a custom `$TSR/Error` type that
 * seroval's plain fromJSON cannot read, so objects, arrays, strings, numbers, constants, dates and errors are handled here.
 */
function decode(node: any): any {
  switch (node?.t) {
    case 0:
    case 1:
      return node.s
    case 2:
      // seroval constants: 0 null, 1 undefined, 2 true, 3 false
      return [null, undefined, true, false][node.s]
    case 5:
      return new Date(node.s)
    case 9:
      return node.a.map(decode)
    case 10:
      return Object.fromEntries(node.p.k.map((key: string, i: number) => [key, decode(node.p.v[i])]))
    case 25:
      return new Error(decode(node.s.message))
    default:
      return undefined
  }
}

/** Calls a TanStack Start server function the way the browser does: seroval body, same-origin header. */
async function callFn(
  base: string,
  id: string,
  data?: unknown,
  method: 'GET' | 'POST' = 'POST',
  extraHeaders: Record<string, string> = {},
): Promise<Reply> {
  const query = method === 'GET' && data !== undefined ? `?payload=${encodeURIComponent(JSON.stringify(toJSON({ data })))}` : ''
  const response = await fetch(`${base}/_serverFn/${id}${query}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-tsr-serverFn': 'true', origin: base, ...extraHeaders },
    body: method === 'POST' ? JSON.stringify(toJSON({ data })) : undefined,
  })
  const text = await response.text()
  let value: Reply['value'] = {}
  try {
    value = decode(JSON.parse(text)) as Reply['value']
  } catch {
    value = { error: new Error(text) }
  }
  return { status: response.status, headers: response.headers, value }
}

const uuid0 = '00000000-0000-4000-8000-000000000000'

function bundleIds(): Set<string> {
  const ids = new Set<string>()
  for (const file of walk(publicDir).filter((f) => f.endsWith('.js'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/[a-f0-9]{64}/g)) ids.add(match[0])
  }
  return ids
}

describe('production build (Node server from .output), signed out', () => {
  let base = ''

  beforeAll(async () => {
    if (!existsSync(entry)) throw new Error(`${entry} not found: run \`vite build\` first (pnpm test:smoke does).`)
    // F04 under least privilege: the production server connects as the DML-only app role (created by the test setup).
    base = await startServer(testAppRoleUrl(process.env.DATABASE_URL!))
  })

  it('serves the app and reaches PostgreSQL', async () => {
    const health = await fetch(`${base}/api/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok' })
    const page = await fetch(`${base}/sign-in`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('Marketplace Manager')
  })

  it('sets the baseline security headers on every kind of response (Railway has no Caddy in front)', async () => {
    const wanted = {
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
      'content-security-policy': "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
    }
    const csrf = await callFn(base, [...bundleIds()][0]!, {}, 'POST', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })
    expect(csrf.status).toBe(403)
    const replies: Record<string, { headers: Headers }> = {
      page: await fetch(`${base}/sign-in`),
      json: await fetch(`${base}/api/health`),
      rawRoute401: await fetch(`${base}/api/exports/${uuid0}`),
      notFound404: await fetch(`${base}/no-such-page`),
      csrf403: csrf,
      robots: await fetch(`${base}/robots.txt`),
      asset: await fetch(`${base}/assets/${walk(publicDir).map((f) => f.split('/').pop()!).find((f) => f.endsWith('.css'))!}`),
    }
    for (const [kind, reply] of Object.entries(replies)) {
      for (const [name, value] of Object.entries(wanted)) expect(reply.headers.get(name), `${kind} ${name}`).toBe(value)
    }
  })

  it('has no Better Auth leftovers: no /api/auth, /login or /setup page', async () => {
    for (const path of ['/api/auth/get-session', '/api/auth/sign-in/email']) expect((await fetch(`${base}${path}`)).status, path).toBe(404)
    for (const path of ['/login', '/setup']) expect((await fetch(`${base}${path}`, { redirect: 'manual' })).status, path).toBe(404)
  })

  it('answers every server function in the build with 401 unauthenticated, except getSession which says null', async () => {
    const ids = [...bundleIds()]
    expect(ids.length).toBeGreaterThan(5)
    let unauthenticated = 0
    let nulls = 0
    for (const id of ids) {
      const probe = await callFn(base, id, {})
      const reply = probe.status === 405 ? await callFn(base, id, undefined, 'GET') : probe
      if (reply.status === 401) {
        expect(reply.value.error?.message).toBe('unauthenticated')
        expect(reply.value.result).toBeUndefined()
        unauthenticated++
      } else if (reply.status === 200 && reply.value.result === null) nulls++
      else expect(reply.status, `${id.slice(0, 8)} answered a signed-out request`).toBe(404) // not a server function
    }
    expect(nulls, 'getSession is the one public function').toBe(1)
    expect(unauthenticated).toBeGreaterThanOrEqual(7)
  })

  it('refuses a request with a forged session, a foreign Origin, and every raw data route without a session', async () => {
    const forged = { cookie: '__session=forged.value.here', __client_uat: '1' } as Record<string, string>
    const reply = await callFn(base, [...bundleIds()][0]!, {}, 'POST', { cookie: forged.cookie! })
    expect([401, 404, 405]).toContain(reply.status)
    const evil = await callFn(base, [...bundleIds()][0]!, {}, 'POST', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })
    expect(evil.status).toBe(403)
    const form = new FormData()
    form.set('file', new File([new Uint8Array([1, 2, 3])], 'a.jpg', { type: 'image/jpeg' }))
    expect((await fetch(`${base}/api/products/${uuid0}/images`, { method: 'POST', headers: { origin: base }, body: form })).status).toBe(401)
    expect((await fetch(`${base}/api/products/${uuid0}/images`, { method: 'POST', headers: { origin: 'https://evil.example', cookie: forged.cookie! }, body: form })).status).toBe(403)
    expect((await fetch(`${base}/api/images/${uuid0}/original`)).status).toBe(401)
    expect((await fetch(`${base}/api/exports/${uuid0}`)).status).toBe(401)
  })

  it('serves GET / as a client-rendered shell without data: the redirect to /sign-in happens in the browser', async () => {
    // The index route is ssr:false, so the server cannot redirect; the beforeLoad guard runs in the browser (UX only).
    // What the server guarantees is that the shell carries no data and the data functions answer 401 (tested above).
    const response = await fetch(`${base}/`, { redirect: 'manual' })
    expect(response.status).toBe(200)
    expect(await response.text()).not.toContain('@example')
  })

  it('keeps server-only code and settings out of the browser bundle', () => {
    const files = walk(publicDir)
    expect(files.length).toBeGreaterThan(0)
    const forbidden = [
      'DATABASE_URL',
      'drizzle-orm',
      'node-postgres',
      'pg-pool',
      'dev_only_password',
      TEST_APP_PASSWORD,
      TEST_APP_ROLE,
      'setResponseStatus',
      'CLERK_SECRET_KEY',
      CLERK_FAKE.CLERK_SECRET_KEY,
      'scrypt',
      'STORAGE_ROOT',
      'FilesystemStorage',
      'mozjpeg',
      // The drizzle table definitions (and with them the pg driver, which needs Node's Buffer) must not reach the browser: the `accounts` chunk once did and
      // crashed /settings, /reports and /sales with `Buffer is not defined` (task H14).
      'storage_key',
    ]
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      for (const needle of forbidden) expect(text.includes(needle), `${needle} found in ${file}`).toBe(false)
    }
  })

  it('answers 503 without leaking connection details when the database is unreachable', async () => {
    const down = await startServer('postgres://nobody:secret@127.0.0.1:1/none')
    const health = await fetch(`${down}/api/health`)
    expect(health.status).toBe(503)
    const text = await health.text()
    expect(JSON.parse(text)).toEqual({ status: 'unavailable' })
    expect(text).not.toMatch(/secret|127\.0\.0\.1|nobody/)
  })
})
