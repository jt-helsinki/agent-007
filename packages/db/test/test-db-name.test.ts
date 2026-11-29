import { Pool } from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import {
  assertTestDatabaseUrl, databaseUrlFor, dropTestDatabase, prepareTestDatabase, testAppRoleUrl, testDatabaseName, testEmptyDatabaseName,
  truncateAllPublicTables,
} from '../src/testing.ts'

const ownerUrl = process.env.DATABASE_URL!

describe('test database name (MARKETPLACE_TEST_DB)', () => {
  it('defaults to marketplace_test with a marketplace_test_empty scratch database', () => {
    expect(testDatabaseName({})).toBe('marketplace_test')
    expect(testDatabaseName({ MARKETPLACE_TEST_DB: '' })).toBe('marketplace_test')
    expect(testEmptyDatabaseName({})).toBe('marketplace_test_empty')
  })

  it('accepts a lowercase alphanumeric suffix and derives <name>_empty', () => {
    expect(testDatabaseName({ MARKETPLACE_TEST_DB: 'marketplace_test_i07' })).toBe('marketplace_test_i07')
    expect(testEmptyDatabaseName({ MARKETPLACE_TEST_DB: 'marketplace_test_i07' })).toBe('marketplace_test_i07_empty')
    expect(testDatabaseName({ MARKETPLACE_TEST_DB: `marketplace_test_${'a'.repeat(24)}` })).toContain('aaaa')
  })

  it.each([
    'marketplace_dev', 'marketplace', 'marketplace_test;drop', 'marketplace_test_', 'marketplace_test_A1', 'marketplace_test_a_b',
    `marketplace_test_${'a'.repeat(25)}`, 'marketplace_test_empty', 'xmarketplace_test', 'marketplace_test ', 'postgres', 'marketplace_test_a"b',
  ])('refuses %j', (name) => {
    expect(() => testDatabaseName({ MARKETPLACE_TEST_DB: name })).toThrow(/Invalid MARKETPLACE_TEST_DB/)
  })

  it('assertTestDatabaseUrl follows the resolved name and still refuses other databases and remote hosts', () => {
    const name = testDatabaseName()
    expect(() => assertTestDatabaseUrl(databaseUrlFor(ownerUrl, name))).not.toThrow()
    expect(() => assertTestDatabaseUrl(databaseUrlFor(ownerUrl, 'marketplace_dev'))).toThrow(/Refusing/)
    expect(() => assertTestDatabaseUrl(`postgres://u:p@db.example.com:5432/${name}`)).toThrow(/Refusing/)
    expect(() => assertTestDatabaseUrl(databaseUrlFor(ownerUrl, 'marketplace_test_other_x'), name)).toThrow(/Refusing/)
  })

  it('dropTestDatabase refuses the default without allowDefault, bad names and remote hosts', async () => {
    await expect(dropTestDatabase(ownerUrl, 'marketplace_test')).rejects.toThrow(/without --default/)
    await expect(dropTestDatabase(ownerUrl, 'marketplace_dev', true)).rejects.toThrow(/Invalid/)
    await expect(dropTestDatabase('postgres://u:p@db.example.com:5432/postgres', 'marketplace_test_zz')).rejects.toThrow(/non-local/)
  })
})

describe('two test databases coexist on one cluster', () => {
  const names = ['marketplace_test_coexa', 'marketplace_test_coexb']
  const saved = process.env.MARKETPLACE_TEST_DB
  afterAll(async () => {
    if (saved === undefined) delete process.env.MARKETPLACE_TEST_DB
    else process.env.MARKETPLACE_TEST_DB = saved
    for (const n of names) await dropTestDatabase(ownerUrl, n)
  })

  it('prepares both (ensureAppRole included), keeps rows separate and truncates only its own', async () => {
    const pools: Pool[] = []
    try {
      for (const name of names) {
        process.env.MARKETPLACE_TEST_DB = name
        const url = databaseUrlFor(ownerUrl, name)
        await prepareTestDatabase(url)
        const pool = new Pool({ connectionString: url, max: 2 })
        pools.push(pool)
        // the shared role is granted per database: it can connect and read here
        const app = new Pool({ connectionString: testAppRoleUrl(url), max: 1 })
        try {
          expect((await app.query('select current_database() as d')).rows[0].d).toBe(name)
        } finally {
          await app.end()
        }
      }
      // a marker row in each database, then truncating one must not touch the other
      for (const [i, pool] of pools.entries()) {
        await pool.query(`insert into "user" (id, name, email, email_verified, created_at, updated_at) values (gen_random_uuid(), 'x', $1, false, now(), now())`, [`coex${i}@example.test`])
      }
      const [a, b] = pools as [Pool, Pool]
      process.env.MARKETPLACE_TEST_DB = names[0]
      await truncateAllPublicTables(a)
      expect((await a.query('select count(*)::int as n from "user"')).rows[0].n).toBe(0)
      expect((await b.query('select count(*)::int as n from "user"')).rows[0].n).toBe(1)
      // the guard follows the active name: truncating b while a is active is refused
      await expect(truncateAllPublicTables(b)).rejects.toThrow(/Refusing/)
    } finally {
      for (const p of pools) await p.end()
    }
  })
})
