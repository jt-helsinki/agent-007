import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { toJSON } from 'seroval'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { TEST_APP_PASSWORD, TEST_APP_ROLE, testAppRoleUrl } from '@marketplace/db/testing'
import { testEnv } from '../test/test-env'

// Runs the PRODUCTION build (.output, created by `vite build`) as a real Node process against the test database.
const entry = '.output/server/index.mjs'
const publicDir = '.output/public'
const children: ChildProcess[] = []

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

/** The server must see production semantics: NODE_ENV=production and none of the variables that make Better Auth think it is under test. */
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
    env: productionEnv({ PORT: String(port), DATABASE_URL: databaseUrl, HOST: '127.0.0.1', BETTER_AUTH_URL: `http://127.0.0.1:${port}` }),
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
  const response = await fetch(`${base}/_serverFn/${id}`, {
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

const owner = { email: 'owner@example.com', name: 'Smoke Owner', password: 'smoke-test-password-123' }

// A Caddy-style client address: exactly one X-Forwarded-For value. Every request gets its own so rate limits never couple tests.
let nextIp = 0
const clientIp = () => `203.0.113.${++nextIp}`

function signInHttp(base: string, body: unknown = { email: owner.email, password: owner.password }, headers: Record<string, string> = {}) {
  return fetch(`${base}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, 'x-forwarded-for': clientIp(), ...headers },
    body: JSON.stringify(body),
  })
}

function bundleIds(): Set<string> {
  const ids = new Set<string>()
  for (const file of walk(publicDir).filter((f) => f.endsWith('.js'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/[a-f0-9]{64}/g)) ids.add(match[0])
  }
  return ids
}

/**
 * Function ids are build hashes found in the client bundle. They are classified without side effects.
 * Public functions are told apart without a session: GET-only ids answer 405 to a POST, and then getSetupState
 * returns { needsSetup } while getSession returns null (listDrafts answers 401); an empty POST is rejected by
 * validation, naming `password` only for setupOwner. The drafts functions need the session cookie: an empty
 * POST names `expectedVersion` only for updateDraft.
 */
async function discoverPublic(base: string) {
  const found: { setupState?: string; session?: string; setup?: string; getOnly: string[]; post: string[] } = { getOnly: [], post: [] }
  for (const id of bundleIds()) {
    const probe = await callFn(base, id, {})
    if (probe.status === 405) found.getOnly.push(id)
    else if (String(probe.value.error?.message).includes('password')) found.setup = id
    else found.post.push(id)
  }
  for (const id of found.getOnly) {
    const reply = await callFn(base, id, undefined, 'GET')
    if (reply.value.result && 'needsSetup' in reply.value.result) found.setupState = id
    else if (reply.value.result === null) found.session = id
  }
  return found
}

async function discoverDrafts(base: string, candidates: { getOnly: string[]; post: string[] }, cookie: string) {
  const found: { list?: string; create?: string; update?: string } = {}
  for (const id of candidates.getOnly) {
    const reply = await callFn(base, id, undefined, 'GET', { cookie })
    if (Array.isArray(reply.value.result)) found.list = id
  }
  for (const id of candidates.post) {
    const probe = await callFn(base, id, {}, 'POST', { cookie })
    if (String(probe.value.error?.message).includes('expectedVersion')) found.update = id
    else if (probe.value.error) found.create = id
  }
  expect(found, 'could not identify the three drafts server functions in the build').toEqual({
    list: expect.any(String),
    create: expect.any(String),
    update: expect.any(String),
  })
  return found as Required<typeof found>
}

function cookieOf(response: Response) {
  const raw = response.headers.getSetCookie().find((c) => /session_token=/.test(c)) ?? ''
  return { raw, pair: raw.split(';')[0] ?? '' }
}

describe('production build (Node server from .output)', () => {
  let base = ''
  let fn: Awaited<ReturnType<typeof discoverDrafts>>
  let pub: Awaited<ReturnType<typeof discoverPublic>>
  let cookie = ''
  let signInCookieLine = ''
  let setupCookieLine = ''
  let indexBeforeSetup: Response

  beforeAll(async () => {
    if (!existsSync(entry)) throw new Error(`${entry} not found: run \`vite build\` first (pnpm test:smoke does).`)
    // F04 under least privilege: the production server connects as the DML-only app role (created by the test setup), so setup,
    // sign-in, sessions and every server function run without owner rights. The owner URL stays for the database setup only.
    base = await startServer(testAppRoleUrl(process.env.DATABASE_URL!))
    pub = await discoverPublic(base)
    expect(pub.setup && pub.setupState && pub.session, 'could not identify the public server functions').toBeTruthy()
    indexBeforeSetup = await fetch(`${base}/`, { redirect: 'manual' })

    // First run: create the owner through the real setup server function, then sign in over HTTP for a cookie.
    expect((await callFn(base, pub.setupState!, undefined, 'GET')).value.result).toEqual({ needsSetup: true })
    const setup = await callFn(base, pub.setup!, owner)
    expect(setup.status).toBe(200)
    setupCookieLine = cookieOf({ headers: setup.headers } as Response).raw
    const signIn = await signInHttp(base)
    expect(signIn.status).toBe(200)
    ;({ pair: cookie, raw: signInCookieLine } = cookieOf(signIn))
    expect(cookie).not.toBe('')
    fn = await discoverDrafts(base, pub, cookie)
  })

  const asOwner = () => ({ cookie })

  it('serves the app and reaches PostgreSQL', async () => {
    const health = await fetch(`${base}/api/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok' })

    const page = await fetch(`${base}/login`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('Marketplace Manager')
  })

  it('creates and updates a draft through the real server functions', async () => {
    const created = await callFn(base, fn.create, { title: 'smoke create' }, 'POST', asOwner())
    expect(created.status).toBe(200)
    expect(created.value.result).toMatchObject({ title: 'smoke create', version: 1 })

    const updated = await callFn(base, fn.update, { id: created.value.result.id, title: 'smoke edited', expectedVersion: 1 }, 'POST', asOwner())
    expect(updated.status).toBe(200)
    expect(updated.value.result).toMatchObject({ title: 'smoke edited', version: 2 })
  })

  it('answers 409 stale_version for a stale update and leaves the row unchanged', async () => {
    const created = await callFn(base, fn.create, { title: 'smoke stale' }, 'POST', asOwner())
    const id = created.value.result.id
    await callFn(base, fn.update, { id, title: 'winner', expectedVersion: 1 }, 'POST', asOwner())

    const stale = await callFn(base, fn.update, { id, title: 'lost update', expectedVersion: 1 }, 'POST', asOwner())
    expect(stale.status).toBe(409)
    expect(stale.value.error?.message).toBe('stale_version')

    const list = await callFn(base, fn.list, undefined, 'GET', asOwner())
    expect(list.value.result.find((row: { id: string }) => row.id === id)).toMatchObject({ title: 'winner', version: 2 })
  })

  it('answers 404 not_found for an unknown draft', async () => {
    const missing = await callFn(base, fn.update, { id: '00000000-0000-4000-8000-000000000000', title: 'x', expectedVersion: 1 }, 'POST', asOwner())
    expect(missing.status).toBe(404)
    expect(missing.value.error?.message).toBe('not_found')
  })

  it('rejects invalid input without writing anything', async () => {
    const before = (await callFn(base, fn.list, undefined, 'GET', asOwner())).value.result.length
    for (const bad of [{ title: '' }, { title: '   ' }, { title: 'x'.repeat(201) }]) {
      const reply = await callFn(base, fn.create, bad, 'POST', asOwner())
      expect(reply.value.error, JSON.stringify(bad).slice(0, 40)).toBeDefined()
      expect(reply.value.result).toBeUndefined()
    }
    const notUuid = await callFn(base, fn.update, { id: 'not-a-uuid', title: 'x', expectedVersion: 1 }, 'POST', asOwner())
    expect(notUuid.value.error).toBeDefined()
    const after = (await callFn(base, fn.list, undefined, 'GET', asOwner())).value.result.length
    expect(after).toBe(before)
  })

  it('answers 401 unauthenticated to every drafts server function without a session', async () => {
    const calls = [
      callFn(base, fn.list, undefined, 'GET'),
      callFn(base, fn.create, { title: 'no session' }),
      callFn(base, fn.update, { id: '00000000-0000-4000-8000-000000000000', title: 'x', expectedVersion: 1 }),
    ]
    for (const reply of await Promise.all(calls)) {
      expect(reply.status).toBe(401)
      expect(reply.value.error?.message).toBe('unauthenticated')
      expect(reply.value.result).toBeUndefined()
    }
    const forged = await callFn(base, fn.list, undefined, 'GET', { cookie: 'better-auth.session_token=forged.value' })
    expect(forged.status).toBe(401)
    const rows = await callFn(base, fn.list, undefined, 'GET', asOwner())
    expect(rows.value.result.some((row: { title: string }) => row.title === 'no session')).toBe(false)
  })

  it('refuses a foreign Origin on server functions and on sign-in (CSRF)', async () => {
    const evil = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', ...asOwner() }
    const fnReply = await callFn(base, fn.create, { title: 'csrf' }, 'POST', evil)
    expect(fnReply.status).toBe(403)
    const signIn = await signInHttp(base, undefined, { origin: 'https://evil.example' })
    expect(signIn.status).toBe(403)
    expect(signIn.headers.getSetCookie()).toEqual([])
  })

  it('closes setup once the owner exists and offers no public sign-up', async () => {
    expect((await callFn(base, pub.setupState!, undefined, 'GET')).value.result).toEqual({ needsSetup: false })
    const second = await callFn(base, pub.setup!, { email: 'second@example.com', name: 'Second', password: 'another-long-password' })
    expect(second.status).toBe(404)
    expect(second.value.error?.message).toBe('not_found')

    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, 'x-forwarded-for': clientIp() },
      body: JSON.stringify({ email: 'public@example.com', name: 'Public', password: 'another-long-password' }),
    })
    expect(signUp.status).toBe(404) // a disabled path
    expect(signUp.headers.getSetCookie()).toEqual([])
  })

  it('sets a hardened session cookie on sign-in and on setup (the owner is signed in by setup)', () => {
    for (const line of [signInCookieLine, setupCookieLine]) {
      expect(line).toMatch(/HttpOnly/i)
      expect(line).toMatch(/SameSite=Lax/i)
      expect(line).toMatch(/Max-Age=604800/)
      expect(line).toMatch(/Path=\/(;|$)/)
      // Secure follows BETTER_AUTH_URL (http here, so absent); the https variant is covered in test/auth.test.ts.
      expect(line).not.toMatch(/Secure/i)
    }
  })

  it('serves only sign-in, sign-out and get-session over HTTP, including parameterized paths', async () => {
    for (const [method, path] of [
      ['GET', '/callback/google'],
      ['GET', '/reset-password/sometoken'],
      ['POST', '/change-password'],
      ['POST', '/update-user'],
      ['GET', '/list-sessions'],
      ['POST', '/revoke-sessions'],
      ['GET', '/sign-out'],
      ['POST', '/get-session'],
      ['GET', '/get-session/'],
    ] as const) {
      const response = await fetch(`${base}/api/auth${path}`, { method, headers: { ...asOwner(), origin: base, 'x-forwarded-for': clientIp(), 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined })
      expect(response.status, `${method} ${path}`).toBe(404)
    }
  })

  it('sign-out revokes the session: the old cookie is refused by a server function afterwards', async () => {
    const second = cookieOf(await signInHttp(base)).pair
    expect((await callFn(base, fn.list, undefined, 'GET', { cookie: second })).status).toBe(200)
    const out = await fetch(`${base}/api/auth/sign-out`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: second, 'x-forwarded-for': clientIp() },
      body: '{}',
    })
    expect(out.status).toBe(200)
    expect((await callFn(base, fn.list, undefined, 'GET', { cookie: second })).status).toBe(401)
    expect((await callFn(base, fn.list, undefined, 'GET', asOwner())).status).toBe(200) // the other session is untouched
  })

  it('knows the owner by session cookie and not without it', async () => {
    expect((await callFn(base, pub.session!, undefined, 'GET', asOwner())).value.result).toMatchObject({ user: { email: owner.email } })
    expect((await callFn(base, pub.session!, undefined, 'GET')).value.result).toBeNull()
    const me = await fetch(`${base}/api/auth/get-session`, { headers: asOwner() })
    expect((await me.json()).user.email).toBe(owner.email)
  })

  it('serves GET / as a client-rendered shell without data: the redirect to /login or /setup happens in the browser', async () => {
    // The index route is ssr:false, so the server cannot redirect; the beforeLoad guard runs in the browser (UX only).
    // What the server guarantees is that the shell carries no data and the data functions answer 401 (tested above).
    for (const response of [indexBeforeSetup, await fetch(`${base}/`, { redirect: 'manual' })]) {
      expect(response.status).toBe(200)
      expect(await response.text()).not.toContain(owner.email)
    }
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
      'BETTER_AUTH_SECRET',
      'bootstrapAuth',
      'better-auth/dist',
      'drizzle-adapter',
      'scrypt',
      'process.env.BETTER_AUTH',
      testEnv().BETTER_AUTH_SECRET!,
    ]
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      for (const needle of forbidden) expect(text.includes(needle), `${needle} found in ${file}`).toBe(false)
    }
  })

  it('rate limits sign-in per client IP; a multi-hop or missing X-Forwarded-For collapses into one shared bucket', async () => {
    const wrong = { email: owner.email, password: 'wrong wrong wrong wrong' }
    const attempts = async (headers: () => Record<string, string>) => {
      const statuses: number[] = []
      let retry: string | null = null
      for (let i = 0; i < 15 && !statuses.includes(429); i++) {
        const response = await fetch(`${base}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: base, ...headers() },
          body: JSON.stringify(wrong),
        })
        statuses.push(response.status)
        retry = response.headers.get('x-retry-after')
      }
      return { statuses, retry }
    }
    // One XFF value per client (what Caddy sends): limited per IP, other IPs unaffected.
    const single = clientIp()
    const limited = await attempts(() => ({ 'x-forwarded-for': single }))
    expect(limited.statuses).toContain(429)
    expect(Number(limited.retry)).toBeGreaterThan(0)
    expect((await signInHttp(base, wrong)).status).toBe(401)

    // Multi-hop chain or no header: no trusted client IP (TRUSTED_PROXY_CIDRS unset), so everyone shares one bucket.
    // Two different "clients" (one without the header, one with a chain) therefore limit each other.
    const missing = await attempts(() => ({}))
    expect(missing.statuses).toContain(429)
    const chained = await fetch(`${base}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, 'x-forwarded-for': '198.51.100.7, 10.0.0.1' },
      body: JSON.stringify(wrong),
    })
    expect(chained.status).toBe(429)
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
