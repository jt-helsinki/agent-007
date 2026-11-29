// CLI behind scripts/drop-test-db.sh: drops one test database and its _empty scratch copy. Usage: drop-test-db.ts <name> [--default]
// The owner URL comes from DATABASE_URL (the script loads it from apps/web/.env); it is never printed.
import { dropTestDatabase } from './testing.ts'

const args = process.argv.slice(2)
const allowDefault = args.includes('--default')
const name = args.find((a) => !a.startsWith('--'))
if (!name || !process.env.DATABASE_URL) {
  console.error('usage: drop-test-db.ts <name> [--default] (DATABASE_URL must be set)')
  process.exit(2)
}
try {
  await dropTestDatabase(process.env.DATABASE_URL, name, allowDefault)
  console.log(`dropped ${name} and ${name}_empty (if they existed)`)
} catch (error) {
  console.error(error instanceof Error ? error.message : 'drop failed')
  process.exit(1)
}
