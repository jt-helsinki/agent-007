// Security guards added by task H04 (docs/security-review.md). Source scans, no database. They complement server-fn-guard.test.ts: that one fixes WHICH route
// files may exist; these fix WHAT they may do (methods, origin check) and make sure no unverified inbound webhook can appear unnoticed.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '../../..')
const web = join(__dirname, '../src')
const walk = (d: string): string[] => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' || e.name === 'dist' ? [] : e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])) : [])
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
/** A file's path as `apps/web/src/...`, whether the tests run in the repository or in Stryker's sandbox (`<repo>/.stryker-tmp-web/sandbox-x/`, where `root` is not the repository). */
const repoPath = (f: string) => (f.startsWith(web) ? `apps/web/src/${relative(web, f)}` : relative(root, f))
const sources = (dir: string) => walk(dir).filter((f) => /\.(ts|tsx)$/.test(f) && !f.endsWith('routeTree.gen.ts')).map((f) => ({ path: repoPath(f), text: stripComments(readFileSync(f, 'utf8')) }))

const routes = sources(join(web, 'routes')).filter((f) => /\bserver\s*:/.test(f.text))

describe('raw HTTP routes: methods and origin check', () => {
  // The only raw routes that change state. Adding one is a security decision: it must call routeContext(request, { mutating: true }).
  const MUTATING_ROUTES = new Set(['apps/web/src/routes/api.products.$productId.images.ts'])
  // The only GET route that changes state (it consumes a one-time OAuth state): see api.oauth.callback.ts and oauth-callback-route.test.ts.
  const STATE_CHANGING_GET = new Set(['apps/web/src/routes/api.oauth.callback.ts'])

  it('finds the routes it is meant to check', () => {
    expect(routes.length).toBeGreaterThanOrEqual(5)
  })

  it('no route declares a method other than GET or POST, and POST appears only on the reviewed routes', () => {
    for (const { path, text } of routes) {
      const handlers = /handlers\s*:\s*\{([^}]*)\}/.exec(text)?.[1] ?? ''
      const methods = [...handlers.matchAll(/\b(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|ANY)\s*:/g)].map((m) => m[1]!)
      expect(methods.length, `${path}: could not read the handler methods`).toBeGreaterThan(0)
      for (const method of methods) expect(['GET', 'POST'], `${path}: ${method}`).toContain(method)
      if (methods.includes('POST')) expect(MUTATING_ROUTES.has(path), `${path} handles POST but is not a reviewed mutating route`).toBe(true)
    }
  })

  it('every reviewed mutating route demands the same origin before anything else', () => {
    for (const path of MUTATING_ROUTES) {
      const text = routes.find((r) => r.path === path)!.text
      expect(text, path).toMatch(/routeContext\(request, \{ mutating: true \}\)/)
      expect(text, path).not.toMatch(/mutating: false/)
    }
  })

  it('every other data route is read-only (mutating: false) except the documented OAuth callback', () => {
    for (const { path, text } of routes) {
      if (MUTATING_ROUTES.has(path) || !/routeContext\(/.test(text)) continue
      expect(text, path).toMatch(/mutating: false/)
      if (STATE_CHANGING_GET.has(path)) {
        // The compensating controls of the one cross-site GET: Fetch Metadata, session, and a fixed-code redirect (the state check itself is tested in accounts.core.test.ts).
        expect(text, path).toMatch(/isTopLevelNavigation\(request\.headers\)/)
      }
    }
  })

  it('sameOriginOrRefuse compares against the configured origin only (never a request-derived value)', () => {
    const text = stripComments(readFileSync(join(web, 'server/route-auth.ts'), 'utf8'))
    expect(text).toMatch(/request\.headers\.get\('origin'\) === appUrl\(\)/)
  })
})

describe('outbound network from the web process (task E02, docs/security-review.md control C-EGRESS)', () => {
  // The web joined the `edge` network (no egress filtering) so the marketplace sign-in can exchange its code. Provider calls therefore go ONLY through the provider catalog,
  // whose fetch is restricted to the marketplace API hosts (createEtsyFetch, createEbayFetch). No other file of the web may open a connection of its own.
  const ALLOWED = new Set(['apps/web/src/lib/upload.ts']) // the browser's same-origin upload with progress (XMLHttpRequest, runs in the browser)
  const OUTBOUND = /(^|[^A-Za-z0-9_$])(globalThis\.|window\.)?fetch\s*\(|XMLHttpRequest|from 'node:https?'|from 'undici'|\bhttps?\.request\(|\b(createConnection|new Socket|tls\.connect|net\.connect)\b/
  it('no file of apps/web/src makes an outbound request of its own, except the browser upload helper', () => {
    const offenders = sources(web).filter((f) => OUTBOUND.test(f.text) && !ALLOWED.has(f.path)).map((f) => f.path)
    expect(offenders).toEqual([])
  })
  it('the allowed file still exists and still uses it (so the allowance is not stale)', () => {
    const upload = sources(web).find((f) => ALLOWED.has(f.path))
    expect(upload?.text).toMatch(/XMLHttpRequest/)
  })
})

describe('inbound webhooks (decisions #13 and #69 are open: none is built)', () => {
  it('no route file or path names a webhook, hook or callback other than the reviewed OAuth callback', () => {
    const offenders = walk(join(web, 'routes')).map((f) => relative(web, f)).filter((f) => /webhook|hook|notify|ipn|callback/i.test(f) && f !== 'routes/api.oauth.callback.ts')
    expect(offenders).toEqual([])
  })

  it('no source under apps or packages opens an HTTP listener (the worker and the packages only make outbound calls)', () => {
    const files = [...sources(join(root, 'apps/worker/src')), ...sources(join(root, 'packages'))].filter((f) => !/\/(test|test-support)\//.test(f.path) && !f.path.includes('/node_modules/'))
    const offenders = files.filter(({ text }) => /\bcreateServer\s*\(|\.listen\s*\(|\bBun\.serve|\bDeno\.serve|\bserve\(\{/.test(text)).map((f) => f.path)
    expect(offenders).toEqual([])
  })

  it('the webhook verification contract exists in docs/security-review.md, so a future route has something to be reviewed against', () => {
    const doc = readFileSync(join(root, 'docs/security-review.md'), 'utf8')
    expect(doc).toMatch(/Webhook verification contract/)
    for (const rule of ['raw body', 'constant-time', 'replay', 'incoming_events', 'verified']) expect(doc.toLowerCase()).toContain(rule)
  })

  it('the Telegram webhook mode stays refused by the worker', () => {
    const config = readFileSync(join(root, 'apps/worker/src/config.ts'), 'utf8')
    expect(config).toMatch(/webhook/)
    expect(readFileSync(join(root, 'docs/agents/telegram-and-notifications.md'), 'utf8')).toMatch(/`webhook` is NOT built and the worker refuses to start with it/)
  })
})

describe('response headers of the reverse proxy', () => {
  const caddy = readFileSync(join(root, 'infrastructure/proxy/Caddyfile'), 'utf8')
  it('sets the baseline security headers without overriding the stricter ones the file routes set', () => {
    for (const header of ['X-Content-Type-Options nosniff', 'X-Frame-Options DENY', 'Referrer-Policy no-referrer', "frame-ancestors 'none'", "object-src 'none'"]) expect(caddy).toContain(header)
    for (const name of ['X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'Permissions-Policy', 'Content-Security-Policy']) expect(caddy).toMatch(new RegExp(`\\?${name}\\b`))
  })
})
