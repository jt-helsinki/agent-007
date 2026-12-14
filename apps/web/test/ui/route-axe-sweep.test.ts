import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Route sweep: every route in src/routeTree.gen.ts must either name a DOM test that runs axe, or be listed as exempt with a reason.
// A new route that is in neither table fails this test; so does a table entry whose test file is gone or no longer runs axe.
const here = __dirname
const treeSource = readFileSync(join(here, '../../src/routeTree.gen.ts'), 'utf8')

/** Route ids from the `FileRoutesByPath` interface of the generated tree. */
export function routeIds(source: string): string[] {
  const start = source.indexOf('interface FileRoutesByPath')
  if (start < 0) throw new Error('FileRoutesByPath not found in routeTree.gen.ts')
  const ids = [...source.slice(start).matchAll(/^\s+id: '([^']+)'/gm)].map((m) => m[1]!)
  if (ids.length === 0) throw new Error('no route ids found in routeTree.gen.ts')
  return ids
}

/** Route id -> DOM test files (under test/ui) that must call axeViolations for that screen. */
export const AXE_TESTS: Record<string, string[]> = {
  '/_authed/': ['screens-axe.test.tsx'], // Overview
  '/_authed/products/': ['screens-axe.test.tsx'],
  '/_authed/products/new': ['screens-axe.test.tsx'],
  '/_authed/products/$id': ['screens-axe.test.tsx', 'product-tabs.test.tsx'],
  '/_authed/sales': ['sales-table.test.tsx'],
  '/_authed/listings': ['listings-matrix.test.tsx'],
  '/_authed/reports': ['reports-screen.test.tsx'],
  '/_authed/automation': ['automation-screen.test.tsx'],
  '/_authed/settings': ['settings-view.test.tsx'],
  '/login': ['auth-pages-axe.test.tsx'],
  '/setup': ['auth-pages-axe.test.tsx'],
}

/** Route id -> why it renders no screen of its own. */
export const EXEMPT: Record<string, string> = {
  '/_authed': 'layout route: the app shell, whose navigation and account menu have their own axe check (app-shell-nav.test.tsx), and a session guard',
  '/sign-in/$': "Clerk's prebuilt <SignIn /> component (task H12, decision #158): Clerk renders and owns that UI; the route only centres it, so there is no app markup to test",
  '/sign-up/$': "Clerk's prebuilt <SignUp /> component (task H12): same; sign-ups are also closed in the Clerk dashboard",
  '/api/health': 'raw API route (JSON, no DOM)',
  '/api/auth/$': 'raw API route (Better Auth handler, no DOM)',
  '/api/exports/$id': 'raw API route (CSV download, no DOM)',
  '/api/oauth/callback': 'raw API route (redirects to /settings with a message code, no DOM)',
  '/api/images/$id/$variant': 'raw API route (streams an image, no DOM)',
  '/api/products/$productId/images': 'raw API route (upload endpoint, no DOM)',
}
const EXEMPT_AXE_TESTS = ['app-shell-nav.test.tsx'] // the layout route's own check, verified below

/** Routes with neither an axe test nor an exemption. */
export function uncovered(ids: string[], tests = AXE_TESTS, exempt = EXEMPT): string[] {
  return ids.filter((id) => !(id in tests) && !(id in exempt))
}

const runsAxe = (file: string) => {
  const path = join(here, file)
  return existsSync(path) && /\baxeViolations\(/.test(readFileSync(path, 'utf8'))
}

describe('route accessibility sweep', () => {
  const ids = routeIds(treeSource)

  it('finds the routes of the generated tree', () => {
    expect(ids).toContain('/_authed/sales')
    expect(ids.length).toBeGreaterThanOrEqual(15)
  })

  it('has a DOM axe test or a reasoned exemption for every route', () => {
    expect(uncovered(ids), 'routes with no axe test and no exemption: add a test or an exemption with a reason').toEqual([])
  })

  it('fails for a hypothetical new route', () => {
    expect(uncovered([...ids, '/_authed/inventory'])).toEqual(['/_authed/inventory'])
  })

  it('has no stale table entries', () => {
    const known = new Set(ids)
    expect([...Object.keys(AXE_TESTS), ...Object.keys(EXEMPT)].filter((id) => !known.has(id))).toEqual([])
    expect(Object.keys(AXE_TESTS).filter((id) => id in EXEMPT)).toEqual([])
    for (const [id, reason] of Object.entries(EXEMPT)) expect(reason.length, id).toBeGreaterThan(10)
  })

  it('every named test file exists and runs axe', () => {
    const files = new Set([...Object.values(AXE_TESTS).flat(), ...EXEMPT_AXE_TESTS])
    const missing = [...files].filter((f) => !runsAxe(f))
    expect(missing).toEqual([])
  })
})
