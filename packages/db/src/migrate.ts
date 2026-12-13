// CLI: `node src/migrate.ts [--ensure-app-role]`. Needs the OWNER connection in MIGRATION_DATABASE_URL, else DATABASE_URL (host dev reads
// apps/web/.env, Docker passes DATABASE_URL to the migrate service; the Railway worker's pre-deploy command has the app role in DATABASE_URL and the
// owner url in MIGRATION_DATABASE_URL, task H10, decision #152). The worker bundle (apps/worker/vite.config.ts) builds this file as dist/migrate.js. It applies the drizzle migrations, then installs/upgrades the graphile_worker schema.
// With --ensure-app-role it then creates/updates the least-privilege role (grants on public and graphile_worker) from
// APP_DB_PASSWORD. Prints no connection string and no password.
import { Pool } from 'pg'
import { assertValidAppPassword, ensureAppRole } from './app-role.ts'
import { installGraphileSchema } from './graphile.ts'
import { runMigrations } from './migrations.ts'

const withRole = process.argv.includes('--ensure-app-role')
const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL
if (!url) {
  console.error('MIGRATION_DATABASE_URL or DATABASE_URL is not set (the owner connection). Copy apps/web/.env.example to apps/web/.env.')
  process.exit(1)
}
if (withRole) {
  try {
    assertValidAppPassword(process.env.APP_DB_PASSWORD)
    if (process.env.APP_DB_PASSWORD === decodeURIComponent(new URL(url).password)) {
      throw new Error('APP_DB_PASSWORD must differ from the owner password.')
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'invalid APP_DB_PASSWORD')
    process.exit(1)
  }
}
const pool = new Pool({ connectionString: url, application_name: 'marketplace-migrate' })
try {
  await runMigrations(pool)
  console.log('migrations applied')
  // Graphile Worker's own schema (versioned by graphile-worker, not by drizzle). Owner connection only; before the role step so
  // the grants below cover it.
  await installGraphileSchema(pool)
  console.log('graphile worker schema ready')
  if (withRole) {
    await ensureAppRole(pool, process.env.APP_DB_PASSWORD)
    console.log('app role ready')
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'migration failed')
  process.exitCode = 1
} finally {
  await pool.end()
}
