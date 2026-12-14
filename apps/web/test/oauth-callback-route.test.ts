// GET /api/oauth/callback (task M03) as a raw route: real Request objects, a real session cookie, real PostgreSQL, the in-process MOCK provider.
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb, schema } from '@marketplace/db'
import { createAuth } from '../src/auth'
import { Route } from '../src/routes/api.oauth.callback'
import { accountDeps } from '../src/server/accounts'
import { beginAccountAuthCore } from '../src/server/accounts.core'
import { isTopLevelNavigation } from '../src/server/route-auth'
import { getSessionUser } from '../src/server/session-user'
import { beginAccountAuthInput } from '../src/server/account-schemas'
import { owner, sessionCookie } from './auth-test-helpers'
import { resetAll, restoreSingleWorkspace, seedOwner } from './product-test-helpers'

const handler = (Route.options as any).server.handlers.GET as (a: { request: Request }) => Promise<Response>
const ORIGIN = process.env.BETTER_AUTH_URL!
let cookie: string
let ctx: { userId: string; sessionId: string; workspace: Awaited<ReturnType<typeof seedOwner>>['workspace'] }
let n = 0

beforeEach(async () => {
  await resetAll()
  const seeded = await seedOwner()
  const response = await createAuth({ allowSignUp: false }).api.signInEmail({ body: { email: owner.email, password: owner.password }, asResponse: true })
  cookie = sessionCookie(response).pair
  // sign-up also opened a session: take the one this cookie belongs to
  const session = (await getSessionUser(new Headers({ cookie })))!
  ctx = { userId: seeded.userId, sessionId: session.sessionId, workspace: seeded.workspace }
})
afterAll(restoreSingleWorkspace)

const begin = async () => new URL((await beginAccountAuthCore(accountDeps(), ctx, beginAccountAuthInput.parse({ providerKey: 'mock', environment: 'mock' }))).authorizationUrl).searchParams.get('state')!
const call = (query: string, headers: Record<string, string> = { cookie }) => handler({ request: new Request(`${ORIGIN}/api/oauth/callback${query}`, { headers }) })
const code = () => `mock-code-route${(n += 1)}`

describe('GET /api/oauth/callback', () => {
  it('connects, then redirects into the app with a fixed code and no code or state in the address', async () => {
    const state = await begin()
    const c = code()
    const res = await call(`?code=${c}&state=${state}`)
    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.origin).toBe(ORIGIN)
    expect(location.pathname).toBe('/settings')
    expect(location.searchParams.get('accounts')).toBe('connected')
    expect(location.searchParams.get('account')).toMatch(/^[0-9a-f-]{36}$/)
    expect(location.search).not.toContain(c)
    expect(location.search).not.toContain(state)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(await getDb().select().from(schema.marketplaceAccounts)).toHaveLength(1)
  })
  it('a replayed callback redirects with state_used and changes nothing', async () => {
    const state = await begin()
    await call(`?code=${code()}&state=${state}`)
    const again = await call(`?code=${code()}&state=${state}`)
    expect(new URL(again.headers.get('location')!).searchParams.get('accounts')).toBe('state_used')
    expect(await getDb().select().from(schema.marketplaceAccounts)).toHaveLength(1)
  })
  it('an unknown state, a missing code and a provider denial redirect with fixed codes', async () => {
    const state = await begin()
    expect(new URL((await call(`?code=${code()}&state=${'u'.repeat(43)}`)).headers.get('location')!).searchParams.get('accounts')).toBe('state_invalid')
    expect(new URL((await call(`?state=${state}`)).headers.get('location')!).searchParams.get('accounts')).toBe('invalid_request')
    const denied = await begin()
    expect(new URL((await call(`?error=access_denied&state=${denied}`)).headers.get('location')!).searchParams.get('accounts')).toBe('authorization_denied')
    expect(new URL((await call('')).headers.get('location')!).searchParams.get('accounts')).toBe('invalid_request')
  })
  it('without a session it sends the browser to the login page and consumes nothing', async () => {
    const state = await begin()
    const res = await call(`?code=${code()}&state=${state}`, {})
    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).pathname).toBe('/sign-in')
    expect((await getDb().select().from(schema.marketplaceOauthStates))[0]!.consumedAt).toBeNull()
  })
  it('refuses a request that is not a document navigation (an image, script or fetch cannot trigger it)', async () => {
    const state = await begin()
    for (const headers of [{ cookie, 'sec-fetch-dest': 'image' }, { cookie, 'sec-fetch-mode': 'cors' }, { cookie, 'sec-fetch-dest': 'iframe' }] as Record<string, string>[]) {
      const res = await call(`?code=${code()}&state=${state}`, headers)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_request' })
    }
    expect((await getDb().select().from(schema.marketplaceOauthStates))[0]!.consumedAt).toBeNull()
    expect((await call(`?code=${code()}&state=${state}`, { cookie, 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site' })).status).toBe(302)
  })
  it('isTopLevelNavigation accepts absent headers and document navigations only', () => {
    expect(isTopLevelNavigation(new Headers())).toBe(true)
    expect(isTopLevelNavigation(new Headers({ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }))).toBe(true)
    expect(isTopLevelNavigation(new Headers({ 'sec-fetch-dest': 'empty' }))).toBe(false)
    expect(isTopLevelNavigation(new Headers({ 'sec-fetch-mode': 'no-cors' }))).toBe(false)
  })
})
