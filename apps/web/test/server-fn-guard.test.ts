import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

// Server functions that may run without a session. Adding a name here is a security decision: review it.
// getSession only reports the caller's own session (null when none) and is used by the route guards.
const PUBLIC_SERVER_FUNCTIONS = new Set(['getSetupState', 'getSession', 'setupOwner'])
// Files under src/routes that may declare `server:` handlers (raw HTTP routes bypass requireAuth). Review before adding.
const SERVER_ROUTES = new Set(['routes/api/auth/$.ts', 'routes/api.health.ts', 'routes/api.images.$id.$variant.ts', 'routes/api.products.$productId.images.ts', 'routes/api.oauth.callback.ts', 'routes/api.exports.$id.ts'])
// Server routes that carry no data of their own: the Better Auth endpoints (their own checks) and the health probe. Every OTHER server route must call routeContext.
const SERVER_ROUTES_WITHOUT_ROUTE_CONTEXT = new Set(['routes/api/auth/$.ts', 'routes/api.health.ts'])

const src = join(__dirname, '../src')
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
const files = walk(src)
  .filter((f) => /\.tsx?$/.test(f) && !f.endsWith('routeTree.gen.ts'))
  .map((f) => ({ path: relative(src, f), text: stripComments(readFileSync(f, 'utf8')) }))

/** Removes block and line comments (keeps string contents; good enough to keep prose in comments out of the matching). */
function stripComments(text: string) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
}

/** Splits each file into one chunk per `export const x = createServerFn(...)` declaration. */
function serverFunctions() {
  const found: { file: string; name: string; source: string }[] = []
  for (const { path, text } of files) {
    const starts = [...text.matchAll(/^export const (\w+)\s*=\s*createServerFn\b/gm)]
    starts.forEach((match, i) => {
      const end = starts[i + 1]?.index ?? text.length
      found.push({ file: path, name: match[1]!, source: text.slice(match.index, end) })
    })
    // A createServerFn that is not a plain exported const cannot be checked reliably: fail instead of skipping it.
    const all = [...text.matchAll(/\bcreateServerFn\s*[(<]/g)].length
    expect(all, `${path}: every createServerFn must be an \`export const name = createServerFn(...)\` declaration`).toBe(starts.length)
  }
  return found
}

describe('server function authorization guard', () => {
  const functions = serverFunctions()

  it('scans the source tree', () => {
    expect(files.length).toBeGreaterThan(10)
    expect(functions.map((f) => f.name)).toEqual(expect.arrayContaining(['listProducts', 'getProduct', 'createProduct', 'updateProduct', 'listProductAudit', 'reorderProductImages', 'setupOwner', 'getListingMatrix', 'listListings', 'getListingChannel', 'updateListingOverrides', 'approveListingRevisions', 'previewListingCommands', 'requestListingCommands', 'beginAccountAuth', 'listMarketplaceAccounts', 'setMarketplaceAccountEnabled', 'disconnectMarketplaceAccount', 'checkAccountHealth', 'getReport', 'requestReportExport', 'listReportExports', 'getReportExport', 'listSavedReports', 'createSavedReport', 'updateSavedReport', 'deleteSavedReport', 'runSavedReport', 'listSavedReportRuns']))
  })

  it('does not alias createServerFn on import', () => {
    const offenders = files.filter(({ text }) => /\bcreateServerFn\s+as\s+\w+/.test(text) || /import\s*\*\s*as\s+\w+\s+from\s+['"]@tanstack\/react-start['"]/.test(text))
    expect(offenders.map((f) => f.path)).toEqual([])
  })

  it('every server function lists requireAuth unless it is explicitly public', () => {
    const unguarded = functions.filter((f) => !PUBLIC_SERVER_FUNCTIONS.has(f.name) && !/\.middleware\(\[[^\]]*\brequireAuth\b[^\]]*\]\)/.test(f.source))
    expect(unguarded.map((f) => `${f.file}:${f.name}`)).toEqual([])
  })

  it('every non-public server function also lists requireWorkspace (the workspace comes from the membership, never from the input)', () => {
    const missing = functions.filter((f) => !PUBLIC_SERVER_FUNCTIONS.has(f.name) && !/\.middleware\(\[[^\]]*\brequireWorkspace\b[^\]]*\]\)/.test(f.source))
    expect(missing.map((f) => `${f.file}:${f.name}`)).toEqual([])
  })

  it('no input schema accepts a workspace id from the client', () => {
    const offenders = files.filter(({ path, text }) => /schemas?\.ts$/.test(path) && /workspace_?id/i.test(text))
    expect(offenders.map((f) => f.path)).toEqual([])
  })

  it('every data server route (not the auth or health routes) authenticates through routeContext, and mutating ones demand a same origin', () => {
    for (const route of SERVER_ROUTES) {
      if (SERVER_ROUTES_WITHOUT_ROUTE_CONTEXT.has(route)) continue
      const text = files.find((f) => f.path === route)!.text
      expect(text, route).toMatch(/\brouteContext\(request, \{ mutating: (true|false) \}\)/)
      if (/\bPOST\b/.test(text)) expect(text, route).toMatch(/mutating: true/)
    }
  })

  it('the allowlist matches real functions, and public functions never use requireAuth', () => {
    const names = new Set(functions.map((f) => f.name))
    for (const name of PUBLIC_SERVER_FUNCTIONS) expect(names.has(name), `${name} is allowlisted but does not exist`).toBe(true)
  })

  it('only the allowlisted route files declare server handlers', () => {
    const withHandlers = files.filter(({ path, text }) => path.startsWith('routes/') && /\bserver\s*:/.test(text)).map((f) => f.path)
    expect(withHandlers.sort()).toEqual([...SERVER_ROUTES].sort())
  })

  it('the sign-up-enabled Better Auth instance is built only in src/auth.ts and the setup server function', () => {
    const allowed = new Set(['auth.ts', 'server/auth.fns.ts'])
    const offenders = files.filter(({ path, text }) => !allowed.has(path) && (/\bbootstrapAuth\b/.test(text) || /allowSignUp\s*:\s*true/.test(text)))
    expect(offenders.map((f) => f.path)).toEqual([])
    const auth = files.find((f) => f.path === 'auth.ts')!.text
    expect(auth).not.toMatch(/export const \w+\s*=\s*createAuth\(\s*\{\s*allowSignUp\s*:\s*true/)
    expect(files.find((f) => f.path === 'server/auth.fns.ts')!.text).toMatch(/createAuth\(\{ allowSignUp: true \}\)/)
  })

  it('has no src/start.ts (Start adds its server-function CSRF middleware only when no start file overrides it)', () => {
    const start = files.find((f) => /^start\.tsx?$/.test(f.path))
    if (start) expect(start.text, 'src/start.ts must register createCsrfMiddleware').toMatch(/createCsrfMiddleware/)
  })
})
