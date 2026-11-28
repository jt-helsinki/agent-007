import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb } from '@marketplace/db'
import { ensureWorkspaceAfterSetup, resolveWorkspace } from '../src/server/workspace'
import { bootstrapAuth, owner } from './auth-test-helpers'
import { resetAll, restoreSingleWorkspace } from './product-test-helpers'

const db = getDb()
beforeEach(resetAll)
afterAll(restoreSingleWorkspace)

const count = async (table: string) => ((await db.execute(sql.raw(`select count(*)::int as n from ${table}`))).rows[0] as { n: number }).n

describe('resolveWorkspace (the core of requireWorkspace)', () => {
  it('creates the workspace and the owner membership lazily for an owner that has none, and is idempotent (also concurrently)', async () => {
    const { user } = await bootstrapAuth.api.signUpEmail({ body: owner })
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
    const { user } = await bootstrapAuth.api.signUpEmail({ body: owner })
    const first = await resolveWorkspace(db, user.id)
    await db.execute(sql`update workspaces set name = 'Renamed', default_currency = 'EUR'`)
    expect(await resolveWorkspace(db, user.id)).toEqual({ id: first.id, name: 'Renamed', defaultCurrency: 'EUR', timezone: null })
  })

  it('adopts a workspace that exists without an owner membership (a half-finished setup) instead of creating a second one', async () => {
    const { user } = await bootstrapAuth.api.signUpEmail({ body: owner })
    await db.execute(sql`insert into workspaces (name) values ('Existing')`)
    const ws = await resolveWorkspace(db, user.id)
    expect(ws.name).toBe('Existing')
    expect(await count('workspaces')).toBe(1)
  })
})

describe('ensureWorkspaceAfterSetup (the workspace step of setupOwner)', () => {
  it('swallows a failure after the user exists, logs only the redacted name and code, and requireWorkspace repairs it later', async () => {
    const { user } = await bootstrapAuth.api.signUpEmail({ body: owner })
    const lines: string[] = []
    const failing = async () => { throw Object.assign(new Error('connect ECONNREFUSED postgres://u:SECRETPW@db/x'), { code: '57P01' }) }
    const ok = await ensureWorkspaceAfterSetup(db, user.id, failing as never, (l) => lines.push(l))
    expect(ok).toBe(false)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('code=57P01')
    expect(lines.join('')).not.toMatch(/SECRETPW|postgres:\/\//)
    expect(await count('workspaces')).toBe(0)
    expect((await resolveWorkspace(db, user.id)).name).toBe('Marketplace') // the lazy repair
    expect(await ensureWorkspaceAfterSetup(db, user.id)).toBe(true)
  })
})
