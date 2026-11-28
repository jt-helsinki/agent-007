import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import * as schema from './schema/index.ts'

export type Db = NodePgDatabase<typeof schema>
/** The transaction handle passed to `db.transaction(async (tx) => ...)`. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
/** Repositories accept either, so the same function runs standalone or inside a caller's transaction. */
export type DbOrTx = Db | Tx

export type DbOptions = {
  /** Shows in pg_stat_activity (for example web, worker, migrate). Default: DB_APPLICATION_NAME or `marketplace`. */
  applicationName?: string
  /** Pool size. Default 10 (the app role is limited to 20 connections across web and worker). */
  max?: number
}

let instance: Db | undefined

/**
 * Wraps a pool the caller owns (the worker shares one bounded pool between Graphile Worker and its handlers). The caller is
 * responsible for the pool's `error` listener, `application_name` and closing it.
 */
export function dbFromPool(pool: Pool): Db {
  return drizzle(pool, { schema })
}

/**
 * Lazy, so importing this module (for example during a build) never needs a database. The first call fixes the options.
 * Statement and idle-transaction timeouts are NOT set here: they are role settings of marketplace_app (ensure-app-role).
 */
export function getDb(options: DbOptions = {}): Db {
  if (!instance) {
    const pool = new Pool({
      connectionString: databaseUrl(),
      application_name: options.applicationName ?? process.env.DB_APPLICATION_NAME ?? 'marketplace',
      max: options.max ?? 10,
    })
    // An idle client can error (for example the server restarts). Without a listener Node would crash the process;
    // log one redacted line (the SQLSTATE or error name only: messages can carry connection details) and let the pool reconnect.
    pool.on('error', (error: Error & { code?: string }) => {
      console.error(`database pool error (${error.code ?? error.name})`)
    })
    instance = dbFromPool(pool)
  }
  return instance
}

/** Web and worker use the least-privilege app role (DATABASE_URL in Docker); host dev and tests use the owner URL. */
export function databaseUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error('DATABASE_URL is not set. Copy apps/web/.env.example to apps/web/.env and run `pnpm db:up`.')
  }
  return url
}

export { schema }
