import { Pool } from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { ensureAppRole } from '../src/app-role.ts'
import {
  applyPerWorkerTestDatabase, assertTestDatabaseUrl, databaseUrlFor, dropStrayTestObjects, dropTestDatabase, prepareTestDatabase, TEST_APP_PASSWORD, testAppRoleName, testAppRoleUrl, testDatabaseName, testEmptyDatabaseName,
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

  it('gives each Stryker test runner its own database only when asked (task C10)', () => {
    const run = (extra: Record<string, string>) => {
      const env: Record<string, string | undefined> = { STRYKER_MUTATOR_WORKER: '3', ...extra }
      return { name: applyPerWorkerTestDatabase(env), env }
    }
    expect(run({}).name).toBe('marketplace_test')
    expect(run({ MARKETPLACE_TEST_DB: 'marketplace_test_c10' }).name).toBe('marketplace_test_c10')
    expect(run({ MARKETPLACE_TEST_DB_PER_WORKER: '1' }).name).toBe('marketplace_test_w3')
    const { name, env } = run({ MARKETPLACE_TEST_DB_PER_WORKER: '1', MARKETPLACE_TEST_DB: 'marketplace_test_c10' })
    expect(name).toBe('marketplace_test_c10w3')
    // The environment now carries the final name and the opt-in is consumed, so a child process or a second call does not add another suffix.
    expect(env.MARKETPLACE_TEST_DB).toBe('marketplace_test_c10w3')
    expect(env.MARKETPLACE_TEST_DB_PER_WORKER).toBeUndefined()
    expect(applyPerWorkerTestDatabase(env)).toBe('marketplace_test_c10w3')
    expect(testEmptyDatabaseName(env)).toBe('marketplace_test_c10w3_empty')
    expect(testAppRoleName(env)).toBe('marketplace_app_test_c10w3')
    expect(applyPerWorkerTestDatabase({ MARKETPLACE_TEST_DB_PER_WORKER: '1' })).toBe('marketplace_test') // no Stryker worker: unchanged
    for (const bad of ['', 'x', '1e3', '-1', '12345', '1;drop']) {
      expect(applyPerWorkerTestDatabase({ MARKETPLACE_TEST_DB_PER_WORKER: '1', STRYKER_MUTATOR_WORKER: bad })).toBe('marketplace_test')
    }
    // The suffix must still fit the 24 character limit of the name pattern.
    expect(() => applyPerWorkerTestDatabase({ MARKETPLACE_TEST_DB_PER_WORKER: '1', STRYKER_MUTATOR_WORKER: '1', MARKETPLACE_TEST_DB: `marketplace_test_${'a'.repeat(24)}` })).toThrow(/Invalid MARKETPLACE_TEST_DB/)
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
  }, 90_000) // two full migrations; the default 20 s timed out on a loaded machine (task C10)
})

describe('test role hygiene', () => {
  const admin = () => new Pool({ connectionString: databaseUrlFor(ownerUrl, 'postgres'), max: 1 })
  const roleExists = async (pool: Pool, name: string) => (await pool.query('select 1 from pg_roles where rolname = $1', [name])).rowCount === 1

  it('the role name follows the database', () => {
    expect(testAppRoleName({})).toBe('marketplace_app_test')
    expect(testAppRoleName({ MARKETPLACE_TEST_DB: 'marketplace_test_zz1' })).toBe('marketplace_app_test_zz1')
  })

  it('dropTestDatabase drops the per-database role, keeps the default role and reports it', async () => {
    const saved = process.env.MARKETPLACE_TEST_DB
    const pool = admin()
    try {
      process.env.MARKETPLACE_TEST_DB = 'marketplace_test_zz1'
      await prepareTestDatabase(databaseUrlFor(ownerUrl, 'marketplace_test_zz1'))
      expect(await roleExists(pool, 'marketplace_app_test_zz1')).toBe(true)
      const defaultBefore = await roleExists(pool, 'marketplace_app_test')
      expect(await dropTestDatabase(ownerUrl, 'marketplace_test_zz1')).toEqual({ roleDropped: true })
      expect(await roleExists(pool, 'marketplace_app_test_zz1')).toBe(false)
      expect(await roleExists(pool, 'marketplace_app_test')).toBe(defaultBefore)
    } finally {
      if (saved === undefined) delete process.env.MARKETPLACE_TEST_DB
      else process.env.MARKETPLACE_TEST_DB = saved
      await dropTestDatabase(ownerUrl, 'marketplace_test_zz1')
      await pool.end()
    }
  })

  it('dropTestDatabase says so when the role cannot be dropped (it still has a privilege in another database)', async () => {
    const pool = admin()
    const here = testDatabaseName()
    try {
      await pool.query(`create role marketplace_app_test_zz2 nologin`)
      await pool.query(`grant connect on database "${here}" to marketplace_app_test_zz2`)
      expect(await dropTestDatabase(ownerUrl, 'marketplace_test_zz2')).toEqual({ roleDropped: false })
      expect(await roleExists(pool, 'marketplace_app_test_zz2')).toBe(true)
    } finally {
      await pool.query(`revoke connect on database "${here}" from marketplace_app_test_zz2`)
      await pool.query(`drop role if exists marketplace_app_test_zz2`)
      await pool.end()
    }
  })

  it('dropStrayTestObjects drops leaked marketplace_app_limit_* roles and their policies, keeps a live one and a decoy policy', async () => {
    const pool = new Pool({ connectionString: databaseUrlFor(ownerUrl, testDatabaseName()), max: 2 })
    const dead = 'marketplace_app_limit_999999999_zz'
    const live = `marketplace_app_limit_${process.pid}_zz`
    const policies = async () => (await pool.query(`select policyname from pg_policies where schemaname = 'graphile_worker'`)).rows.map((r) => r.policyname as string)
    try {
      await ensureAppRole(pool, TEST_APP_PASSWORD, dead)
      await ensureAppRole(pool, TEST_APP_PASSWORD, live)
      await pool.query(`create policy marketplace_app_access on graphile_worker._private_jobs for select to public using (true)`)
      expect(await policies()).toEqual(expect.arrayContaining([`${dead}_access`, `${live}_access`, 'marketplace_app_access']))
      await dropStrayTestObjects(pool)
      expect(await roleExists(pool, dead)).toBe(false)
      expect(await policies()).not.toContain(`${dead}_access`)
      expect(await roleExists(pool, live)).toBe(true) // a concurrent run's role (its process is alive)
      expect(await policies()).toEqual(expect.arrayContaining([`${live}_access`, 'marketplace_app_access']))
    } finally {
      await pool.query(`drop policy if exists marketplace_app_access on graphile_worker._private_jobs`)
      for (const role of [dead, live]) {
        await pool.query(`drop policy if exists "${role}_access" on graphile_worker._private_jobs`)
        if (await roleExists(pool, role)) {
          await pool.query(`drop owned by "${role}"`)
          await pool.query(`drop role "${role}"`)
        }
      }
      await pool.end()
    }
  })
})
