import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { fileURLToPath } from 'node:url'
import type { Pool } from 'pg'

/** The committed, append-only migrations (never edit, squash or regenerate an applied one; never `drizzle-kit push`). */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../drizzle', import.meta.url))

/** Session-level advisory lock key shared by every migration runner (host `pnpm db:migrate`, the migrate service, tests). */
const MIGRATION_LOCK_KEY = 7_403_001

/**
 * Applies pending migrations with the OWNER connection. Same bookkeeping table as `drizzle-kit migrate`. A session advisory
 * lock on a dedicated connection serialises concurrent runs (for example `pnpm db:migrate` while `stack:up` migrates), so two
 * runners cannot interleave. drizzle-orm applies ALL pending migrations in ONE transaction (see docs/agents/data-and-domain.md, Data model).
 */
export async function runMigrations(pool: Pool): Promise<void> {
  const lock = await pool.connect()
  try {
    await lock.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_KEY])
    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS_FOLDER })
  } finally {
    await lock.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined)
    lock.release()
  }
}
