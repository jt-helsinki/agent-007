import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb, schema } from '@marketplace/db'
import { resolveWorkspace } from '../src/server/workspace'
import { resetAll, restoreSingleWorkspace } from './product-test-helpers'

const db = getDb()
beforeEach(resetAll)
afterAll(restoreSingleWorkspace)

/** A user row with no workspace and no membership (what a user from before workspaces looks like). */
const bareUser = async () => (await db.insert(schema.user).values({ name: 'Owner', email: 'owner@example.com' }).returning({ id: schema.user.id }))[0]!

const count = async (table: string) => ((await db.execute(sql.raw(`select count(*)::int as n from ${table}`))).rows[0] as { n: number }).n

describe('resolveWorkspace (the core of requireWorkspace)', () => {
  it('creates the workspace and the owner membership lazily for an owner that has none, and is idempotent (also concurrently)', async () => {
    const user = await bareUser()
    expect(await count('workspaces')).toBe(0)
    const results = await Promise.all(Array.from({ length: 5 }, () => resolveWorkspace(db, user.id)))
    expect(new Set(results.map((r) => r.id)).size).toBe(1)
    expect(results[0]).toMatchObject({ name: 'Marketplace', defaultCurrency: null })
    expect(await count('workspaces')).toBe(1)
    expect(await count('memberships')).toBe(1)
    expect((await db.execute(sql`select role from memberships`)).rows).toEqual([{ role: 'owner' }])
    expect((await resolveWorkspace(db, user.id)).id).toBe(results[0]!.id)
  })

  it('resolves from the membership (the id never comes from the caller) and keeps an existing workspace', async () => {
    const user = await bareUser()
    const first = await resolveWorkspace(db, user.id)
    await db.execute(sql`update workspaces set name = 'Renamed', default_currency = 'EUR'`)
    expect(await resolveWorkspace(db, user.id)).toEqual({ id: first.id, name: 'Renamed', defaultCurrency: 'EUR', timezone: null })
  })

  it('adopts a workspace that exists without an owner membership (a half-finished setup) instead of creating a second one', async () => {
    const user = await bareUser()
    await db.execute(sql`insert into workspaces (name) values ('Existing')`)
    const ws = await resolveWorkspace(db, user.id)
    expect(ws.name).toBe('Existing')
    expect(await count('workspaces')).toBe(1)
  })
})
