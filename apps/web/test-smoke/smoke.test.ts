import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
    env: productionEnv({ PORT: String(port), DATABASE_URL: databaseUrl, STORAGE_ROOT: storageRoot, HOST: '127.0.0.1', BETTER_AUTH_URL: `http://127.0.0.1:${port}` }),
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
 * validation, naming `password` only for setupOwner. The product functions need the session cookie: an empty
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

type Fns = { create: string; update: string; list: string; workspace: string; get: string; images: string; audit: string }

/**
 * The product server functions are found the same way (build hashes in the client bundle, classified by what they answer to a
 * signed-in owner): POST functions by the field their validator names for an empty body, GET functions by the shape of their answer
 * to probes with real data. The three image-management POST functions are not needed here (they are covered by the unit tests).
 */
async function discoverProductFns(base: string, candidates: { getOnly: string[]; post: string[] }, cookie: string) {
  const found: Partial<Fns> = {}
  for (const id of candidates.post) {
    const probe = await callFn(base, id, {}, 'POST', { cookie })
    const message = String(probe.value.error?.message)
    if (message.includes('originalTitle')) found.create = id
    else if (message.includes('expectedVersion')) found.update = id
  }
  // The GET probes need a real product: create one through the discovered function.
  const made = await callFn(base, found.create!, { originalTitle: 'smoke discovery', currency: 'EUR' }, 'POST', { cookie })
  const productId: string = made.value.result?.product?.id
  expect(productId, 'createProduct did not answer with a product').toBeTruthy()
  for (const id of candidates.getOnly) {
    const bare = await callFn(base, id, undefined, 'GET', { cookie })
    if (bare.value.result && 'defaultCurrency' in bare.value.result) found.workspace = id
    else if (bare.value.result && 'categories' in bare.value.result) continue // the facets function
    else if ((await callFn(base, id, { pageSize: 1 }, 'GET', { cookie })).value.result?.items) found.list = id
    else if ((await callFn(base, id, { id: productId }, 'GET', { cookie })).value.result?.product) found.get = id
    else {
      const withProduct = await callFn(base, id, { productId }, 'GET', { cookie })
      if (withProduct.value.result?.images) found.images = id
      else if (withProduct.value.result?.items) found.audit = id
    }
  }
  expect(found, 'could not identify the product server functions in the build').toEqual({
    create: expect.any(String), update: expect.any(String), list: expect.any(String), workspace: expect.any(String),
    get: expect.any(String), images: expect.any(String), audit: expect.any(String),
  })
  return found as Fns
}

function cookieOf(response: Response) {
  const raw = response.headers.getSetCookie().find((c) => /session_token=/.test(c)) ?? ''
  return { raw, pair: raw.split(';')[0] ?? '' }
}

describe('production build (Node server from .output)', () => {
  let base = ''
  let fn: Fns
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
    fn = await discoverProductFns(base, pub, cookie)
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

  const uuid0 = '00000000-0000-4000-8000-000000000000'

  it('the setup step created the workspace and the owner membership (requireWorkspace resolves it under the app role)', async () => {
    const reply = await callFn(base, fn.workspace, undefined, 'GET', asOwner())
    expect(reply.status).toBe(200)
    expect(reply.value.result).toMatchObject({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'Marketplace', defaultCurrency: null })
  })

  it('creates a product with initial stock and updates it through the real server functions', async () => {
    const created = await callFn(base, fn.create, { originalTitle: 'smoke create', currency: 'EUR', defaultPrice: { minor: '1999', currency: 'EUR' }, initialStock: 3 }, 'POST', asOwner())
    expect(created.status).toBe(200)
    expect(created.value.result.product).toMatchObject({ sku: expect.stringMatching(/^P-\d+$/), status: 'UNLISTED', version: 1, onHand: 3, available: 3, defaultPrice: { minor: '1999', currency: 'EUR' } })
    const id = created.value.result.product.id
    const updated = await callFn(base, fn.update, { id, expectedVersion: 1, patch: { title: 'smoke edited' } }, 'POST', asOwner())
    expect(updated.status).toBe(200)
    expect(updated.value.result).toMatchObject({ ok: true, product: { title: 'smoke edited', version: 2 }, editImpact: { kind: 'material' } })
  })

  it('answers a version conflict with the latest product and leaves the row unchanged', async () => {
    const id = (await callFn(base, fn.create, { originalTitle: 'smoke stale', currency: 'EUR' }, 'POST', asOwner())).value.result.product.id
    await callFn(base, fn.update, { id, expectedVersion: 1, patch: { title: 'winner' } }, 'POST', asOwner())
    const stale = await callFn(base, fn.update, { id, expectedVersion: 1, patch: { title: 'lost update' } }, 'POST', asOwner())
    expect(stale.value.result).toMatchObject({ ok: false, code: 'version_conflict', latest: { title: 'winner', version: 2 } })
    const read = await callFn(base, fn.get, { id }, 'GET', asOwner())
    expect(read.value.result.product).toMatchObject({ title: 'winner', version: 2 })
  })

  it('answers 404 not_found for an unknown product', async () => {
    const missing = await callFn(base, fn.update, { id: uuid0, expectedVersion: 1, patch: { title: 'x' } }, 'POST', asOwner())
    expect(missing.status).toBe(404)
    expect(missing.value.error?.message).toBe('not_found')
  })

  it('searches, filters and paginates on the server and reports the total', async () => {
    await callFn(base, fn.create, { originalTitle: 'zzz unique searchable', currency: 'EUR', category: 'SmokeCat' }, 'POST', asOwner())
    const hit = await callFn(base, fn.list, { search: 'UNIQUE searchable', pageSize: 5 }, 'GET', asOwner())
    expect(hit.value.result).toMatchObject({ total: 1, page: 1, pageSize: 5, pageCount: 1 })
    expect(hit.value.result.items[0].originalTitle).toBe('zzz unique searchable')
    const all = await callFn(base, fn.list, { pageSize: 2, categories: ['SmokeCat'] }, 'GET', asOwner())
    expect(all.value.result.total).toBe(1)
  })

  it('rejects invalid input without writing anything', async () => {
    const before = (await callFn(base, fn.list, { pageSize: 1 }, 'GET', asOwner())).value.result.total
    for (const bad of [
      { originalTitle: '' }, { originalTitle: '   ' }, { originalTitle: 'x'.repeat(201) },
      { originalTitle: 'x', defaultPrice: { minor: 1999, currency: 'EUR' } }, // a JSON number is never money
      { originalTitle: 'x', workspaceId: uuid0 }, { originalTitle: 'x', onHand: 5 }, { originalTitle: 'x', initialStock: -1 },
    ]) {
      const reply = await callFn(base, fn.create, { currency: 'EUR', ...bad }, 'POST', asOwner())
      expect(reply.value.error, JSON.stringify(bad).slice(0, 50)).toBeDefined()
      expect(reply.value.result).toBeUndefined()
    }
    const notUuid = await callFn(base, fn.update, { id: 'not-a-uuid', expectedVersion: 1, patch: { title: 'x' } }, 'POST', asOwner())
    expect(notUuid.value.error).toBeDefined()
    expect((await callFn(base, fn.list, { pageSize: 1 }, 'GET', asOwner())).value.result.total).toBe(before)
  })

  it('records the history of a product (who, what, when) and serves it paginated', async () => {
    const id = (await callFn(base, fn.create, { originalTitle: 'smoke audit', currency: 'EUR' }, 'POST', asOwner())).value.result.product.id
    await callFn(base, fn.update, { id, expectedVersion: 1, patch: { location: 'A1' } }, 'POST', asOwner())
    const audit = await callFn(base, fn.audit, { productId: id }, 'GET', asOwner())
    expect(audit.value.result.total).toBe(2)
    expect(audit.value.result.items.map((e: { action: string }) => e.action)).toEqual(['product.update', 'product.create'])
    expect(audit.value.result.items[0]).toMatchObject({ actor: { type: 'user', name: 'Smoke Owner' }, occurredAt: expect.stringMatching(/^\d{4}-/) })
  })

  it('answers 401 unauthenticated to every product server function without a session', async () => {
    const calls = [
      callFn(base, fn.list, { pageSize: 1 }, 'GET'),
      callFn(base, fn.workspace, undefined, 'GET'),
      callFn(base, fn.get, { id: uuid0 }, 'GET'),
      callFn(base, fn.images, { productId: uuid0 }, 'GET'),
      callFn(base, fn.audit, { productId: uuid0 }, 'GET'),
      callFn(base, fn.create, { originalTitle: 'no session', currency: 'EUR' }),
      callFn(base, fn.update, { id: uuid0, expectedVersion: 1, patch: { title: 'x' } }),
    ]
    for (const reply of await Promise.all(calls)) {
      expect(reply.status).toBe(401)
      expect(reply.value.error?.message).toBe('unauthenticated')
      expect(reply.value.result).toBeUndefined()
    }
    const forged = await callFn(base, fn.list, { pageSize: 1 }, 'GET', { cookie: 'better-auth.session_token=forged.value' })
    expect(forged.status).toBe(401)
    const rows = await callFn(base, fn.list, { search: 'no session' }, 'GET', asOwner())
    expect(rows.value.result.total).toBe(0)
  })

  it('uploads an image through the production route (real codecs from the traced packages), derives, serves it and refuses the unauthenticated, cross-site and malformed', async () => {
    const id = (await callFn(base, fn.create, { originalTitle: 'smoke image', currency: 'EUR' }, 'POST', asOwner())).value.result.product.id
    const photo = readFileSync(join(__dirname, '../../../packages/storage/test/fixtures/photo.jpg'))
    const send = (bytes: Buffer, headers: Record<string, string>) => {
      const form = new FormData()
      form.set('file', new File([new Uint8Array(bytes)], 'IMG_1.jpg', { type: 'image/jpeg' }))
      return fetch(`${base}/api/products/${id}/images`, { method: 'POST', headers, body: form })
    }
    expect((await send(photo, { origin: base })).status).toBe(401)
    expect((await send(photo, { origin: 'https://evil.example', ...asOwner() })).status).toBe(403)
    expect((await send(readFileSync(join(__dirname, '../../../packages/storage/test/fixtures/vector.svg')), { origin: base, ...asOwner() })).status).toBe(415)

    const res = await send(photo, { origin: base, ...asOwner() })
    expect(res.status).toBe(201)
    const { image, productVersion } = await res.json()
    expect(productVersion).toBe(2)
    // Derivation ran in the production bundle: the .wasm codecs were found next to the server (nitro traceDeps).
    expect(image).toMatchObject({ state: 'ready', isPrimary: true, mime: 'image/jpeg' })
    expect(image.variants.map((v: { variant: string }) => v.variant)).toEqual(['thumb-320', 'web-1600'])

    const shown = await fetch(`${base}${image.urls['thumb-320']}`, { headers: asOwner() })
    expect(shown.status).toBe(200)
    expect(shown.headers.get('content-type')).toBe('image/jpeg')
    expect(shown.headers.get('x-content-type-options')).toBe('nosniff')
    expect(shown.headers.get('etag')).toMatch(/^"[0-9a-f]{64}"$/)
    expect((await shown.arrayBuffer()).byteLength).toBeGreaterThan(100)
    expect((await fetch(`${base}${image.urls.original}`)).status).toBe(401)
    expect((await fetch(`${base}/api/images/${uuid0}/original`, { headers: asOwner() })).status).toBe(404)
    const listed = await callFn(base, fn.images, { productId: id }, 'GET', asOwner())
    expect(listed.value.result.images).toHaveLength(1)
  })

  it('refuses a foreign Origin on server functions and on sign-in (CSRF)', async () => {
    const evil = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', ...asOwner() }
    const fnReply = await callFn(base, fn.create, { originalTitle: 'csrf', currency: 'EUR' }, 'POST', evil)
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
    expect((await callFn(base, fn.workspace, undefined, 'GET', { cookie: second })).status).toBe(200)
    const out = await fetch(`${base}/api/auth/sign-out`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: second, 'x-forwarded-for': clientIp() },
      body: '{}',
    })
    expect(out.status).toBe(200)
    expect((await callFn(base, fn.workspace, undefined, 'GET', { cookie: second })).status).toBe(401)
    expect((await callFn(base, fn.workspace, undefined, 'GET', asOwner())).status).toBe(200) // the other session is untouched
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
      'STORAGE_ROOT',
      'FilesystemStorage',
      'mozjpeg',
      'storage_key',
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
