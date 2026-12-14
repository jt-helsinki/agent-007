import { eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { auth, createAuth, DISABLED_AUTH_PATHS } from '../src/auth'
import { authSecret, authUrl, trustedProxyCidrs } from '../src/config'
import { getDb, schema } from '@marketplace/db'
import { bootstrapAuth, owner, resetAuthTables, sessionCookie, uniqueIp } from './auth-test-helpers'

const base = process.env.BETTER_AUTH_URL!
const jsonPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, 'x-forwarded-for': uniqueIp(), ...headers },
    body: JSON.stringify(body),
  })
const users = () => getDb().select().from(schema.user)

beforeEach(resetAuthTables)

describe('owner bootstrap', () => {
  it('creates the first owner with a scrypt hash and a hardened session cookie', async () => {
    const response = await bootstrapAuth.api.signUpEmail({ body: owner, asResponse: true })
    expect(response.status).toBe(200)
    const { raw } = sessionCookie(response)
    expect(raw).toMatch(/HttpOnly/i)
    expect(raw).toMatch(/SameSite=Lax/i)
    expect(raw).toMatch(/Max-Age=604800/) // 7 days
    const [account] = await getDb().select().from(schema.account)
    expect(account?.providerId).toBe('credential')
    expect(account?.password).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/) // salt:scrypt key
    expect(account?.password).not.toContain(owner.password)
    expect(await users()).toHaveLength(1)
  })

  it('is CLOSED since Clerk (decision #158): the first-run setup answers "an owner exists" for good, because the database no longer limits the users', async () => {
    const { ownerExists } = await import('../src/server/auth.fns')
    expect(await ownerExists()).toBe(true)
    expect(await users()).toHaveLength(0) // not even on an empty database
  })

  it('refuses public sign-up on the exposed instance and over HTTP', async () => {
    await expect(auth.api.signUpEmail({ body: owner })).rejects.toMatchObject({ body: { code: 'EMAIL_PASSWORD_SIGN_UP_DISABLED' } })
    const response = await auth.handler(jsonPost('/api/auth/sign-up/email', owner))
    expect(response.status).toBe(404) // disabled path
    expect(await users()).toHaveLength(0)
  })

  it('rejects passwords shorter than 15 characters', async () => {
    await expect(bootstrapAuth.api.signUpEmail({ body: { ...owner, password: 'fourteen chars' } })).rejects.toMatchObject({
      body: { code: 'PASSWORD_TOO_SHORT' },
    })
    expect(await users()).toHaveLength(0)
  })
})

describe('sign-in and session lifecycle', () => {
  async function signIn() {
    const response = await auth.api.signInEmail({ body: { email: owner.email, password: owner.password }, asResponse: true })
    return new Headers({ cookie: sessionCookie(response).pair })
  }

  it('answers a wrong password and an unknown email identically (status, body, no cookie)', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const wrong = await auth.handler(jsonPost('/api/auth/sign-in/email', { email: owner.email, password: 'wrong wrong wrong' }))
    const unknown = await auth.handler(jsonPost('/api/auth/sign-in/email', { email: 'nobody@example.com', password: 'wrong wrong wrong' }))
    expect(wrong.status).toBe(401)
    expect(unknown.status).toBe(wrong.status)
    expect(await unknown.text()).toBe(await wrong.text())
    expect(wrong.headers.getSetCookie()).toEqual([])
    expect(unknown.headers.getSetCookie()).toEqual([])
  })

  it('matches the email case-insensitively', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const response = await auth.handler(jsonPost('/api/auth/sign-in/email', { email: 'OWNER@Example.COM', password: owner.password }))
    expect(response.status).toBe(200)
  })

  it('keeps concurrent sessions apart: signing one out leaves the other, and the old cookie stays refused', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const first = await signIn()
    const second = await signIn()
    expect(await auth.api.getSession({ headers: first })).not.toBeNull()
    expect(await auth.api.getSession({ headers: second })).not.toBeNull()
    await auth.api.signOut({ headers: first })
    expect(await auth.api.getSession({ headers: first })).toBeNull() // replayed old cookie
    expect(await auth.api.getSession({ headers: second })).not.toBeNull()
  })

  it('sign-in gives a session and sign-out revokes it', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const headers = await signIn()
    expect((await auth.api.getSession({ headers }))?.user.email).toBe(owner.email)
    expect(await auth.api.getSession({ headers: new Headers() })).toBeNull()
    const before = (await getDb().select().from(schema.session)).length
    await auth.api.signOut({ headers })
    expect(await auth.api.getSession({ headers })).toBeNull()
    expect(await getDb().select().from(schema.session)).toHaveLength(before - 1) // revoked in the database
  })

  it('rejects a tampered cookie and an expired session', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const headers = await signIn()
    const cookie = headers.get('cookie')!
    expect(await auth.api.getSession({ headers: new Headers({ cookie: `${cookie.slice(0, -4)}AAAA` }) })).toBeNull()
    await getDb().update(schema.session).set({ expiresAt: new Date(Date.now() - 1000) })
    expect(await auth.api.getSession({ headers })).toBeNull()
  })

  it('refuses a foreign Origin on sign-in and accepts the app origin', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const body = { email: owner.email, password: owner.password }
    expect((await auth.handler(jsonPost('/api/auth/sign-in/email', body, { origin: 'https://evil.example' }))).status).toBe(403)
    expect((await auth.handler(jsonPost('/api/auth/sign-in/email', body))).status).toBe(200)
  })

  it('rate limits repeated bad sign-ins per client IP with 429 and a retry header', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const ip = { 'x-forwarded-for': uniqueIp() }
    const attempt = () => auth.handler(jsonPost('/api/auth/sign-in/email', { email: owner.email, password: 'wrong wrong wrong' }, ip))
    let limited: Response | undefined
    for (let i = 0; i < 15 && !limited; i++) {
      const response = await attempt()
      if (response.status === 429) limited = response
      else expect(response.status).toBe(401)
    }
    expect(limited, 'no 429 within 15 attempts').toBeDefined()
    // Better Auth names the header X-Retry-After (not Retry-After).
    expect(Number(limited!.headers.get('x-retry-after'))).toBeGreaterThan(0)
    // Another client IP has its own bucket.
    const other = await auth.handler(jsonPost('/api/auth/sign-in/email', { email: owner.email, password: 'wrong wrong wrong' }))
    expect(other.status).toBe(401)
  })

  it('cookie names carry the Secure prefix over https, and cookieCache stays off', async () => {
    const secure = createAuth({ allowSignUp: true, baseURL: 'https://shop.example.com' })
    const response = await secure.api.signUpEmail({ body: owner, asResponse: true })
    const { raw } = sessionCookie(response)
    expect(raw).toMatch(/^__Secure-/)
    expect(raw).toMatch(/Secure/)
    expect(raw).toMatch(/HttpOnly/i)
    // A deleted session row must end the session at once (no signed cookie cache).
    const headers = new Headers({ cookie: raw.split(';')[0]! })
    expect(await secure.api.getSession({ headers })).not.toBeNull()
    await getDb().delete(schema.session).where(eq(schema.session.userId, (await users())[0]!.id))
    expect(await secure.api.getSession({ headers })).toBeNull()
  })
})

describe('CSRF behaviour with a valid owner cookie', () => {
  async function ownerCookie() {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const response = await auth.handler(jsonPost('/api/auth/sign-in/email', { email: owner.email, password: owner.password }))
    return sessionCookie(response).pair
  }
  const signOut = (cookie: string, headers: Record<string, string>) =>
    auth.handler(
      new Request(`${base}/api/auth/sign-out`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, ...headers }, body: '{}' }),
    )

  it('refuses sign-out from a foreign origin and the session keeps working', async () => {
    const cookie = await ownerCookie()
    expect((await signOut(cookie, { origin: 'https://evil.example' })).status).toBe(403)
    expect(await auth.api.getSession({ headers: new Headers({ cookie }) })).not.toBeNull()
  })

  it('refuses a cookie-bearing POST with no Origin and with Origin: null (Better Auth: missing or null origin is 403)', async () => {
    const cookie = await ownerCookie()
    expect((await signOut(cookie, {})).status).toBe(403)
    expect((await signOut(cookie, { origin: 'null' })).status).toBe(403)
    expect(await auth.api.getSession({ headers: new Headers({ cookie }) })).not.toBeNull()
  })

  it('refuses the same host on a different port', async () => {
    const cookie = await ownerCookie()
    const other = new URL(base)
    other.port = String(Number(other.port || 80) + 1)
    expect((await signOut(cookie, { origin: other.origin })).status).toBe(403)
    expect(await auth.api.getSession({ headers: new Headers({ cookie }) })).not.toBeNull()
  })

  it('signs out with the app origin', async () => {
    const cookie = await ownerCookie()
    expect((await signOut(cookie, { origin: base })).status).toBe(200)
    expect(await auth.api.getSession({ headers: new Headers({ cookie }) })).toBeNull()
  })
})

describe('HTTP surface', () => {
  // Every core endpoint of the better-auth 1.7.28 router that is reachable over HTTP, written out independently of the config.
  const ALLOWED = ['/sign-in/email', '/sign-out', '/get-session']
  const PARAMETERIZED = ['/callback/:id', '/reset-password/:token'] // not listable in disabledPaths; blocked by the route allowlist
  const ROUTER_PATHS = [
    '/account-info', '/change-email', '/change-password', '/delete-user', '/delete-user/callback', '/error', '/get-access-token',
    '/link-social', '/list-accounts', '/list-sessions', '/ok', '/refresh-token', '/request-password-reset', '/reset-password',
    '/revoke-other-sessions', '/revoke-session', '/revoke-sessions', '/send-verification-email', '/sign-in/social', '/sign-up/email',
    '/unlink-account', '/update-session', '/update-user', '/verify-email', '/verify-password',
  ]

  it('disables every core endpoint except sign-in, sign-out and get-session', () => {
    expect([...DISABLED_AUTH_PATHS].sort()).toEqual([...ROUTER_PATHS].sort())
    for (const path of [...ALLOWED, ...PARAMETERIZED]) expect(DISABLED_AUTH_PATHS).not.toContain(path)
  })

  it('answers 404 Not Found to GET and POST on each disabled path, signed in or not, and keeps the session', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const cookie = sessionCookie(await auth.handler(jsonPost('/api/auth/sign-in/email', { email: owner.email, password: owner.password }))).pair
    for (const withCookie of [false, true]) {
      for (const path of ROUTER_PATHS) {
        for (const method of ['GET', 'POST']) {
          const headers: Record<string, string> = { 'content-type': 'application/json', origin: base, 'x-forwarded-for': uniqueIp() }
          if (withCookie) headers.cookie = cookie
          const response = await auth.handler(new Request(`${base}/api/auth${path}`, { method, headers, body: method === 'POST' ? '{}' : undefined }))
          expect(response.status, `${method} ${path} cookie=${withCookie}`).toBe(404)
          expect(await response.text()).toBe('Not Found')
        }
      }
    }
    expect(await auth.api.getSession({ headers: new Headers({ cookie }) })).not.toBeNull()
  })

  it('still serves sign-in, get-session and sign-out', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const signedIn = await auth.handler(jsonPost('/api/auth/sign-in/email', { email: owner.email, password: owner.password }))
    expect(signedIn.status).toBe(200)
    const cookie = sessionCookie(signedIn).pair
    const me = await auth.handler(new Request(`${base}/api/auth/get-session`, { headers: { cookie, 'x-forwarded-for': uniqueIp() } }))
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe(owner.email)
    expect((await auth.handler(jsonPost('/api/auth/sign-out', {}, { cookie }))).status).toBe(200)
  })
})

describe('database', () => {
  it('no longer has the one-user index (migration 0023 dropped it for Clerk), and keeps e-mail and Clerk id unique', async () => {
    const result = await getDb().execute(sql`select indexname from pg_indexes where schemaname = 'public' and tablename = 'user' order by indexname`)
    expect(result.rows.map((r) => r.indexname)).not.toContain('user_single_owner')
    expect(result.rows.map((r) => r.indexname)).toEqual(expect.arrayContaining(['user_email_unique', 'user_clerk_user_id_unique']))
  })
})

describe('configuration fails fast in every environment', () => {
  async function withEnv<T>(env: Record<string, string | undefined>, run: () => T | Promise<T>) {
    const saved = { ...process.env }
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    try {
      return await run()
    } finally {
      process.env = saved
    }
  }

  it('rejects a missing or short BETTER_AUTH_SECRET', async () => {
    await withEnv({ BETTER_AUTH_SECRET: undefined }, () => expect(authSecret).toThrow(/BETTER_AUTH_SECRET is not set/))
    await withEnv({ BETTER_AUTH_SECRET: 'too-short' }, () => expect(authSecret).toThrow(/too short/))
  })

  it('rejects placeholder secrets, the old example text and BETTER_AUTH_SECRETS (plural)', async () => {
    const long = 'x'.repeat(40)
    await withEnv({ BETTER_AUTH_SECRET: 'replace-with-a-generated-secret-of-at-least-32-characters' }, () => expect(authSecret).toThrow(/placeholder/))
    await withEnv({ BETTER_AUTH_SECRET: `${long}replace-with${long}` }, () => expect(authSecret).toThrow(/placeholder/))
    await withEnv({ BETTER_AUTH_SECRET: long, BETTER_AUTH_SECRETS: `1:${long}` }, () => expect(authSecret).toThrow(/BETTER_AUTH_SECRETS/))
    await withEnv({ BETTER_AUTH_SECRET: long, BETTER_AUTH_SECRETS: undefined }, () => expect(authSecret()).toBe(long))
  })

  it('refuses a non-loopback http BETTER_AUTH_URL in production only', async () => {
    await withEnv({ NODE_ENV: 'production', BETTER_AUTH_URL: 'http://shop.example.com' }, () => expect(authUrl).toThrow(/https in production/))
    await withEnv({ NODE_ENV: 'production', BETTER_AUTH_URL: 'https://shop.example.com' }, () => expect(authUrl()).toBe('https://shop.example.com'))
    await withEnv({ NODE_ENV: 'production', BETTER_AUTH_URL: 'http://localhost:3000' }, () => expect(authUrl()).toBe('http://localhost:3000'))
    await withEnv({ NODE_ENV: 'production', BETTER_AUTH_URL: 'http://127.0.0.1:3000' }, () => expect(authUrl()).toBe('http://127.0.0.1:3000'))
    await withEnv({ NODE_ENV: 'production', BETTER_AUTH_URL: 'http://[::1]:3000' }, () => expect(authUrl()).toBe('http://[::1]:3000'))
    await withEnv({ NODE_ENV: 'development', BETTER_AUTH_URL: 'http://shop.example.com' }, () => expect(authUrl()).toBe('http://shop.example.com'))
  })

  it('validates TRUSTED_PROXY_CIDRS (default empty)', async () => {
    await withEnv({ TRUSTED_PROXY_CIDRS: undefined }, () => expect(trustedProxyCidrs()).toEqual([]))
    await withEnv({ TRUSTED_PROXY_CIDRS: '172.18.0.0/16, ::1 ,10.0.0.5' }, () => expect(trustedProxyCidrs()).toEqual(['172.18.0.0/16', '::1', '10.0.0.5']))
    for (const bad of ['nonsense', '10.0.0.0/33', '10.0.0.0/8/8', '10.0.0.1,']) {
      await withEnv({ TRUSTED_PROXY_CIDRS: bad }, () => expect(trustedProxyCidrs, bad).toThrow(/TRUSTED_PROXY_CIDRS/))
    }
  })

  it('rejects a missing or invalid BETTER_AUTH_URL', async () => {
    await withEnv({ BETTER_AUTH_URL: undefined }, () => expect(authUrl).toThrow(/BETTER_AUTH_URL is not set/))
    await withEnv({ BETTER_AUTH_URL: 'not a url' }, () => expect(authUrl).toThrow(/not a valid/))
    await withEnv({ BETTER_AUTH_URL: 'ftp://example.com' }, () => expect(authUrl).toThrow(/not a valid/))
  })

  it('refuses to build an auth instance without a secret', async () => {
    await withEnv({ BETTER_AUTH_SECRET: undefined }, () => expect(() => createAuth({ allowSignUp: false })).toThrow(/BETTER_AUTH_SECRET/))
  })
})

describe('session secret rotation (task H04, docs/security-review.md)', () => {
  it('a session cookie signed under the old BETTER_AUTH_SECRET is refused under a new one, and the old secret still accepts it', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const signedIn = await auth.handler(jsonPost('/api/auth/sign-in/email', { email: owner.email, password: owner.password }))
    const cookie = sessionCookie(signedIn).pair
    const headers = () => new Headers({ cookie, 'x-forwarded-for': uniqueIp() })
    expect(await auth.api.getSession({ headers: headers() })).not.toBeNull()
    const saved = process.env.BETTER_AUTH_SECRET
    process.env.BETTER_AUTH_SECRET = 'rotated-secret-not-for-real-use-fedcba9876543210'
    try {
      const rotated = createAuth({ allowSignUp: false })
      expect(await rotated.api.getSession({ headers: headers() })).toBeNull() // the owner signs in again
      // a fresh sign-in under the new secret works (the password is unaffected by the secret)
      const again = await rotated.api.signInEmail({ body: { email: owner.email, password: owner.password }, asResponse: true })
      expect(again.status).toBe(200)
    } finally {
      process.env.BETTER_AUTH_SECRET = saved
    }
    expect(await auth.api.getSession({ headers: headers() })).not.toBeNull()
  })
})
