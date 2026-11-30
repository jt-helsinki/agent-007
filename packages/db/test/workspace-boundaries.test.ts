// Mutation-testing additions (task C10): workspace lookup and the idempotent owner bootstrap.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ensureWorkspaceForOwner, findWorkspaceForUser, schema as s } from '../src/index.ts'
import { newUser, openDb, resetTables, restoreSingleWorkspace } from './helpers.ts'

const { db, pool, close } = openDb()
beforeAll(() => restoreSingleWorkspace(pool))
afterAll(async () => {
  await resetTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
beforeEach(() => resetTables(pool))

describe('findWorkspaceForUser', () => {
  it('is null for a user without a membership and for an unknown id', async () => {
    const user = await newUser(db)
    expect(await findWorkspaceForUser(db, user.id)).toBeNull()
    expect(await findWorkspaceForUser(db, '00000000-0000-4000-8000-000000000000')).toBeNull()
  })
  it('returns exactly the id, name, currency and time zone of the workspace the user belongs to', async () => {
    const user = await newUser(db)
    const [ws] = await db.insert(s.workspaces).values({ name: 'Shop', defaultCurrency: 'EUR', timezone: 'Europe/Helsinki' }).returning()
    await db.insert(s.memberships).values({ workspaceId: ws!.id, userId: user.id, role: 'owner' })
    expect(await findWorkspaceForUser(db, user.id)).toEqual({ id: ws!.id, name: 'Shop', defaultCurrency: 'EUR', timezone: 'Europe/Helsinki' })
  })
})

describe('ensureWorkspaceForOwner', () => {
  it('creates the single workspace named Marketplace with the user as owner, and returns it', async () => {
    const user = await newUser(db)
    const info = await ensureWorkspaceForOwner(db, user.id)
    expect(info).toMatchObject({ name: 'Marketplace' })
    expect(Object.keys(info).sort()).toEqual(['defaultCurrency', 'id', 'name', 'timezone'])
    expect((await pool.query('select workspace_id, user_id, role from memberships')).rows).toEqual([{ workspace_id: info.id, user_id: user.id, role: 'owner' }])
  })
  it('is idempotent: a second call returns the same workspace and adds nothing', async () => {
    const user = await newUser(db)
    const first = await ensureWorkspaceForOwner(db, user.id)
    const second = await ensureWorkspaceForOwner(db, user.id)
    expect(second).toEqual(first)
    expect((await pool.query('select count(*)::int as n from workspaces')).rows[0].n).toBe(1)
    expect((await pool.query('select count(*)::int as n from memberships')).rows[0].n).toBe(1)
  })
  it('reuses an existing workspace that has no owner yet, keeping its settings', async () => {
    const user = await newUser(db)
    const [ws] = await db.insert(s.workspaces).values({ name: 'Existing', defaultCurrency: 'USD' }).returning()
    const info = await ensureWorkspaceForOwner(db, user.id)
    expect(info).toEqual({ id: ws!.id, name: 'Existing', defaultCurrency: 'USD', timezone: null })
    expect((await pool.query('select count(*)::int as n from workspaces')).rows[0].n).toBe(1)
    expect((await pool.query('select role from memberships where user_id = $1', [user.id])).rows).toEqual([{ role: 'owner' }])
  })
  it('refuses to give a second user the owner role of a workspace that already has one', async () => {
    const owner = await newUser(db)
    const info = await ensureWorkspaceForOwner(db, owner.id)
    // user_single_owner allows one user row, so the second user is made in a way the index permits for this check only.
    await pool.query('drop index if exists user_single_owner')
    try {
      const other = await newUser(db)
      await expect(ensureWorkspaceForOwner(db, other.id)).rejects.toThrow('workspace already has a different owner')
      expect((await pool.query('select user_id from memberships')).rows).toEqual([{ user_id: owner.id }])
      expect(await findWorkspaceForUser(db, owner.id)).toEqual(info)
      expect(await findWorkspaceForUser(db, other.id)).toBeNull()
    } finally {
      await resetTables(pool)
      await pool.query('create unique index if not exists user_single_owner on "user" ((true))')
    }
  })
})
