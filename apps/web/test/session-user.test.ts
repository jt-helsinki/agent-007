// getSessionUser, the core of requireAuth (task H12, decision #158): the Clerk gate against real PostgreSQL with fake Clerk adapters.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb, schema } from '@marketplace/db'
import { sql } from 'drizzle-orm'
import { clerkDeps, getSessionUser, installSessionDepsForTests, type SessionDeps } from '../src/server/session-user'
import type { ClerkProfile, Identity } from '../src/server/clerk-identity'

const cid = (n: number) => `user_2abcdefgh${String(n).padStart(4, '0')}`
const verified = (n: number, over: Partial<ClerkProfile> = {}): ClerkProfile => ({ email: `person${n}@example.test`, verified: true, name: `Person ${n}`, ...over })

function fakes(identity: Identity | null, profile: ClerkProfile | null | Error) {
  const calls = { identity: [] as Headers[], profile: [] as string[] }
  const deps: SessionDeps = {
    db: getDb,
    identity: async (headers) => (calls.identity.push(headers), identity),
    profile: async (id) => {
      calls.profile.push(id)
      if (profile instanceof Error) throw profile
      return profile
    },
  }
  return { deps, calls }
}
const headers = () => new Headers({ cookie: 'x=1' })
const rows = async () => (await getDb().execute(sql`select u.email, u.clerk_user_id, u.email_verified, m.role from "user" u left join memberships m on m.user_id = u.id order by u.created_at`)).rows as Array<Record<string, unknown>>
const reset = () => getDb().execute(sql`truncate table "user", workspaces cascade`)

beforeEach(reset)
afterEach(() => installSessionDepsForTests(null))

describe('getSessionUser', () => {
  it('is null without a Clerk session, and asks Clerk nothing else', async () => {
    const { deps, calls } = fakes(null, verified(1))
    expect(await getSessionUser(headers(), deps)).toBeNull()
    expect(calls.profile).toEqual([])
    expect(await rows()).toEqual([])
  })

  it('hands the request headers to the identity provider', async () => {
    const h = headers()
    const { deps, calls } = fakes(null, null)
    await getSessionUser(h, deps)
    expect(calls.identity).toEqual([h])
  })

  it('mirrors a person Clerk has not shown before: user row, owner membership, the LOCAL id, the Clerk session id', async () => {
    const { deps, calls } = fakes({ userId: cid(1), sessionId: 'sess_1' }, verified(1))
    const user = await getSessionUser(headers(), deps)
    expect(user).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), email: 'person1@example.test', sessionId: 'sess_1' })
    expect(await rows()).toEqual([{ email: 'person1@example.test', clerk_user_id: cid(1), email_verified: true, role: 'owner' }])
    expect(calls.profile).toEqual([cid(1)])
  })

  it('finds a known person by Clerk id WITHOUT calling Clerk again, and does not create anything', async () => {
    const first = fakes({ userId: cid(1), sessionId: 'sess_1' }, verified(1))
    const a = await getSessionUser(headers(), first.deps)
    const second = fakes({ userId: cid(1), sessionId: 'sess_2' }, verified(1))
    const b = await getSessionUser(headers(), second.deps)
    expect(b).toEqual({ id: a!.id, email: 'person1@example.test', sessionId: 'sess_2' })
    expect(second.calls.profile).toEqual([])
    expect(await rows()).toHaveLength(1)
  })

  it('lets every person Clerk admits use the app: the second person is an operator in the same workspace', async () => {
    await getSessionUser(headers(), fakes({ userId: cid(1), sessionId: 's1' }, verified(1)).deps)
    const second = await getSessionUser(headers(), fakes({ userId: cid(2), sessionId: 's2' }, verified(2)).deps)
    expect(second).not.toBeNull()
    expect((await rows()).map((r) => r.role)).toEqual(['owner', 'operator'])
  })

  it.each([
    ['Clerk does not know the person', null],
    ['the primary address is not verified', { email: 'p@example.test', verified: false, name: 'P' }],
    ['there is no primary address', { email: null, verified: true, name: 'P' }],
    ['the address is empty', { email: '', verified: true, name: 'P' }],
  ])('refuses a new person when %s, and creates nothing', async (_name, profile) => {
    const { deps } = fakes({ userId: cid(1), sessionId: 's' }, profile as ClerkProfile | null)
    expect(await getSessionUser(headers(), deps)).toBeNull()
    expect(await rows()).toEqual([])
  })

  it('refuses a person whose address belongs to a DIFFERENT Clerk user', async () => {
    await getSessionUser(headers(), fakes({ userId: cid(1), sessionId: 's1' }, verified(1, { email: 'same@example.test' })).deps)
    const stranger = await getSessionUser(headers(), fakes({ userId: cid(2), sessionId: 's2' }, verified(2, { email: 'Same@Example.test' })).deps)
    expect(stranger).toBeNull()
    expect(await rows()).toHaveLength(1)
  })

  it('refuses a Clerk id that is not a Clerk id (the mirror rejects it)', async () => {
    expect(await getSessionUser(headers(), fakes({ userId: 'not-a-clerk-id', sessionId: 's' }, verified(1)).deps)).toBeNull()
    expect(await rows()).toEqual([])
  })

  it('does not hide a failure of Clerk or of the database: it throws, so requireAuth answers 500 and not a false 401', async () => {
    await expect(getSessionUser(headers(), fakes({ userId: cid(1), sessionId: 's' }, new Error('clerk is down')).deps)).rejects.toThrow('clerk is down')
    const broken: SessionDeps = { ...fakes({ userId: cid(1), sessionId: 's' }, verified(1)).deps, db: () => { throw new Error('no database') } }
    await expect(getSessionUser(headers(), broken)).rejects.toThrow('no database')
  })

  it('does not turn a failure INSIDE the mirroring step into "not signed in": it throws', async () => {
    const base = fakes({ userId: cid(1), sessionId: 's' }, verified(1)).deps
    const failing: SessionDeps = {
      ...base,
      db: () => new Proxy(getDb(), { get: (target, key, receiver) => (key === 'transaction' ? () => Promise.reject(new Error('mirror failed')) : Reflect.get(target, key, receiver)) }),
    }
    await expect(getSessionUser(headers(), failing)).rejects.toThrow('mirror failed')
    expect(await rows()).toEqual([])
  })

  it('uses the installed deps when none are passed, and restores Clerk when they are removed', async () => {
    const { deps } = fakes({ userId: cid(3), sessionId: 'sess_3' }, verified(3))
    installSessionDepsForTests(deps)
    expect(await getSessionUser(headers())).toMatchObject({ email: 'person3@example.test', sessionId: 'sess_3' })
    installSessionDepsForTests(null)
    const spy = vi.spyOn(clerkDeps, 'identity').mockResolvedValue(null)
    expect(await getSessionUser(headers())).toBeNull()
    expect(spy).toHaveBeenCalledOnce()
    spy.mockRestore()
  })

  it('refuses to replace the Clerk adapters in production', () => {
    const before = process.env.NODE_ENV
    vi.stubEnv('NODE_ENV', 'production')
    try {
      expect(() => installSessionDepsForTests(fakes(null, null).deps)).toThrow('cannot be replaced in production')
    } finally {
      vi.unstubAllEnvs()
      expect(process.env.NODE_ENV).toBe(before)
    }
  })

  it('the unit under test never imports Better Auth (the legacy session lives in the test setup only)', async () => {
    const { readFileSync } = await import('node:fs')
    for (const file of ['src/server/session-user.ts', 'src/server/clerk-identity.ts']) expect(readFileSync(file, 'utf8')).not.toMatch(/better-auth|from '\.\.\/auth'/)
  })
})
