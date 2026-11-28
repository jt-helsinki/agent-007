import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { toJSON } from 'seroval'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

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

async function startServer(databaseUrl: string): Promise<string> {
  const port = await freePort()
  let stderr = ''
  const child = spawn('node', [entry], {
    env: { ...process.env, PORT: String(port), DATABASE_URL: databaseUrl, HOST: '127.0.0.1' },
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

type Reply = { status: number; value: { result?: any; error?: Error } }

/**
 * Decodes the subset of the seroval wire format these tests need. TanStack adds a custom `$TSR/Error` type that
 * seroval's plain fromJSON cannot read, so objects, arrays, strings, numbers, dates and errors are handled here.
 */
function decode(node: any): any {
  switch (node?.t) {
    case 0:
    case 1:
      return node.s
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
async function callFn(base: string, id: string, data?: unknown, method: 'GET' | 'POST' = 'POST'): Promise<Reply> {
  const response = await fetch(`${base}/_serverFn/${id}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-tsr-serverFn': 'true', origin: base },
    body: method === 'POST' ? JSON.stringify(toJSON({ data })) : undefined,
  })
  const text = await response.text()
  let value: Reply['value'] = {}
  try {
    value = decode(JSON.parse(text)) as Reply['value']
  } catch {
    value = { error: new Error(text) }
  }
  return { status: response.status, value }
}

/**
 * Function ids are build hashes found in the client bundle. They are classified without side effects:
 * the list function is GET-only (a POST gets 405), and an empty POST is rejected by validation with an
 * error that names `expectedVersion` only for the update function.
 */
async function discoverFunctions(base: string) {
  const ids = new Set<string>()
  for (const file of walk(publicDir).filter((f) => f.endsWith('.js'))) {
    for (const match of readFileSync(file, 'utf8').matchAll(/[a-f0-9]{64}/g)) ids.add(match[0])
  }
  const found: { list?: string; create?: string; update?: string } = {}
  for (const id of ids) {
    const probe = await callFn(base, id, {})
    if (probe.status === 405) found.list = id
    else if (String(probe.value.error?.message).includes('expectedVersion')) found.update = id
    else if (probe.value.error) found.create = id
  }
  expect(found, 'could not identify the three server functions in the build').toEqual({
    list: expect.any(String),
    create: expect.any(String),
    update: expect.any(String),
  })
  return found as Required<typeof found>
}

describe('production build (Node server from .output)', () => {
  let base = ''
  let fn: Awaited<ReturnType<typeof discoverFunctions>>

  beforeAll(async () => {
    if (!existsSync(entry)) throw new Error(`${entry} not found: run \`vite build\` first (pnpm test:smoke does).`)
    base = await startServer(process.env.DATABASE_URL!)
    fn = await discoverFunctions(base)
  })

  it('serves the app and reaches PostgreSQL', async () => {
    const health = await fetch(`${base}/api/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok' })

    const page = await fetch(`${base}/`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('Marketplace Manager')
  })

  it('creates and updates a draft through the real server functions', async () => {
    const created = await callFn(base, fn.create, { title: 'smoke create' })
    expect(created.status).toBe(200)
    expect(created.value.result).toMatchObject({ title: 'smoke create', version: 1 })

    const updated = await callFn(base, fn.update, { id: created.value.result.id, title: 'smoke edited', expectedVersion: 1 })
    expect(updated.status).toBe(200)
    expect(updated.value.result).toMatchObject({ title: 'smoke edited', version: 2 })
  })

  it('answers 409 stale_version for a stale update and leaves the row unchanged', async () => {
    const created = await callFn(base, fn.create, { title: 'smoke stale' })
    const id = created.value.result.id
    await callFn(base, fn.update, { id, title: 'winner', expectedVersion: 1 })

    const stale = await callFn(base, fn.update, { id, title: 'lost update', expectedVersion: 1 })
    expect(stale.status).toBe(409)
    expect(stale.value.error?.message).toBe('stale_version')

    const list = await callFn(base, fn.list, undefined, 'GET')
    expect(list.value.result.find((row: { id: string }) => row.id === id)).toMatchObject({ title: 'winner', version: 2 })
  })

  it('answers 404 not_found for an unknown draft', async () => {
    const missing = await callFn(base, fn.update, { id: '00000000-0000-4000-8000-000000000000', title: 'x', expectedVersion: 1 })
    expect(missing.status).toBe(404)
    expect(missing.value.error?.message).toBe('not_found')
  })

  it('rejects invalid input without writing anything', async () => {
    const before = (await callFn(base, fn.list, undefined, 'GET')).value.result.length
    for (const bad of [{ title: '' }, { title: '   ' }, { title: 'x'.repeat(201) }]) {
      const reply = await callFn(base, fn.create, bad)
      expect(reply.value.error, JSON.stringify(bad).slice(0, 40)).toBeDefined()
      expect(reply.value.result).toBeUndefined()
    }
    const notUuid = await callFn(base, fn.update, { id: 'not-a-uuid', title: 'x', expectedVersion: 1 })
    expect(notUuid.value.error).toBeDefined()
    const after = (await callFn(base, fn.list, undefined, 'GET')).value.result.length
    expect(after).toBe(before)
  })

  it('keeps server-only code and settings out of the browser bundle', () => {
    const files = walk(publicDir)
    expect(files.length).toBeGreaterThan(0)
    const forbidden = ['DATABASE_URL', 'drizzle-orm', 'node-postgres', 'pg-pool', 'dev_only_password', 'setResponseStatus']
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
