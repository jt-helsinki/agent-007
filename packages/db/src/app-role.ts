import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { GRAPHILE_SCHEMA } from './jobs/constants.ts'

/** The least-privilege role used by web and worker. Roles are cluster-level; the password comes from APP_DB_PASSWORD. */
export const APP_ROLE = 'marketplace_app'

/** Schemas the app role is granted into: the business tables and Graphile Worker's own schema (web enqueues, the worker runs jobs). */
export const APP_SCHEMAS: readonly string[] = ['public', GRAPHILE_SCHEMA]

const ROLE_NAME = /^[a-z][a-z0-9_]{2,62}$/
const DEADLOCK_ATTEMPTS = 3 // a deadlock with a concurrent catalog update is transient (see ensureAppRole)
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/

export type EnsureAppRoleOptions = {
  /** Schemas to grant into. Default: `APP_SCHEMAS` (public and graphile_worker). Each must already exist. */
  schemas?: readonly string[]
}

/** Tables of a foreign schema the role may only READ at runtime (Graphile reads its migration bookkeeping, never writes it). */
const READ_ONLY_TABLES: Readonly<Record<string, readonly string[]>> = { [GRAPHILE_SCHEMA]: ['migrations'] }
const URL_SAFE_PASSWORD = /^[A-Za-z0-9._~-]{16,128}$/

/** Throws a message that never contains the password. Exported for tests and for the CLI. */
export function assertValidAppPassword(password: string | undefined): asserts password is string {
  if (!password) throw new Error('APP_DB_PASSWORD is not set.')
  if (!URL_SAFE_PASSWORD.test(password)) {
    throw new Error('APP_DB_PASSWORD must be 16 to 128 URL-safe characters (A-Za-z0-9._~-): it is embedded in DATABASE_URL.')
  }
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`

const SCRAM_ITERATIONS = 4096

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores (`SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>`), computed here so
 * the plaintext password never travels inside a SQL statement (and so never reaches a server log or pg_stat_statements).
 * The password is URL-safe ASCII (validated first), so SASLprep is the identity. `salt` is a test seam.
 */
export function buildScramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  assertValidAppPassword(password)
  const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, 'sha256')
  const clientKey = createHmac('sha256', salted).update('Client Key').digest()
  const storedKey = createHash('sha256').update(clientKey).digest()
  const serverKey = createHmac('sha256', salted).update('Server Key').digest()
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
}

const ROLE_ATTRIBUTES = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT 20'

/** The CREATE/ALTER ROLE statement. It contains the verifier only: a test asserts the plaintext is absent. */
export function roleStatement(roleName: string, exists: boolean, verifier: string): string {
  if (!ROLE_NAME.test(roleName)) throw new Error('Invalid database role name.')
  if (!/^SCRAM-SHA-256\$\d+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(verifier)) throw new Error('Invalid password verifier.')
  return `${exists ? 'ALTER' : 'CREATE'} ROLE ${quoteIdent(roleName)} WITH ${ROLE_ATTRIBUTES} PASSWORD '${verifier}'`
}

/**
 * Idempotently creates the least-privilege role and (re)applies its grants. Run with the OWNER connection after the migrations
 * (the migrate service does; so does the test setup, with a different role name so it cannot disturb the real role's password).
 *
 * The role: LOGIN, not superuser, no CREATEDB/CREATEROLE/REPLICATION/BYPASSRLS, not a member of any role (so it cannot become
 * the owner). Grants per schema of `options.schemas` (default `public` and `graphile_worker`, see `grantOnSchema`): SELECT, INSERT,
 * UPDATE, DELETE on tables and USAGE, SELECT on sequences, now and (via DEFAULT PRIVILEGES of the owner) for objects created by
 * later migrations; in graphile_worker also EXECUTE on its functions and read-only access to its `migrations` table. No DDL, no TRUNCATE, no CREATE on the schema, no TEMP
 * tables (TEMP revoked), at most 20 connections, statement_timeout 30s and idle_in_transaction_session_timeout 60s (a longer
 * job raises its own timeout with SET LOCAL). The password is sent as a client-computed SCRAM verifier, never in plaintext.
 *
 * What this protects: these limits and the immutability triggers hold against THIS role. The owner (a superuser in the Docker
 * image) is trusted and can TRUNCATE, disable triggers or set session_replication_role.
 */
export async function ensureAppRole(
  pool: Pool,
  password: string | undefined,
  roleName: string = APP_ROLE,
  options: EnsureAppRoleOptions = {},
): Promise<void> {
  assertValidAppPassword(password)
  if (!ROLE_NAME.test(roleName)) throw new Error('Invalid database role name.')
  const schemas = options.schemas ?? APP_SCHEMAS
  for (const schema of schemas) if (!SCHEMA_NAME.test(schema)) throw new Error('Invalid schema name.')
  // A missing schema (for example graphile_worker before its migrations ran) is a clear, password-free message, not a SQLSTATE.
  const present = await pool.query('select nspname from pg_namespace where nspname = any($1::text[])', [[...schemas]])
  const missing = schemas.filter((schema) => !present.rows.some((row) => row.nspname === schema))
  if (missing.length > 0) throw new Error(`ensure-app-role: schema ${missing.join(', ')} does not exist; run the migrations (including the Graphile Worker schema) first.`)
  const role = quoteIdent(roleName)
  // The grants touch a catalog row per table, so a deadlock with a concurrent catalog update (autovacuum, DDL from a migration) is possible and transient: the whole transaction is idempotent, so retry it.
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect()
    try {
      await client.query('begin')
      // Serialise concurrent runs (two migrate containers) for the duration of this transaction.
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [`ensure-app-role:${roleName}`])
      const exists = await client.query('select 1 from pg_roles where rolname = $1', [roleName])
      await client.query(roleStatement(roleName, exists.rowCount !== 0, buildScramVerifier(password)))
      await client.query(`ALTER ROLE ${role} SET statement_timeout = '30s'`)
      await client.query(`ALTER ROLE ${role} SET idle_in_transaction_session_timeout = '60s'`)
      const database = quoteIdent((await client.query('select current_database() as name')).rows[0].name)
      await client.query(`REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC`)
      await client.query(`REVOKE TEMPORARY ON DATABASE ${database} FROM ${role}`)
      // Never a member of another role (cannot become the owner).
      const memberOf = await client.query(
        `select r.rolname from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles u on u.oid = m.member where u.rolname = $1`,
        [roleName],
      )
      for (const row of memberOf.rows) await client.query(`REVOKE ${quoteIdent(String(row.rolname))} FROM ${role}`)
      for (const schema of schemas) await grantOnSchema(client, schema, roleName)
      await client.query('commit')
      return
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      // pg errors can echo statement fragments; report only the SQLSTATE so the password cannot reach a log.
      const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : 'unknown'
      if (code === '40P01' && attempt < DEADLOCK_ATTEMPTS) continue
      throw new Error(`ensure-app-role failed (SQLSTATE ${code}).`)
    } finally {
      client.release()
    }
  }
}

/**
 * The grants for one schema, inside ensureAppRole's transaction. Tables and views: SELECT, INSERT, UPDATE, DELETE; sequences:
 * USAGE, SELECT; both again as DEFAULT PRIVILEGES for objects the OWNER (the role running this) creates later (a Graphile Worker
 * upgrade adds tables and functions). Outside `public`, EXECUTE on the schema's functions too (Graphile's `add_job`,
 * `reschedule_jobs`, `force_unlock_workers` are plain invoker functions; PUBLIC's default EXECUTE is left alone). Never CREATE on
 * the schema, never TRUNCATE, REFERENCES or TRIGGER, never ownership.
 */
async function grantOnSchema(client: PoolClient, schema: string, roleName: string): Promise<void> {
  const role = quoteIdent(roleName)
  const s = quoteIdent(schema)
  const functions = schema !== 'public'
  await client.query(`REVOKE CREATE ON SCHEMA ${s} FROM ${role}`)
  await client.query(`REVOKE CREATE ON SCHEMA ${s} FROM PUBLIC`)
  await client.query(`GRANT USAGE ON SCHEMA ${s} TO ${role}`)
  await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${s} FROM ${role}`)
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${s} TO ${role}`)
  for (const table of READ_ONLY_TABLES[schema] ?? []) {
    await client.query(`REVOKE INSERT, UPDATE, DELETE ON ${s}.${quoteIdent(table)} FROM ${role}`)
  }
  await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${s} FROM ${role}`)
  await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${s} TO ${role}`)
  await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} REVOKE ALL ON TABLES FROM ${role}`)
  await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`)
  await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} REVOKE ALL ON SEQUENCES FROM ${role}`)
  await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT USAGE, SELECT ON SEQUENCES TO ${role}`)
  if (functions) {
    await client.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${s} FROM ${role}`)
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} TO ${role}`)
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} REVOKE ALL ON FUNCTIONS FROM ${role}`)
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT EXECUTE ON FUNCTIONS TO ${role}`)
  }
  // Graphile Worker ENABLES row level security on its tables and ships no policy, so only the table owner can touch them (its docs say
  // it expects to run as the owner; verified here: `add_job` as another role fails with "violates row-level security policy").
  // Grants alone are therefore not enough. Instead of running the app as the owner, give THIS role one all-rows policy per RLS
  // table of the schema; re-run after every Graphile upgrade (the migrate service does) so new tables are covered. Policies only
  // open rows the grants already allow: still no DDL, no TRUNCATE.
  const protectedTables = await client.query<{ relname: string }>(
    `select c.relname from pg_class c where c.relnamespace = $1::regnamespace and c.relkind = 'r' and c.relrowsecurity order by c.relname`,
    [schema],
  )
  const policy = quoteIdent(`${roleName}_access`)
  for (const { relname } of protectedTables.rows) {
    const table = `${s}.${quoteIdent(relname)}`
    await client.query(`DROP POLICY IF EXISTS ${policy} ON ${table}`)
    await client.query(`CREATE POLICY ${policy} ON ${table} FOR ALL TO ${role} USING (true) WITH CHECK (true)`)
  }
}
