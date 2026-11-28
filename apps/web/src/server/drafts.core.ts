import { and, asc, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { spikeDraft } from '../db/schema'

export type DraftRow = typeof spikeDraft.$inferSelect
export type UpdateResult = { ok: true; row: DraftRow } | { ok: false; reason: 'stale_version' | 'not_found' }

/**
 * Plain data functions, kept free of TanStack Start so Vitest can run them against real PostgreSQL.
 * The server functions in drafts.ts are thin, validated wrappers around these.
 */
export async function listDrafts(db: Db): Promise<DraftRow[]> {
  return db.select().from(spikeDraft).orderBy(asc(spikeDraft.updatedAt), asc(spikeDraft.id))
}

export async function createDraft(db: Db, title: string): Promise<DraftRow> {
  const [row] = await db.insert(spikeDraft).values({ title }).returning()
  if (!row) throw new Error('insert returned no row')
  return row
}

/** Optimistic concurrency: the write only lands when the caller saw the current version. */
export async function updateDraft(
  db: Db,
  input: { id: string; title: string; expectedVersion: number },
): Promise<UpdateResult> {
  const rows = await db
    .update(spikeDraft)
    .set({ title: input.title, version: sql`${spikeDraft.version} + 1`, updatedAt: sql`now()` })
    .where(and(eq(spikeDraft.id, input.id), eq(spikeDraft.version, input.expectedVersion)))
    .returning()
  const row = rows[0]
  if (row) return { ok: true, row }
  // Benign race: a row deleted between the UPDATE and this SELECT reads as stale_version, not not_found.
  const exists = await db.select({ id: spikeDraft.id }).from(spikeDraft).where(eq(spikeDraft.id, input.id))
  return { ok: false, reason: exists.length > 0 ? 'stale_version' : 'not_found' }
}
