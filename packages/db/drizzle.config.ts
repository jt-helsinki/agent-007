import { defineConfig } from 'drizzle-kit'

// Generation only needs the schema files and the committed snapshots; it never connects to a database.
// Never `drizzle-kit push`: schema changes are generated migrations (or hand-written custom ones) appended to ./drizzle.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? 'postgres://unset' },
})
