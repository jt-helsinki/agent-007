// Test support shared by packages/db and apps/web. Imported only from tests, never from application code.
import { Pool } from 'pg'
import { ensureAppRole } from './app-role.ts'
import { GRAPHILE_SCHEMA, installGraphileSchema } from './graphile.ts'
import { runMigrations } from './migrations.ts'

/**
 * Tests never touch the development database: they run in a database named marketplace_test, or marketplace_test_<suffix> when
 * MARKETPLACE_TEST_DB is set (one per checkout/worktree, so parallel runs do not collide). Anything else is refused.
 */
export const DEFAULT_TEST_DATABASE_NAME = 'marketplace_test'
export const TEST_DATABASE_NAME_PATTERN = /^marketplace_test(_[a-z0-9]{1,24})?$/

/** Validates a test database name. `marketplace_test_empty` is reserved for the default database's scratch copy. */
export function assertTestDatabaseName(name: string): string {
  if (!TEST_DATABASE_NAME_PATTERN.test(name) || name === `${DEFAULT_TEST_DATABASE_NAME}_empty`) {
    throw new Error(`Invalid MARKETPLACE_TEST_DB "${name}": must be marketplace_test or marketplace_test_<1-24 lowercase letters or digits> (not "empty").`)
  }
  return name
}

/** The test database name for this process: MARKETPLACE_TEST_DB (validated) or the default. Evaluated on every call. */
export function testDatabaseName(env: Record<string, string | undefined> = process.env): string {
  const raw = env.MARKETPLACE_TEST_DB
  return raw === undefined || raw === '' ? DEFAULT_TEST_DATABASE_NAME : assertTestDatabaseName(raw)
}
/**
 * Mutation testing (task C10, docs/mutation-testing.md): with MARKETPLACE_TEST_DB_PER_WORKER=1 inside a Stryker test runner process
 * (STRYKER_MUTATOR_WORKER, a number), rewrites MARKETPLACE_TEST_DB to `<base>w<n>` (`marketplace_test_w<n>` for the default) and
 * consumes the opt-in, so every runner uses its own database and parallel sandboxes never share one. Called once, when the vitest
 * config is loaded; tests that set MARKETPLACE_TEST_DB themselves are unaffected. Returns the name in effect.
 */
export function applyPerWorkerTestDatabase(env: Record<string, string | undefined> = process.env): string {
  const base = testDatabaseName(env)
  const worker = env.STRYKER_MUTATOR_WORKER
  if (env.MARKETPLACE_TEST_DB_PER_WORKER !== '1' || worker === undefined || !/^[0-9]{1,4}$/.test(worker)) return base
  const name = assertTestDatabaseName(base === DEFAULT_TEST_DATABASE_NAME ? `${base}_w${worker}` : `${base}w${worker}`)
  env.MARKETPLACE_TEST_DB = name
  delete env.MARKETPLACE_TEST_DB_PER_WORKER
  return name
}
/** Scratch database for the "migrations apply from an empty database" test: `<name>_empty`. */
export function testEmptyDatabaseName(env: Record<string, string | undefined> = process.env): string {
  return `${testDatabaseName(env)}_empty`
}
/**
 * The app role name for one test database. Roles are cluster-wide, so tests use their own name and a FAKE password: they must never
 * touch the real `marketplace_app` role (and its password) that the Docker dev stack uses on the same cluster. The name follows the
 * database (`marketplace_test` -> `marketplace_app_test`, `marketplace_test_<id>` -> `marketplace_app_test_<id>`), so test runs on
 * different databases never share a role: one run rotating the password or counting connections cannot disturb another.
 */
export const testAppRoleName = (env: Record<string, string | undefined> = process.env): string => testDatabaseName(env).replace(/^marketplace_test/, 'marketplace_app_test')
/** The role of the database named at import time (what test files use); library code below calls `testAppRoleName()` at CALL time, so it follows the environment. */
export const TEST_APP_ROLE = testAppRoleName()
export const TEST_APP_PASSWORD = 'test-only-app-role-password-0123456789'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** Safety guard: setup truncates every table, so it only ever runs against a local database named for tests. */
export function assertTestDatabaseUrl(url: string, expectedName: string = testDatabaseName()): URL {
  const target = new URL(url)
  if (!LOCAL_HOSTS.has(target.hostname) || target.pathname !== `/${expectedName}`) {
    throw new Error(`Refusing to run tests against ${target.hostname}${target.pathname}: expected a local ${expectedName} database.`)
  }
  return target
}

export function databaseUrlFor(ownerUrl: string, database: string, role?: { name: string; password: string }): string {
  const url = new URL(ownerUrl)
  url.pathname = `/${database}`
  if (role) {
    url.username = role.name
    url.password = role.password
  }
  return url.toString()
}

export const testAppRoleUrl = (ownerTestUrl: string) =>
  databaseUrlFor(ownerTestUrl, testDatabaseName(), { name: testAppRoleName(), password: TEST_APP_PASSWORD })

async function withAdminPool<T>(ownerUrl: string, fn: (pool: Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({ connectionString: databaseUrlFor(ownerUrl, 'postgres') })
  try {
    return await fn(pool)
  } finally {
    await pool.end()
  }
}

export async function createDatabaseIfMissing(ownerUrl: string, name: string): Promise<void> {
  await withAdminPool(ownerUrl, async (admin) => {
    const found = await admin.query('select 1 from pg_database where datname = $1', [name])
    if (found.rowCount === 0) await admin.query(`create database "${name}"`)
  })
}

export async function dropDatabase(ownerUrl: string, name: string): Promise<void> {
  if (name !== testEmptyDatabaseName()) throw new Error(`Refusing to drop ${name}: only ${testEmptyDatabaseName()} may be dropped.`)
  await withAdminPool(ownerUrl, (admin) => admin.query(`drop database if exists "${name}" with (force)`))
}

/**
 * Cleanup helper (scripts/drop-test-db.sh): drops a test database and its `_empty` scratch copy. The name must match the test
 * pattern; the default `marketplace_test` additionally needs `allowDefault`. Local hosts only.
 */
export async function dropTestDatabase(ownerUrl: string, name: string, allowDefault = false): Promise<{ roleDropped: boolean | null }> {
  assertTestDatabaseName(name)
  if (name === DEFAULT_TEST_DATABASE_NAME && !allowDefault) throw new Error(`Refusing to drop the default ${name} without --default.`)
  if (!LOCAL_HOSTS.has(new URL(ownerUrl).hostname)) throw new Error('Refusing to drop a database on a non-local host.')
  return withAdminPool(ownerUrl, async (admin) => {
    for (const db of [name, `${name}_empty`]) await admin.query(`drop database if exists "${db}" with (force)`)
    // The per-database test role (see testAppRoleName). Best effort: the shared default role is kept, and a role that still has
    // privileges in some other database is left alone rather than failing the cleanup.
    // `roleDropped`: null = nothing to do (default database), false = the role could not be dropped (the caller should say so).
    if (name === DEFAULT_TEST_DATABASE_NAME) return { roleDropped: null }
    const dropped = await admin.query(`drop role if exists "${testAppRoleName({ MARKETPLACE_TEST_DB: name })}"`).then(() => true, () => false)
    return { roleDropped: dropped }
  })
}

/**
 * Empties EVERY table in the public schema in one statement. Migration bookkeeping lives in the `drizzle` schema, so it stays.
 * Guarded on its own (not only by the URL check in setup): it refuses to run on any database that is not a test database.
 */
export async function truncateAllPublicTables(pool: Pool): Promise<void> {
  const current = (await pool.query('select current_database() as name')).rows[0].name as string
  if (current !== testDatabaseName() && current !== testEmptyDatabaseName()) {
    throw new Error(`Refusing to truncate every table in database "${current}": only ${testDatabaseName()} and ${testEmptyDatabaseName()}.`)
  }
  const { rows } = await pool.query<{ name: string }>(
    `select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname = 'public' order by tablename`,
  )
  if (rows.length > 0) await pool.query(`truncate table ${rows.map((r) => r.name).join(', ')} restart identity cascade`)
}

/**
 * Empties Graphile Worker's job data (jobs, tasks, queues, known crontabs) but keeps its `migrations` bookkeeping, so a test run
 * starts with no queued, locked or failed job from an earlier run (a leftover job would be picked up by the next worker test).
 * Same test-database guard as above. `truncateAllPublicTables` deliberately stays public-only: the graphile schema is not ours.
 */
export async function truncateGraphileTables(pool: Pool): Promise<void> {
  const current = (await pool.query('select current_database() as name')).rows[0].name as string
  if (current !== testDatabaseName() && current !== testEmptyDatabaseName()) {
    throw new Error(`Refusing to truncate the graphile schema in database "${current}": only ${testDatabaseName()} and ${testEmptyDatabaseName()}.`)
  }
  const { rows } = await pool.query<{ name: string }>(
    `select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname = $1 and tablename <> 'migrations' order by tablename`,
    [GRAPHILE_SCHEMA],
  )
  if (rows.length > 0) await pool.query(`truncate table ${rows.map((r) => r.name).join(', ')} restart identity cascade`)
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Idempotent cleanup of leftovers from an aborted test run: fixture tables and functions named zz_* (or `evil`) in public and
 * graphile_worker, ANY table owned by the test app role (a widened-grant run can leave some), and the zz_* roles. Same test-database
 * guard as above. (It never uses DROP OWNED BY: that would also revoke the role's grants.)
 */
export async function dropStrayTestObjects(pool: Pool): Promise<void> {
  const current = (await pool.query('select current_database() as name')).rows[0].name as string
  if (current !== testDatabaseName() && current !== testEmptyDatabaseName()) {
    throw new Error(`Refusing to drop fixtures in database "${current}": only ${testDatabaseName()} and ${testEmptyDatabaseName()}.`)
  }
  const tables = await pool.query<{ name: string }>(
    `select format('%I.%I', n.nspname, c.relname) as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind = 'r' and n.nspname in ('public', $1)
       and (c.relname like 'zz!_%' escape '!' or c.relname = 'evil' or c.relowner = (select oid from pg_roles where rolname = $2))`,
    [GRAPHILE_SCHEMA, testAppRoleName()],
  )
  for (const t of tables.rows) await pool.query(`drop table if exists ${t.name} cascade`)
  const fns = await pool.query<{ sig: string }>(
    `select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('public', $1) and (p.proname like 'zz!_%' escape '!' or p.proname = 'evil')`,
    [GRAPHILE_SCHEMA],
  )
  for (const f of fns.rows) await pool.query(`drop function if exists ${f.sig} cascade`)
  // Policies of a test role name this database no longer uses (the role name follows the database, see testAppRoleName; a database
  // prepared before that change still carries `marketplace_app_test_access`): the one-policy-per-table invariant counts them.
  const stale = await pool.query<{ tablename: string; policyname: string }>(
    `select tablename, policyname from pg_policies where schemaname = $1 and policyname like 'marketplace\\_app\\_test%\\_access' and policyname <> $2`,
    [GRAPHILE_SCHEMA, `${testAppRoleName()}_access`],
  )
  for (const p of stale.rows) await pool.query(`drop policy if exists "${p.policyname}" on ${GRAPHILE_SCHEMA}."${p.tablename}"`)
  // Roles leaked by an aborted connection-limit test (`marketplace_app_limit_<pid>_<time>`, app-role.test.ts). A role whose process is
  // still alive belongs to a concurrent run and is left alone. DROP OWNED BY first (it also removes the role's policies and grants here).
  const limitRoles = await pool.query<{ rolname: string }>(`select rolname from pg_roles where rolname like 'marketplace\\_app\\_limit\\_%'`)
  for (const { rolname } of limitRoles.rows) {
    const pid = Number(/^marketplace_app_limit_(\d+)_/.exec(rolname)?.[1])
    if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) continue
    for (const pol of (await pool.query<{ tablename: string; policyname: string }>(`select tablename, policyname from pg_policies where schemaname = $1 and policyname = $2`, [GRAPHILE_SCHEMA, `${rolname}_access`])).rows) {
      await pool.query(`drop policy if exists "${pol.policyname}" on ${GRAPHILE_SCHEMA}."${pol.tablename}"`)
    }
    await pool.query(`drop owned by "${rolname}"`)
    await pool.query(`drop role if exists "${rolname}"`).catch(() => undefined) // still has privileges in another database: left for its own cleanup
  }
  for (const role of ['zz_extra_role', 'zz_nopolicy']) {
    const exists = await pool.query('select 1 from pg_roles where rolname = $1', [role])
    if (exists.rowCount) {
      await pool.query(`drop owned by ${role}`)
      await pool.query(`drop role if exists ${role}`)
    }
  }
}

/**
 * A comparable description of everything the migrations create: columns (type, default, nullability), constraints, indexes,
 * triggers, enum labels and function bodies/settings. Two databases migrated from the same files have equal fingerprints.
 * Covers the `public` schema only, DELIBERATELY: graphile_worker is installed and versioned by graphile-worker itself (its own
 * migrations table), and the scratch database used for the comparison is migrated with the drizzle files alone.
 */
export async function schemaFingerprint(pool: Pool): Promise<string[]> {
  const q = async (sql: string) => (await pool.query(sql)).rows.map((r) => String(r.line))
  const lines = [
    ...(await q(`select 'column ' || table_name || '.' || column_name || ' ' || udt_name || ' default=' || coalesce(column_default, '-') || ' null=' || is_nullable as line
      from information_schema.columns where table_schema = 'public'`)),
    ...(await q(`select 'constraint ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid) as line
      from pg_constraint where connamespace = 'public'::regnamespace`)),
    ...(await q(`select 'index ' || indexdef as line from pg_indexes where schemaname = 'public'`)),
    ...(await q(`select 'trigger ' || pg_get_triggerdef(t.oid) as line from pg_trigger t
      join pg_class c on c.oid = t.tgrelid where not t.tgisinternal and c.relnamespace = 'public'::regnamespace`)),
    ...(await q(`select 'enum ' || t.typname || ' ' || e.enumlabel as line from pg_enum e join pg_type t on t.oid = e.enumtypid
      where t.typnamespace = 'public'::regnamespace`)),
    ...(await q(`select 'function ' || proname || ' ' || md5(prosrc) || ' ' || coalesce(proconfig::text, '-') as line
      from pg_proc where pronamespace = 'public'::regnamespace`)),
  ]
  return lines.sort()
}

/** Lines present in only one of the two fingerprints (prefixed - for expected-only, + for actual-only). */
export function diffFingerprints(expected: string[], actual: string[]): string[] {
  const e = new Set(expected)
  const a = new Set(actual)
  return [...expected.filter((l) => !a.has(l)).map((l) => `- ${l}`), ...actual.filter((l) => !e.has(l)).map((l) => `+ ${l}`)]
}

/** Migrates a fresh scratch database and compares it with `pool`'s database. Returns the differences (empty when equal). */
export async function driftAgainstFreshMigration(ownerUrl: string, pool: Pool): Promise<string[]> {
  const emptyName = testEmptyDatabaseName()
  await dropDatabase(ownerUrl, emptyName)
  await createDatabaseIfMissing(ownerUrl, emptyName)
  const scratch = new Pool({ connectionString: databaseUrlFor(ownerUrl, emptyName) })
  try {
    await runMigrations(scratch)
    return diffFingerprints(await schemaFingerprint(scratch), await schemaFingerprint(pool))
  } finally {
    await scratch.end()
    await dropDatabase(ownerUrl, emptyName)
  }
}

/** Fixed advisory lock key: one test run at a time is supported; this only makes the check-then-create steps safe. */
const PREPARE_LOCK_KEY = 7_403_002

/**
 * Creates the test database if needed, applies the committed migrations, fails fast if the test database drifted from them (a
 * database-level change such as a dropped constraint would otherwise persist, because migrations are applied only once),
 * installs the Graphile Worker schema, (re)creates the test app role and empties every public table and Graphile's job tables, so
 * each run starts with no owner, no rows and no jobs. Refuses anything
 * that is not a local test database (marketplace_test or marketplace_test_<suffix>). Serialised by an advisory lock; one test run at a time is supported.
 */
export async function prepareTestDatabase(ownerTestUrl: string | undefined): Promise<void> {
  if (!ownerTestUrl) throw new Error('DATABASE_URL is not set. Copy apps/web/.env.example to apps/web/.env.')
  assertTestDatabaseUrl(ownerTestUrl)
  const adminPool = new Pool({ connectionString: databaseUrlFor(ownerTestUrl, 'postgres'), max: 1 })
  try {
    await adminPool.query('select pg_advisory_lock($1)', [PREPARE_LOCK_KEY])
    await createDatabaseIfMissing(ownerTestUrl, testDatabaseName())
    const pool = new Pool({ connectionString: ownerTestUrl })
    try {
      await runMigrations(pool)
      const drift = await driftAgainstFreshMigration(ownerTestUrl, pool)
      if (drift.length > 0) {
        throw new DriftError(`${testDatabaseName()} drifted: drop it and rerun.\n${drift.slice(0, 8).join('\n')}${drift.length > 8 ? `\n... ${drift.length - 8} more` : ''}`)
      }
      await dropStrayTestObjects(pool)
      await installGraphileSchema(pool) // owner connection: Graphile's migrations need DDL rights; lets db tests enqueue and run jobs
      await ensureAppRole(pool, TEST_APP_PASSWORD, testAppRoleName())
      await truncateAllPublicTables(pool)
      await truncateGraphileTables(pool)
    } finally {
      await pool.end()
    }
  } catch (error) {
    if (error instanceof DriftError) throw error
    throw new Error(`Cannot prepare the test database. Run \`pnpm db:up\` from the repo root. ${String(error)}`)
  } finally {
    await adminPool.end() // closing the session releases the advisory lock
  }
}

class DriftError extends Error {}
