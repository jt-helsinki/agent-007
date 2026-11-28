import { StorageError } from './errors.ts'
import type { ListEntry, Storage } from './types.ts'

/** Pure: stored objects that no database row refers to. `knownKeys` must include every original AND derivative key. */
export function findOrphans(entries: Iterable<ListEntry>, knownKeys: ReadonlySet<string>): ListEntry[] {
  const out: ListEntry[] = []
  for (const e of entries) if (!knownKeys.has(e.key)) out.push(e)
  return out.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
}

/**
 * Explicit, never scheduled by default. An upload writes its file BEFORE its database row, so a young file without a row
 * may be an upload in progress: only objects whose modification time is at least `olderThanMs` before `now` are deleted
 * (re-checked with a fresh stat right before deleting, not taken from the listing). Each key is also re-checked against
 * `knownKeys`. Returns the keys actually deleted.
 */
export async function deleteOrphans(
  storage: Storage,
  orphans: readonly ListEntry[],
  knownKeys: ReadonlySet<string>,
  options: { olderThanMs: number; now?: number },
): Promise<string[]> {
  if (!Number.isFinite(options.olderThanMs) || options.olderThanMs <= 0) throw new StorageError('io_error', 'olderThanMs must be a positive number')
  const cutoff = (options.now ?? Date.now()) - options.olderThanMs
  const deleted: string[] = []
  for (const { key } of orphans) {
    if (knownKeys.has(key)) continue
    const current = await storage.stat(key)
    if (current === null || current.mtimeMs > cutoff) continue
    if (await storage.delete(key)) deleted.push(key)
  }
  return deleted
}
