import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ensureAppRole } from '../src/app-role.ts'
import { GRAPHILE_SCHEMA, installGraphileSchema } from '../src/graphile.ts'
import { dropStrayTestObjects, TEST_APP_PASSWORD, TEST_APP_ROLE, testAppRoleUrl, truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { expectDbError, openDb } from './helpers.ts'

// The app role (web enqueues, the worker runs jobs) on Graphile Worker's schema: it must be able to do the queue's work and
// nothing else. Graphile's schema is installed by graphile-worker's own migrations (not drizzle) as the owner.

const owner = openDb()
const appUrl = testAppRoleUrl(process.env.DATABASE_URL!)
let app: Pool
const DENIED = { code: '42501' } as const

beforeAll(async () => {
  app = new Pool({ connectionString: appUrl })
  await dropStrayTestObjects(owner.pool) // leftovers of an aborted run
})
afterAll(async () => {
  await app.end()
  await owner.close()
})
beforeEach(async () => {
  await truncateAllPublicTables(owner.pool)
  await truncateGraphileTables(owner.pool)
})

const privilege = async (relation: string, priv: string) =>
  (await owner.pool.query('select has_table_privilege($1, $2, $3) as granted', [TEST_APP_ROLE, `${GRAPHILE_SCHEMA}.${relation}`, priv])).rows[0].granted as boolean

describe('the app role on the graphile_worker schema', () => {
  it('can do what the queue needs: add_job, the jobs view, reschedule, complete, force-unlock, and DML on the queue tables', async () => {
    const id = (await app.query(`select id::text as id from graphile_worker.add_job('system.ping', '{}'::json)`)).rows[0].id as string
    expect((await app.query('select count(*)::int as n from graphile_worker.jobs')).rows[0].n).toBe(1)
    await app.query('select graphile_worker.reschedule_jobs(ARRAY[$1::bigint], run_at => now())', [id])
    await app.query(`update graphile_worker._private_jobs set attempts = attempts + 1 where id = $1`, [id])
    await app.query(`select graphile_worker.force_unlock_workers(ARRAY['nobody'])`)
    await app.query('select * from graphile_worker.complete_jobs(ARRAY[$1::bigint])', [id])
    expect((await app.query('select count(*)::int as n from graphile_worker._private_jobs')).rows[0].n).toBe(0)
    expect((await app.query('select count(*)::int as n from graphile_worker.migrations')).rows[0].n).toBeGreaterThan(0)
  })

  it('is refused DDL there: create/alter/drop table, create function, drop function, create index, drop schema', async () => {
    await expectDbError(app.query('create table graphile_worker.evil (id int)'), DENIED)
    await expectDbError(app.query('alter table graphile_worker._private_jobs add column evil text'), DENIED)
    await expectDbError(app.query('drop table graphile_worker._private_jobs'), DENIED)
    await expectDbError(app.query('drop table graphile_worker._private_jobs cascade'), DENIED)
    await expectDbError(app.query('drop view graphile_worker.jobs'), DENIED)
    await expectDbError(app.query('create function graphile_worker.evil() returns int language sql as $$ select 1 $$'), DENIED)
    await expectDbError(app.query('drop function graphile_worker.add_job(text, json, text, timestamptz, int, text, int, text[], text)'), DENIED)
    await expectDbError(app.query('create index evil_idx on graphile_worker._private_jobs (id)'), DENIED)
    await expectDbError(app.query('drop schema graphile_worker cascade'), DENIED)
    await expectDbError(app.query('create trigger evil before insert on graphile_worker._private_jobs for each row execute function graphile_worker.tg__update_timestamp()'), DENIED)
    await expectDbError(app.query('alter table graphile_worker._private_jobs disable row level security'), DENIED)
    await expectDbError(app.query('create policy evil on graphile_worker._private_jobs using (true)'), DENIED)
  })

  it('is refused TRUNCATE of every graphile table, and cannot write the migration bookkeeping', async () => {
    for (const table of ['_private_jobs', '_private_job_queues', '_private_tasks', '_private_known_crontabs', 'migrations']) {
      await expectDbError(app.query(`truncate graphile_worker.${table}`), DENIED)
    }
    await expectDbError(app.query(`insert into graphile_worker.migrations (id) values (9999)`), DENIED)
    await expectDbError(app.query(`update graphile_worker.migrations set id = id`), DENIED)
    await expectDbError(app.query(`delete from graphile_worker.migrations`), DENIED)
  })

  it('has exactly SELECT, INSERT, UPDATE, DELETE on each graphile table (SELECT only on migrations), nothing beyond', async () => {
    const { rows } = await owner.pool.query<{ relname: string }>(`select relname from pg_class where relnamespace = 'graphile_worker'::regnamespace and relkind in ('r', 'v') order by relname`)
    expect(rows.map((r) => r.relname)).toEqual(expect.arrayContaining(['_private_jobs', '_private_job_queues', '_private_tasks', '_private_known_crontabs', 'jobs', 'migrations']))
    for (const { relname } of rows) {
      const wanted = relname === 'migrations' ? ['SELECT'] : ['SELECT', 'INSERT', 'UPDATE', 'DELETE']
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        expect(await privilege(relname, priv), `${relname} ${priv}`).toBe(wanted.includes(priv))
      }
    }
    const schema = await owner.pool.query(`select has_schema_privilege($1, 'graphile_worker', 'USAGE') as u, has_schema_privilege($1, 'graphile_worker', 'CREATE') as c`, [TEST_APP_ROLE])
    expect(schema.rows[0]).toEqual({ u: true, c: false })
    const owned = await owner.pool.query(
      `select 1 from pg_class c join pg_roles r on r.oid = c.relowner where r.rolname = $1 and c.relnamespace = 'graphile_worker'::regnamespace`,
      [TEST_APP_ROLE],
    )
    expect(owned.rowCount).toBe(0)
  })

  it('has EXECUTE on the schema functions, and one all-rows policy on each row-level-security table (Graphile ships none)', async () => {
    const fns = await owner.pool.query(
      `select p.proname, has_function_privilege($1, p.oid, 'EXECUTE') as ok from pg_proc p where p.pronamespace = 'graphile_worker'::regnamespace`,
      [TEST_APP_ROLE],
    )
    expect(fns.rows.map((r) => r.proname)).toEqual(expect.arrayContaining(['add_job', 'add_jobs', 'complete_jobs', 'force_unlock_workers', 'reschedule_jobs']))
    expect(fns.rows.filter((r) => !r.ok)).toEqual([])
    const rls = await owner.pool.query(`select relname from pg_class where relnamespace = 'graphile_worker'::regnamespace and relkind = 'r' and relrowsecurity order by relname`)
    expect(rls.rowCount).toBeGreaterThanOrEqual(4)
    expect(rls.rows.map((r) => r.relname)).toEqual(expect.arrayContaining(['_private_jobs', '_private_job_queues', '_private_tasks', '_private_known_crontabs']))
    const policies = await owner.pool.query(`select tablename, policyname, roles::text, cmd from pg_policies where schemaname = 'graphile_worker' order by tablename`)
    expect(policies.rows).toHaveLength(rls.rowCount!)
    for (const p of policies.rows) expect(p).toMatchObject({ policyname: `${TEST_APP_ROLE}_access`, roles: `{${TEST_APP_ROLE}}`, cmd: 'ALL' })
  })

  it('also covers objects the owner adds later (default privileges: DML and EXECUTE, never TRUNCATE or CREATE)', async () => {
    try {
      await owner.pool.query('create table graphile_worker.zz_future (id int primary key)')
      await owner.pool.query('create function graphile_worker.zz_future_fn() returns int language sql as $$ select 7 $$')
      await app.query('insert into graphile_worker.zz_future values (1)')
      await app.query('delete from graphile_worker.zz_future')
      expect((await app.query('select graphile_worker.zz_future_fn() as v')).rows[0].v).toBe(7)
      await expectDbError(app.query('truncate graphile_worker.zz_future'), DENIED)
      await expectDbError(app.query('create table graphile_worker.zz_other (id int)'), DENIED)
    } finally {
      await owner.pool.query('drop function if exists graphile_worker.zz_future_fn()')
      await owner.pool.query('drop table if exists graphile_worker.zz_future')
    }
  })

  it('a NEW row-level-security table created later by the owner gets a policy for the app role after ensureAppRole (and not before)', async () => {
    try {
      await owner.pool.query('create table graphile_worker.zz_rls (id int primary key)')
      await owner.pool.query('alter table graphile_worker.zz_rls enable row level security')
      await app.query('insert into graphile_worker.zz_rls values (1)').then(
        () => expect.unreachable('RLS without a policy must refuse the insert'),
        (error) => expect(error).toMatchObject({ code: '42501' }),
      )
      await ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE)
      await app.query('insert into graphile_worker.zz_rls values (1)')
      expect((await app.query('select count(*)::int as n from graphile_worker.zz_rls')).rows[0].n).toBe(1)
      const policies = await owner.pool.query(`select policyname from pg_policies where schemaname = 'graphile_worker' and tablename = 'zz_rls'`)
      expect(policies.rows).toEqual([{ policyname: `${TEST_APP_ROLE}_access` }])
      await ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE) // idempotent: still exactly one policy
      expect((await owner.pool.query(`select count(*)::int as n from pg_policies where tablename = 'zz_rls'`)).rows[0].n).toBe(1)
    } finally {
      await owner.pool.query('drop table if exists graphile_worker.zz_rls')
    }
  })

  it('is isolated from public in the other direction: a Graphile row-level-security table is not readable by a role without a policy', async () => {
    await owner.pool.query('drop role if exists zz_nopolicy')
    await owner.pool.query('create role zz_nopolicy nologin')
    try {
      await owner.pool.query('grant usage on schema graphile_worker to zz_nopolicy')
      await owner.pool.query('grant select, insert on graphile_worker._private_tasks to zz_nopolicy')
      await owner.pool.query(`insert into graphile_worker._private_tasks (identifier) values ('t1')`)
      const client = await owner.pool.connect()
      try {
        await client.query('set role zz_nopolicy')
        expect((await client.query('select count(*)::int as n from graphile_worker._private_tasks')).rows[0].n).toBe(0) // RLS hides the row
        await expect(client.query(`insert into graphile_worker._private_tasks (identifier) values ('t2')`)).rejects.toMatchObject({ code: '42501' })
      } finally {
        await client.query('reset role')
        client.release()
      }
    } finally {
      await owner.pool.query('revoke all on graphile_worker._private_tasks from zz_nopolicy')
      await owner.pool.query('revoke usage on schema graphile_worker from zz_nopolicy')
      await owner.pool.query('drop role if exists zz_nopolicy')
    }
  })
})

describe('ensureAppRole on several schemas, and installGraphileSchema', () => {
  it.each([
    ['TRUNCATE on a graphile table', `grant truncate on graphile_worker._private_jobs to ${TEST_APP_ROLE}`, `select has_table_privilege('${TEST_APP_ROLE}', 'graphile_worker._private_jobs', 'TRUNCATE')`],
    ['CREATE on the graphile schema', `grant create on schema graphile_worker to ${TEST_APP_ROLE}`, `select has_schema_privilege('${TEST_APP_ROLE}', 'graphile_worker', 'CREATE')`],
    ['write access to the migrations table', `grant insert, update, delete on graphile_worker.migrations to ${TEST_APP_ROLE}`, `select has_table_privilege('${TEST_APP_ROLE}', 'graphile_worker.migrations', 'INSERT')`],
    ['TRIGGER on a graphile table', `grant trigger on graphile_worker._private_tasks to ${TEST_APP_ROLE}`, `select has_table_privilege('${TEST_APP_ROLE}', 'graphile_worker._private_tasks', 'TRIGGER')`],
  ])('repairs a privilege widened by hand: %s', async (_name, widen, probe) => {
    await owner.pool.query(widen)
    expect(Object.values((await owner.pool.query(probe)).rows[0])[0]).toBe(true)
    await ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE)
    expect(Object.values((await owner.pool.query(probe)).rows[0])[0]).toBe(false)
  })

  it('refuses a schema that does not exist with a clear message (and an unsafe schema name)', async () => {
    await expect(ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE, { schemas: ['public', 'no_such_schema'] })).rejects.toThrow(/schema no_such_schema does not exist/)
    await expect(ensureAppRole(owner.pool, TEST_APP_PASSWORD, TEST_APP_ROLE, { schemas: ['x"; drop schema public; --'] })).rejects.toThrow(/Invalid schema name/)
    try {
      await ensureAppRole(owner.pool, 'short-pw-0000000000', TEST_APP_ROLE, { schemas: ['no_such_schema'] })
    } catch (error) {
      expect(String(error)).not.toContain('short-pw')
    }
  })

  it('installGraphileSchema is idempotent and can run twice at once; the schema is owned by the owner, not the app role', async () => {
    const before = (await owner.pool.query('select count(*)::int as n from graphile_worker.migrations')).rows[0].n
    await Promise.all([installGraphileSchema(owner.pool), installGraphileSchema(owner.pool)])
    expect((await owner.pool.query('select count(*)::int as n from graphile_worker.migrations')).rows[0].n).toBe(before)
    const { rows } = await owner.pool.query(`select r.rolname from pg_namespace n join pg_roles r on r.oid = n.nspowner where n.nspname = 'graphile_worker'`)
    expect(rows[0].rolname).not.toBe(TEST_APP_ROLE)
  })
})
