import { sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from '../client.ts'

/** The typed settings row the worker refreshes (N13/OPS01 read it: a stale `at` means the worker is down). */
export const WORKER_HEARTBEAT_KEY = 'worker.heartbeat'
export const workerHeartbeatSchema = z.object({ at: z.iso.datetime(), version: z.string().min(1).max(64) })
export type WorkerHeartbeat = z.infer<typeof workerHeartbeatSchema>

/**
 * Upserts `settings['worker.heartbeat']` = `{ at, version }` with the DATABASE clock. The settings table is per workspace, so this
 * writes nothing (returns false) until the workspace row exists (it is created at the first sign-in, `mirrorClerkUser`).
 */
export async function writeWorkerHeartbeat(db: Db, version: string): Promise<boolean> {
  const { rows } = await db.execute(sql`
    insert into settings (workspace_id, key, value)
    select id, ${WORKER_HEARTBEAT_KEY}::text,
           jsonb_build_object('at', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'version', ${version}::text)
    from workspaces limit 1
    on conflict (workspace_id, key) do update set value = excluded.value
    returning 1`)
  return rows.length > 0
}

/** The last heartbeat and its age by the database clock, or null when none was written or the stored value is malformed. */
export async function readWorkerHeartbeat(db: Db): Promise<(WorkerHeartbeat & { ageMs: number }) | null> {
  const { rows } = await db.execute<{ value: unknown; age_ms: number }>(
    sql`select value, (extract(epoch from (clock_timestamp() - updated_at)) * 1000)::float8 as age_ms from settings where key = ${WORKER_HEARTBEAT_KEY} limit 1`,
  )
  const row = rows[0]
  if (!row) return null
  const parsed = workerHeartbeatSchema.safeParse(row.value)
  return parsed.success ? { ...parsed.data, ageMs: Number(row.age_ms) } : null
}
