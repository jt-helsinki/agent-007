import { sql } from 'drizzle-orm'
import type { Db } from '../client.ts'
import { GRAPHILE_SCHEMA } from './constants.ts'

/**
 * CRASH RECOVERY of Graphile's job locks.
 *
 * Verified in graphile-worker 0.18.0 (its source and docs): a job locked by a worker that dies WITHOUT unlocking it stays
 * locked for 4 HOURS before Graphile makes it available again. That interval is hard-coded in SQL (`resetLockedAt`); it is NOT
 * configurable. The documented remedy (`force_unlock_workers`, since v0.16) is to unlock the dead worker's jobs yourself once you
 * KNOW it is dead. `minResetLockedInterval`/`maxResetLockedInterval` only control how often Graphile sweeps (default 8 to 10
 * minutes), not the 4 hours.
 *
 * So the worker (one replica, holding a session advisory lock that proves no other worker is alive) calls this BEFORE it starts
 * taking jobs: every lock found belongs to a dead process, so all of them are released and the jobs run again immediately.
 * Never call it from anywhere that cannot prove that (web never does). The crashed attempt still counts in `attempts`.
 */
export async function releaseOrphanedLocks(db: Db): Promise<{ workers: string[]; jobs: number }> {
  const { rows } = await db.execute<{ locked_by: string; n: number }>(
    sql`select locked_by, count(*)::int as n from ${sql.identifier(GRAPHILE_SCHEMA)}.jobs where locked_by is not null group by locked_by`,
  )
  if (rows.length === 0) return { workers: [], jobs: 0 }
  const workers = rows.map((r) => r.locked_by)
  await db.execute(sql`select ${sql.identifier(GRAPHILE_SCHEMA)}.force_unlock_workers(ARRAY[${sql.join(workers.map((w) => sql`${w}`), sql`, `)}]::text[])`)
  return { workers, jobs: rows.reduce((sum, r) => sum + r.n, 0) }
}
