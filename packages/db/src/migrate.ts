// CLI: `node src/migrate.ts [--ensure-app-role]`. Needs DATABASE_URL = the OWNER connection (host dev reads apps/web/.env,
// Docker passes it to the migrate service). With --ensure-app-role it then creates/updates the least-privilege role from
// APP_DB_PASSWORD. Prints no connection string and no password.
import { Pool } from 'pg'
import { assertValidAppPassword, ensureAppRole } from './app-role.ts'
import { runMigrations } from './migrations.ts'

const withRole = process.argv.includes('--ensure-app-role')
const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is not set (the owner connection). Copy apps/web/.env.example to apps/web/.env.')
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
