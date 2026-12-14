import { spawnSync } from 'node:child_process'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { assertValidAppPassword, buildScramVerifier, ensureAppRole, roleStatement } from '../src/app-role.ts'
import { TEST_APP_PASSWORD, TEST_APP_ROLE, testDatabaseName, testAppRoleUrl } from '../src/testing.ts'
import { expectDbError, openDb, resetTables } from './helpers.ts'

const owner = openDb()
const appUrl = testAppRoleUrl(process.env.DATABASE_URL!)
let app: Pool

beforeAll(() => {
  app = new Pool({ connectionString: appUrl })
})
afterAll(async () => {
  await app.end()
  await owner.close()
})
beforeEach(() => resetTables(owner.pool))

const DENIED = { code: '42501' } as const // insufficient_privilege
const ws = async () => (await app.query(`insert into workspaces (name) values ('app role ws') returning id`)).rows[0].id as string
const tableExists = async (name: string) => (await owner.pool.query('select to_regclass($1) as t', [`public.${name}`])).rows[0].t !== null

describe('the least-privilege app role', () => {
  it('can do DML on the business tables (select, insert, update, delete)', async () => {
    const id = await ws()
    await app.query(`insert into products (workspace_id, sku, original_title, currency, on_hand) values ($1, 'A1', 'Lamp', 'EUR', 3)`, [id])
    await app.query(`update products set title = 'Lamp 2', version = version + 1 where sku = 'A1'`)
    expect((await app.query(`select title, version from products where sku = 'A1'`)).rows[0]).toEqual({ title: 'Lamp 2', version: 2 })
    await app.query(`delete from products where sku = 'A1'`)
    expect((await app.query('select count(*)::int as n from products')).rows[0].n).toBe(0)
  })

  it('is refused a plain UPDATE of products.on_hand or reserved (products_stock_guard), but not other columns', async () => {
    const id = await ws()
    await app.query(`insert into products (workspace_id, sku, original_title, currency, on_hand) values ($1, 'G1', 'Lamp', 'EUR', 3)`, [id])
    await expectDbError(app.query(`update products set on_hand = 2 where sku = 'G1'`), { code: '23001', message: /inventory ledger/ })
    await expectDbError(app.query(`update products set reserved = 1 where sku = 'G1'`), { code: '23001', message: /inventory ledger/ })
    await expect(app.query(`update products set status = 'LISTED', location = 'shelf' where sku = 'G1'`)).resolves.toBeDefined()
    expect((await app.query(`select on_hand from products where sku = 'G1'`)).rows[0].on_hand).toBe(3)
  })

  it('can read and write the user (Clerk mirror) table', async () => {
    await app.query(`insert into "user" (name, email) values ('Owner', 'owner@example.test')`)
    expect((await app.query('select count(*)::int as n from "user"')).rows[0].n).toBe(1)
  })

  it('is still bound by the ledger trigger (cannot edit or delete a movement, and cannot disable the trigger)', async () => {
    const id = await ws()
    const p = (await app.query(`insert into products (workspace_id, sku, original_title, currency) values ($1, 'L1', 'x', 'EUR') returning id`, [id])).rows[0].id
    await app.query(`insert into inventory_movements (workspace_id, product_id, on_hand_delta, reason, idempotency_key) values ($1, $2, 1, 'initial_stock', 'k1')`, [id, p])
    await expectDbError(app.query(`update inventory_movements set on_hand_delta = 5`), { code: '23001', message: /append-only/ })
    await expectDbError(app.query(`delete from inventory_movements`), { code: '23001', message: /append-only/ })
    await expectDbError(app.query(`alter table inventory_movements disable trigger inventory_movements_immutable`), DENIED)
    await expectDbError(app.query(`drop trigger inventory_movements_immutable on inventory_movements`), DENIED)
  })

  it('is refused DDL: create table, alter table, drop table, create index, create schema, create function', async () => {
    await expectDbError(app.query('create table app_made (id int)'), DENIED)
    await expectDbError(app.query('alter table products add column evil text'), DENIED)
    await expectDbError(app.query('alter table products drop column sku'), DENIED)
    await expectDbError(app.query('drop table products'), DENIED)
    await expectDbError(app.query('drop table "user" cascade'), DENIED)
    await expectDbError(app.query('create index evil_idx on products (sku)'), DENIED)
    await expectDbError(app.query('create schema evil'), DENIED)
    await expectDbError(app.query('create function evil() returns int language sql as $$ select 1 $$'), DENIED)
    await expectDbError(app.query('create view evil_view as select 1'), DENIED)
    expect(await tableExists('products')).toBe(true)
    expect(await tableExists('app_made')).toBe(false)
  })

  it('is refused TRUNCATE (on any table, including the ledger)', async () => {
    await expectDbError(app.query('truncate products'), DENIED)
    await expectDbError(app.query('truncate inventory_movements'), DENIED)
    await expectDbError(app.query('truncate "user" cascade'), DENIED)
  })

  it('cannot reach migration bookkeeping, become the owner or change roles and grants', async () => {
    await expectDbError(app.query('select * from drizzle.__drizzle_migrations'), DENIED)
    const ownerName = (await owner.pool.query('select current_user as u')).rows[0].u as string
    await expectDbError(app.query(`set role "${ownerName}"`), DENIED)
    await expectDbError(app.query('create role evil superuser'), DENIED)
    await expectDbError(app.query(`alter table products owner to ${TEST_APP_ROLE}`), DENIED)
  })

  it('cannot bypass the triggers or write migration bookkeeping', async () => {
    await expectDbError(app.query(`set session_replication_role = replica`), DENIED)
    await expectDbError(app.query(`insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', 1)`), DENIED)
    await expectDbError(app.query(`create table drizzle.evil (id int)`), DENIED)
  })

  it('is refused editing or deleting append-only and immutable data through the triggers', async () => {
    const id = await ws()
    const p = (await app.query(`insert into products (workspace_id, sku, original_title, currency) values ($1, 'T1', 'x', 'EUR') returning id`, [id])).rows[0].id
    const acct = (await app.query(`insert into marketplace_accounts (workspace_id, provider_key, display_name, external_account_id) values ($1, 'mock', 'm', 'a1') returning id`, [id])).rows[0].id
    const listing = (await app.query(`insert into listings (workspace_id, product_id, account_id) values ($1, $2, $3) returning id`, [id, p, acct])).rows[0].id
    await app.query(`insert into audit_logs (workspace_id, actor_type, action, target_type) values ($1, 'system', 'a', 't')`, [id])
    await app.query(`insert into listing_revisions (workspace_id, listing_id, revision_number, product_version, payload, schema_version, payload_hash)
      values ($1, $2, 1, 1, '{}', 1, repeat('a', 64))`, [id, listing])
    await app.query(`insert into product_images (workspace_id, product_id, storage_key, sha256, mime, bytes) values ($1, $2, 'k', repeat('b', 64), 'image/png', 1)`, [id, p])
    await app.query(`insert into financial_entries (workspace_id, account_id, entry_type, currency, amount_minor, effective_at, source) values ($1, $2, 'fee', 'EUR', -1, now(), 's')`, [id, acct])
    await expectDbError(app.query(`update audit_logs set action = 'b'`), { code: '23001', message: /append-only/ })
    await expectDbError(app.query(`delete from audit_logs`), { code: '23001', message: /append-only/ })
    await expectDbError(app.query(`update financial_entries set amount_minor = 0`), { code: '23001', message: /append-only/ })
    await expectDbError(app.query(`delete from financial_entries`), { code: '23001', message: /append-only/ })
    await expectDbError(app.query(`update listing_revisions set payload = '{"x":1}'`), { code: '23001', message: /payload is immutable/ })
    await expectDbError(app.query(`delete from listing_revisions`), { code: '23001', message: /append-only/ })
    await expectDbError(app.query(`update product_images set storage_key = 'other'`), { code: '23001', message: /storage_key is immutable/ })
    await expectDbError(app.query(`update product_images set product_id = product_id, sha256 = repeat('c', 64)`), { code: '23001', message: /sha256 is immutable/ })
    await expectDbError(app.query(`alter table financial_entries disable trigger financial_entries_immutable`), DENIED)
    await app.query(`update product_images set is_primary = true`) // mutable columns stay mutable
  })

  it('has the attributes of a plain login role, owns nothing and belongs to no other role', async () => {
    const { rows } = await owner.pool.query(
      `select rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls from pg_roles where rolname = $1`,
      [TEST_APP_ROLE],
    )
    expect(rows[0]).toEqual({ rolsuper: false, rolinherit: false, rolcreaterole: false, rolcreatedb: false, rolcanlogin: true, rolreplication: false, rolbypassrls: false })
    const members = await owner.pool.query(`select 1 from pg_auth_members m join pg_roles u on u.oid = m.member where u.rolname = $1`, [TEST_APP_ROLE])
    expect(members.rowCount).toBe(0)
    const owned = await owner.pool.query(`select 1 from pg_class c join pg_roles r on r.oid = c.relowner where r.rolname = $1`, [TEST_APP_ROLE])
    expect(owned.rowCount).toBe(0)
  })

  it('has exactly SELECT, INSERT, UPDATE, DELETE on every public table, and nothing beyond that', async () => {
    const { rows } = await owner.pool.query(
      `select c.relname, p.priv, has_table_privilege($1, c.oid, p.priv) as granted
       from pg_class c cross join (values ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER')) as p(priv)
       where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'`,
      [TEST_APP_ROLE],
    )
    expect(rows.length).toBeGreaterThan(30 * 7)
    const wrong = rows.filter((r) => r.granted !== ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(r.priv))
    expect(wrong).toEqual([])
    const schema = await owner.pool.query(`select has_schema_privilege($1, 'public', 'USAGE') as u, has_schema_privilege($1, 'public', 'CREATE') as c`, [TEST_APP_ROLE])
    expect(schema.rows[0]).toEqual({ u: true, c: false })
  })

  it('also covers tables created by later migrations (default privileges), and nothing more', async () => {
    try {
      await owner.pool.query('drop table if exists zz_future_table')
      await owner.pool.query('create table zz_future_table (id int primary key)')
      await app.query('insert into zz_future_table values (1)')
      await app.query('delete from zz_future_table')
      await expectDbError(app.query('truncate zz_future_table'), DENIED)
    } finally {
      await owner.pool.query('drop table if exists zz_future_table')
    }
  })
})

describe('ensureAppRole', () => {
  it('is idempotent and rotates the password (old password stops working, new one works)', async () => {
    await ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE)
    const rotated = 'rotated-test-password-0123456789'
    try {
      await ensureAppRole(owner.pool, rotated, TEST_APP_ROLE)
      const url = new URL(appUrl)
      url.password = rotated
      const fresh = new Pool({ connectionString: url.toString() })
      await expect(fresh.query('select 1')).resolves.toBeDefined()
      await fresh.end()
      const stale = new Pool({ connectionString: appUrl })
      await expect(stale.query('select 1')).rejects.toMatchObject({ code: '28P01' })
      await stale.end()
    } finally {
      await ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE)
    }
    await expect(app.query('select 1')).resolves.toBeDefined()
  })

  it('rejects a missing, short or non-URL-safe password, without echoing it', async () => {
    for (const bad of [undefined, '', 'short', 'has space in it 0123456789', "quote'quote-0123456789abc", 'semi;colon-0123456789abcdef', 'unicode-ü-0123456789abcdef', 'x'.repeat(129)]) {
      expect(() => assertValidAppPassword(bad)).toThrow()
      try {
        await ensureAppRole(owner.pool, bad, TEST_APP_ROLE)
        expect.unreachable()
      } catch (error) {
        if (bad) expect(String(error)).not.toContain(bad)
      }
    }
    expect(() => assertValidAppPassword(TEST_APP_PASSWORD)).not.toThrow()
  })

  it('rejects an unsafe role name', async () => {
    await expect(ensureAppRole(owner.pool, TEST_APP_PASSWORD, 'x"; drop table products; --')).rejects.toThrow(/role name/)
    await expect(ensureAppRole(owner.pool, TEST_APP_PASSWORD, 'Marketplace_App')).rejects.toThrow(/role name/)
  })

  it('removes a membership granted to the app role by hand', async () => {
    await owner.pool.query('drop role if exists zz_extra_role')
    await owner.pool.query(`create role zz_extra_role nologin`)
    try {
      await owner.pool.query(`grant zz_extra_role to ${TEST_APP_ROLE}`)
      await ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE)
      const members = await owner.pool.query(`select 1 from pg_auth_members m join pg_roles u on u.oid = m.member where u.rolname = $1`, [TEST_APP_ROLE])
      expect(members.rowCount).toBe(0)
    } finally {
      await owner.pool.query('drop role if exists zz_extra_role')
    }
  })

  it.each([
    ['TRUNCATE on a table', `grant truncate on products to ${TEST_APP_ROLE}`, `select has_table_privilege('${TEST_APP_ROLE}', 'products', 'TRUNCATE')`],
    ['REFERENCES on a table', `grant references on products to ${TEST_APP_ROLE}`, `select has_table_privilege('${TEST_APP_ROLE}', 'products', 'REFERENCES')`],
    ['TRIGGER on a table', `grant trigger on inventory_movements to ${TEST_APP_ROLE}`, `select has_table_privilege('${TEST_APP_ROLE}', 'inventory_movements', 'TRIGGER')`],
    ['CREATE on the schema', `grant create on schema public to ${TEST_APP_ROLE}`, `select has_schema_privilege('${TEST_APP_ROLE}', 'public', 'CREATE')`],
    ['TEMPORARY on the database', `grant temporary on database ${testDatabaseName()} to ${TEST_APP_ROLE}`, `select has_database_privilege('${TEST_APP_ROLE}', '${testDatabaseName()}', 'TEMPORARY')`],
  ])('repairs a privilege widened by hand: %s', async (_name, widen, probe) => {
    await owner.pool.query(widen)
    expect((await owner.pool.query(probe)).rows[0].has_table_privilege ?? Object.values((await owner.pool.query(probe)).rows[0])[0]).toBe(true)
    await ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE)
    expect(Object.values((await owner.pool.query(probe)).rows[0])[0]).toBe(false)
  })

  describe('a deadlock with a concurrent catalog update', () => {
    // Fake pool: the schema lookup succeeds, then each attempt fails at the advisory lock with the next SQLSTATE of the script.
    const poolFailing = (codes: string[]) => {
      let connects = 0
      const client = {
        query: async (sql: string) => {
          if (sql.startsWith('select pg_advisory_xact_lock')) throw Object.assign(new Error('x'), { code: codes[connects - 1] })
          return { rows: [], rowCount: 0 }
        },
        release: () => undefined,
      }
      const pool = {
        query: async () => ({ rows: [{ nspname: 'public' }, { nspname: 'graphile_worker' }] }),
        connect: async () => { connects++; return client },
      }
      return { pool: pool as unknown as Pool, connects: () => connects }
    }

    it('is retried, and a different error on the retry is reported as itself', async () => {
      const f = poolFailing(['40P01', '42501'])
      await expect(ensureAppRole(f.pool, TEST_APP_PASSWORD, TEST_APP_ROLE)).rejects.toThrow('SQLSTATE 42501')
      expect(f.connects()).toBe(2)
    })

    it('is retried a bounded number of times, then reported without any statement text', async () => {
      const f = poolFailing(['40P01', '40P01', '40P01', '40P01'])
      await expect(ensureAppRole(f.pool, TEST_APP_PASSWORD, TEST_APP_ROLE)).rejects.toThrow('ensure-app-role failed (SQLSTATE 40P01).')
      expect(f.connects()).toBe(3)
    })
  })

  it('stores only a SCRAM verifier: the plaintext is never in the SQL it sends nor in pg_authid, yet the role can log in with it', async () => {
    const verifier = buildScramVerifier(TEST_APP_PASSWORD)
    expect(verifier).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/)
    expect(verifier).not.toContain(TEST_APP_PASSWORD)
    expect(buildScramVerifier(TEST_APP_PASSWORD)).not.toBe(verifier) // random salt
    for (const exists of [true, false]) {
      const statement = roleStatement(TEST_APP_ROLE, exists, verifier)
      expect(statement).not.toContain(TEST_APP_PASSWORD)
      expect(statement).toMatch(new RegExp(`^${exists ? 'ALTER' : 'CREATE'} ROLE "${TEST_APP_ROLE}" WITH LOGIN NOSUPERUSER .* CONNECTION LIMIT 20 PASSWORD 'SCRAM-SHA-256\\$`))
    }
    expect(() => roleStatement(TEST_APP_ROLE, true, `x'; drop table products; --`)).toThrow(/verifier/)
    expect(() => buildScramVerifier('short')).toThrow()
    await ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE)
    const stored = (await owner.pool.query('select rolpassword from pg_authid where rolname = $1', [TEST_APP_ROLE])).rows[0].rolpassword as string
    expect(stored).toMatch(/^SCRAM-SHA-256\$4096:/)
    expect(stored).not.toContain(TEST_APP_PASSWORD)
    const login = new Pool({ connectionString: appUrl })
    await expect(login.query('select current_user as u')).resolves.toMatchObject({ rows: [{ u: TEST_APP_ROLE }] })
    await login.end()
  })

  it('limits the role: 20 connections, statement_timeout 30s, idle_in_transaction_session_timeout 60s, no temporary tables', async () => {
    const { rows } = await owner.pool.query('select rolconnlimit from pg_roles where rolname = $1', [TEST_APP_ROLE])
    expect(rows[0].rolconnlimit).toBe(20)
    expect((await app.query('show statement_timeout')).rows[0].statement_timeout).toBe('30s')
    expect((await app.query('show idle_in_transaction_session_timeout')).rows[0].idle_in_transaction_session_timeout).toBe('1min')
    await expectDbError(app.query('create temp table zz_temp (id int)'), DENIED)
    // The timeout really applies: a 31 s statement would be cut, so check the cheaper observable: SET LOCAL may raise it for a job.
    const client = await app.connect()
    try {
      await client.query('begin')
      await client.query(`set local statement_timeout = '2min'`)
      expect((await client.query('show statement_timeout')).rows[0].statement_timeout).toBe('2min')
      await client.query('rollback')
    } finally {
      client.release()
    }
  })

  // The connection limit is a property of the ROLE and roles are cluster-wide, so the shared `marketplace_app_test` would count the
  // connections of every other test database running in parallel. This test therefore uses its OWN throwaway role (unique per
  // process and run), created exactly like the app role (ensureAppRole: same attributes, CONNECTION LIMIT 20) and dropped after.
  it('refuses connections beyond the limit of 20 (SQLSTATE 53300)', async () => {
    const { Client } = await import('pg')
    const role = `marketplace_app_limit_${process.pid}_${Date.now().toString(36)}`
    await ensureAppRole(owner.pool, TEST_APP_PASSWORD, role)
    const url = new URL(appUrl)
    url.username = role
    const clients: InstanceType<typeof Client>[] = []
    let refused: unknown
    try {
      expect((await owner.pool.query('select rolconnlimit from pg_roles where rolname = $1', [role])).rows[0].rolconnlimit).toBe(20)
      for (let i = 0; i < 25 && !refused; i++) {
        const c = new Client({ connectionString: url.toString() })
        try {
          await c.connect()
          clients.push(c)
        } catch (error) {
          refused = error
        }
      }
      expect(refused).toMatchObject({ code: '53300' })
      expect(clients).toHaveLength(20) // exactly the limit: nobody else uses this role
    } finally {
      await Promise.all(clients.map((c) => c.end().catch(() => undefined)))
      await owner.pool.query(`drop owned by "${role}"`)
      await owner.pool.query(`drop role if exists "${role}"`)
    }
  })
})

describe('migrate CLI guards', () => {
  const run = (env: Record<string, string>, args: string[] = []) =>
    spawnSync(process.execPath, ['src/migrate.ts', ...args], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' })

  it('refuses --ensure-app-role without APP_DB_PASSWORD, with a weak one, or equal to the owner password, before touching the database', () => {
    const url = process.env.DATABASE_URL!
    const missing = run({ DATABASE_URL: url }, ['--ensure-app-role'])
    expect(missing.status).toBe(1)
    expect(missing.stderr).toMatch(/APP_DB_PASSWORD is not set/)
    const weak = run({ DATABASE_URL: url, APP_DB_PASSWORD: 'has space' }, ['--ensure-app-role'])
    expect(weak.status).toBe(1)
    expect(weak.stderr).not.toContain('has space')
    const ownerPw = decodeURIComponent(new URL(url).password)
    if (ownerPw.length >= 16 && /^[A-Za-z0-9._~-]+$/.test(ownerPw)) {
      const same = run({ DATABASE_URL: url, APP_DB_PASSWORD: ownerPw }, ['--ensure-app-role'])
      expect(same.status).toBe(1)
      expect(same.stderr).toMatch(/must differ/)
      expect(same.stderr).not.toContain(ownerPw)
    }
    expect(run({}).status).toBe(1) // no DATABASE_URL
  })

  it('migrates the test database without the role step', () => {
    const result = run({ DATABASE_URL: process.env.DATABASE_URL! })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('migrations applied')
  })
})
