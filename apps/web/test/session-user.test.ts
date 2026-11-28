import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import { createAuth } from '../src/auth'
import { getDb, schema } from '../src/db/client'
import { ABSOLUTE_SESSION_LIFETIME_MS, getSessionUser } from '../src/server/session-user'
import { bootstrapAuth, owner, resetAuthTables, sessionCookie } from './auth-test-helpers'

beforeEach(resetAuthTables)

async function cookieFor(instance: ReturnType<typeof createAuth>) {
  const response = await instance.api.signInEmail({ body: { email: owner.email, password: owner.password }, asResponse: true })
  return sessionCookie(response).pair
}
const headers = (cookie?: string) => new Headers(cookie ? { cookie } : {})

describe('getSessionUser (the core of requireAuth)', () => {
  it('returns id, email and sessionId for a valid session', async () => {
    const created = await bootstrapAuth.api.signUpEmail({ body: owner })
    const cookie = await cookieFor(createAuth({ allowSignUp: false }))
    const user = await getSessionUser(headers(cookie))
    expect(user).toEqual({ id: created.user.id, email: owner.email, sessionId: expect.any(String) })
    const rows = await getDb().select().from(schema.session).where(eq(schema.session.id, user!.sessionId))
    expect(rows).toHaveLength(1) // the id is a real session row (sign-up also made one, hence not a count)
  })

  it('returns null without a cookie and for a tampered cookie', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const cookie = await cookieFor(createAuth({ allowSignUp: false }))
    expect(await getSessionUser(headers())).toBeNull()
    expect(await getSessionUser(headers(`${cookie.slice(0, -4)}AAAA`))).toBeNull()
  })

  it('returns null for a cookie signed with a different secret', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const saved = process.env.BETTER_AUTH_SECRET
    process.env.BETTER_AUTH_SECRET = 'a-different-fake-secret-for-this-test-0123456789'
    let foreign: string
    try {
      foreign = await cookieFor(createAuth({ allowSignUp: false })) // a real session row, signed with the other secret
    } finally {
      process.env.BETTER_AUTH_SECRET = saved
    }
    expect(foreign).toMatch(/session_token=/)
    expect(await getSessionUser(headers(foreign))).toBeNull()
  })

  it('returns null for an expired session', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const cookie = await cookieFor(createAuth({ allowSignUp: false }))
    await getDb().update(schema.session).set({ expiresAt: new Date(Date.now() - 1000) })
    expect(await getSessionUser(headers(cookie))).toBeNull()
  })

  it('refuses and deletes a session older than 30 days even if it keeps sliding', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const cookie = await cookieFor(createAuth({ allowSignUp: false }))
    const current = await getSessionUser(headers(cookie))
    expect(current).not.toBeNull()
    await getDb().update(schema.session).set({ createdAt: new Date(Date.now() - ABSOLUTE_SESSION_LIFETIME_MS - 60_000) })
    expect(await getSessionUser(headers(cookie))).toBeNull()
    expect(await getDb().select().from(schema.session).where(eq(schema.session.id, current!.sessionId))).toHaveLength(0)
  })

  it('still accepts a session just inside the absolute lifetime', async () => {
    await bootstrapAuth.api.signUpEmail({ body: owner })
    const cookie = await cookieFor(createAuth({ allowSignUp: false }))
    await getDb().update(schema.session).set({ createdAt: new Date(Date.now() - ABSOLUTE_SESSION_LIFETIME_MS + 3_600_000) })
    expect(await getSessionUser(headers(cookie))).not.toBeNull()
  })
})
