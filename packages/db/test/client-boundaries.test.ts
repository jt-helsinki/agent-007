// Mutation-testing additions (task C10): the lazy shared client and the DATABASE_URL rule.
import { sql } from 'drizzle-orm'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { databaseUrl, getDb } from '../src/client.ts'

describe('databaseUrl', () => {
  it('returns DATABASE_URL, and says how to fix a missing one', () => {
    const saved = process.env.DATABASE_URL
    try {
      process.env.DATABASE_URL = 'postgres://u:p@localhost:5433/x'
      expect(databaseUrl()).toBe('postgres://u:p@localhost:5433/x')
      for (const empty of [undefined, '']) {
        if (empty === undefined) delete process.env.DATABASE_URL
        else process.env.DATABASE_URL = empty
        expect(() => databaseUrl()).toThrow('DATABASE_URL is not set. Copy apps/web/.env.example to apps/web/.env and run `pnpm db:up`.')
      }
    } finally {
      if (saved === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = saved
    }
  })
})

describe('getDb', () => {
  const db = getDb({ applicationName: 'c10-client-test', max: 2 })
  const poolOf = () => (db as unknown as { $client: { end(): Promise<void>; emit(event: string, ...args: unknown[]): boolean; listenerCount(event: string): number; options: { max: number } } }).$client
  afterAll(async () => {
    await poolOf().end()
  })
  it('is one shared instance whose first call fixes the options', async () => {
    expect(getDb({ applicationName: 'other', max: 9 })).toBe(db)
    expect(getDb()).toBe(db)
    const rows = (await db.execute<{ name: string }>(sql`select current_setting('application_name') as name`)).rows
    expect(rows[0]!.name).toBe('c10-client-test')
    expect(poolOf().options.max).toBe(2)
  })
  it('logs one redacted line for an idle client error, never the message', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const pool = poolOf()
      expect(pool.listenerCount('error')).toBeGreaterThan(0)
      pool.emit('error', Object.assign(new Error('secret connection detail postgres://u:p@h/db'), { code: '57P01' }))
      pool.emit('error', new TypeError('another secret'))
      expect(spy.mock.calls).toEqual([['database pool error (57P01)'], ['database pool error (TypeError)']])
    } finally {
      spy.mockRestore()
    }
  })
})
