// Task H12 (decision #158): the local mirror of a Clerk user, against real PostgreSQL.
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { ClerkMirrorError, mirrorClerkUser, normaliseEmail } from '../src/index.ts'
import { openDb, resetTables } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(async () => {
  await resetTables(pool)
  await close()
})
beforeEach(() => resetTables(pool))

const id = (n: number) => `user_2abcdefgh${String(n).padStart(4, '0')}`
const who = (n: number, over: Record<string, string | null | undefined> = {}) => ({ clerkUserId: id(n), email: `person${n}@example.test`, name: `Person ${n}`, ...over })
const rows = async () => (await pool.query(`select u.id, u.email, u.name, u.email_verified, u.clerk_user_id, m.role from "user" u left join memberships m on m.user_id = u.id order by u.created_at, u.email`)).rows as Array<{ id: string; email: string; name: string; email_verified: boolean; clerk_user_id: string | null; role: string | null }>
const count = async (table: string) => (await pool.query(`select count(*)::int n from ${table}`)).rows[0].n as number
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof ClerkMirrorError ? e.code : `other:${String(e)}`))

describe('mirrorClerkUser: the first person and everyone after', () => {
  it('creates the user, the single workspace and an OWNER membership for the first person', async () => {
    const u = await mirrorClerkUser(db, who(1))
    expect(u).toEqual({ id: expect.any(String), email: 'person1@example.test' })
    expect(await rows()).toEqual([{ id: u.id, email: 'person1@example.test', name: 'Person 1', email_verified: true, clerk_user_id: id(1), role: 'owner' }])
    expect(await count('workspaces')).toBe(1)
  })

  it('adds every later person to the SAME workspace as an operator, never a second owner or workspace', async () => {
    const a = await mirrorClerkUser(db, who(1))
    const b = await mirrorClerkUser(db, who(2))
    const c = await mirrorClerkUser(db, who(3))
    expect(new Set([a.id, b.id, c.id]).size).toBe(3)
    expect((await rows()).map((r) => [r.clerk_user_id, r.role])).toEqual([[id(1), 'owner'], [id(2), 'operator'], [id(3), 'operator']])
    expect(await count('workspaces')).toBe(1)
    expect((await pool.query(`select count(distinct workspace_id)::int n from memberships`)).rows[0].n).toBe(1)
  })

  it('is idempotent: the same Clerk user again gives the same row, one membership, no change', async () => {
    const first = await mirrorClerkUser(db, who(1))
    const again = await mirrorClerkUser(db, who(1))
    expect(again).toEqual(first)
    expect(await count('"user"')).toBe(1)
    expect(await count('memberships')).toBe(1)
  })

  it('uses an existing empty workspace and a workspace that already has an owner', async () => {
    const ws = (await pool.query(`insert into workspaces (name) values ('Existing') returning id`)).rows[0].id as string
    await mirrorClerkUser(db, who(1))
    expect((await pool.query(`select workspace_id, role from memberships`)).rows).toEqual([{ workspace_id: ws, role: 'owner' }])
    await mirrorClerkUser(db, who(2))
    expect((await pool.query(`select count(*)::int n from workspaces`)).rows[0].n).toBe(1)
  })

  it('serialises concurrent first sign-ins: exactly one owner, no duplicates, no error', async () => {
    const results = await Promise.all([1, 2, 3, 4, 5, 1, 2, 3].map((n) => mirrorClerkUser(db, who(n))))
    expect(results).toHaveLength(8)
    expect(await count('"user"')).toBe(5)
    expect(await count('workspaces')).toBe(1)
    expect((await pool.query(`select count(*)::int n from memberships where role = 'owner'`)).rows[0].n).toBe(1)
    expect((await pool.query(`select count(*)::int n from memberships where role = 'operator'`)).rows[0].n).toBe(4)
  })
})

describe('mirrorClerkUser: linking, e-mail addresses and names', () => {
  it('links an existing user without a Clerk id (the owner from before Clerk) by verified address, case-insensitively, and keeps its id and role', async () => {
    const old = (await pool.query(`insert into "user" (name, email) values ('Old Owner', 'owner@example.test') returning id`)).rows[0].id as string
    const ws = (await pool.query(`insert into workspaces (name) values ('Marketplace') returning id`)).rows[0].id as string
    await pool.query(`insert into memberships (workspace_id, user_id, role) values ($1, $2, 'owner')`, [ws, old])
    const u = await mirrorClerkUser(db, who(7, { email: 'Owner@Example.TEST' }))
    expect(u).toEqual({ id: old, email: 'owner@example.test' })
    expect(await rows()).toEqual([{ id: old, email: 'owner@example.test', name: 'Old Owner', email_verified: false, clerk_user_id: id(7), role: 'owner' }])
  })

  it('refuses an address that already belongs to a DIFFERENT Clerk user, and writes nothing', async () => {
    await mirrorClerkUser(db, who(1, { email: 'shared@example.test' }))
    expect(await code(mirrorClerkUser(db, who(2, { email: 'SHARED@example.test' })))).toBe('email_in_use')
    expect(await count('"user"')).toBe(1)
    expect(await count('memberships')).toBe(1)
  })

  it('follows a changed Clerk address, but keeps the old one when another user already has the new one', async () => {
    const u = await mirrorClerkUser(db, who(1))
    await mirrorClerkUser(db, who(1, { email: 'moved@example.test' }))
    expect((await rows())[0]!.email).toBe('moved@example.test')
    await mirrorClerkUser(db, who(2, { email: 'taken@example.test' }))
    const kept = await mirrorClerkUser(db, who(1, { email: 'TAKEN@example.test' }))
    expect(kept).toEqual({ id: u.id, email: 'moved@example.test' })
  })

  it('stores the address lower-cased and trimmed, and marks it verified', async () => {
    await mirrorClerkUser(db, who(1, { email: '  Mixed.Case@Example.TEST ' }))
    expect(await rows()).toMatchObject([{ email: 'mixed.case@example.test', email_verified: true }])
    expect(normaliseEmail(' A@B.C ')).toBe('a@b.c')
  })

  it('names the user from Clerk, else from the part of the address before @, and caps the length', async () => {
    await mirrorClerkUser(db, who(1, { name: '  Real Name  ' }))
    await mirrorClerkUser(db, who(2, { name: '   ', email: 'fallback.name@example.test' }))
    await mirrorClerkUser(db, who(3, { name: null, email: 'nullname@example.test' }))
    await mirrorClerkUser(db, who(4, { name: 'x'.repeat(150) }))
    await mirrorClerkUser(db, who(5, { name: '', email: `${'y'.repeat(150)}@example.test` })) // the fallback is capped too
    expect((await rows()).map((r) => r.name)).toEqual(['Real Name', 'fallback.name', 'nullname', 'x'.repeat(100), 'y'.repeat(100)])
  })
})

describe('mirrorClerkUser: refuses an identity it cannot trust, and writes nothing', () => {
  it.each([
    ['an empty Clerk id', { clerkUserId: '' }],
    ['a Clerk id that is not user_...', { clerkUserId: 'org_2abcdefgh0001' }],
    ['a Clerk id that is too short', { clerkUserId: 'user_abc' }],
    ['a Clerk id with a bad character', { clerkUserId: 'user_2abcdefgh-001' }],
    ['an empty address', { email: '' }],
    ['an address without @', { email: 'nobody.example.test' }],
    ['an address with a space', { email: 'no body@example.test' }],
    ['an address over 254 characters', { email: `${'a'.repeat(250)}@x.test` }],
  ])('%s', async (_name, over) => {
    expect(await code(mirrorClerkUser(db, who(1, over)))).toBe('invalid_identity')
    expect(await count('"user"')).toBe(0)
    expect(await count('workspaces')).toBe(0)
  })

  it('accepts an address of exactly 254 characters', async () => {
    const local = 'a'.repeat(254 - '@x.test'.length)
    await expect(mirrorClerkUser(db, who(1, { email: `${local}@x.test` }))).resolves.toBeTruthy()
  })

  it('puts no address and no Clerk id in an error message, and names its class', async () => {
    const e = await mirrorClerkUser(db, who(1, { email: 'secret.person@example.test', clerkUserId: 'bad' })).catch((x: Error) => x)
    expect(String((e as Error).message)).toBe('invalid_identity')
    expect(e).toBeInstanceOf(ClerkMirrorError)
    expect((e as Error).name).toBe('ClerkMirrorError')
    expect((e as ClerkMirrorError).code).toBe('invalid_identity')
  })
})
