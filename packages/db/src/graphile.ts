// Graphile Worker's own schema (`graphile_worker`). It is NOT a drizzle migration: graphile-worker ships and versions its own SQL
// migrations (bookkeeping in `graphile_worker.migrations`), applied here by its own `runMigrations`. They need DDL rights, so they
// run ONLY with the OWNER connection (the migrate service, `pnpm db:migrate`, the test setup), never as the app role.
// Upgrading graphile-worker: bump the exact pin, run `pnpm db:migrate` (the new SQL migrations apply additively), then deploy the
// new worker image. Never run an old worker against a newer schema (it refuses when a breaking migration is present).
import { runMigrations as runGraphileMigrations, Logger } from 'graphile-worker'
import type { Pool } from 'pg'
import { GRAPHILE_SCHEMA } from './jobs/constants.ts'

export { GRAPHILE_SCHEMA }

/** Same lock key family as `migrations.ts`; a different key so it can be taken after the drizzle migration releases its own. */
const GRAPHILE_LOCK_KEY = 7_403_003

/** Installs or upgrades the graphile_worker schema with the OWNER pool. Idempotent; safe to run concurrently (advisory lock). */
export async function installGraphileSchema(pool: Pool): Promise<void> {
  // graphile-worker warns on stderr when the pool has no error listener; an idle-client error must not crash a migration either.
  // graphile-worker also wants every checked-out client to have an error listener (it says so on stderr otherwise).
  if (pool.listenerCount('error') === 0) pool.on('error', () => undefined)
  if (pool.listenerCount('connect') === 0) pool.on('connect', (client) => client.on('error', () => undefined))
  const lock = await pool.connect()
  try {
    await lock.query('select pg_advisory_lock($1)', [GRAPHILE_LOCK_KEY])
    await runGraphileMigrations({ pgPool: pool, schema: GRAPHILE_SCHEMA, logger: new Logger(() => () => undefined) })
  } finally {
    await lock.query('select pg_advisory_unlock($1)', [GRAPHILE_LOCK_KEY]).catch(() => undefined)
    lock.release()
  }
}
