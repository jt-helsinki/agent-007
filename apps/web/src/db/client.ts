import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { databaseUrl } from '../config'
import * as schema from './schema'

export type Db = NodePgDatabase<typeof schema>

let instance: Db | undefined

/** Lazy, so importing this module (for example during a build) never needs a database. */
export function getDb(): Db {
  instance ??= drizzle(new Pool({ connectionString: databaseUrl() }), { schema })
  return instance
}

export { schema }
