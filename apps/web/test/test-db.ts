import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { schema } from '@marketplace/db'

export function openTestDb() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  return { db: drizzle(pool, { schema }), pool, close: () => pool.end() }
}
