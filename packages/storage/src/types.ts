import type { Readable } from 'node:stream'

export interface PutOptions {
  /** Hard cap in bytes; the write is aborted and nothing is stored when exceeded. */
  maxBytes: number
  /** When given, a mismatch aborts the write (`checksum_mismatch`). */
  expectedSha256?: string
}

export interface PutResult {
  key: string
  sha256: string
  bytes: number
}

export interface GetOptions {
  /** Re-hash the stored file before returning a stream; throws `checksum_mismatch` on a difference. */
  verifySha256?: string
  /** Task C09: stream only bytes `start`..`end` (both inclusive, 0 <= start <= end < size). The route validates the range against the row's size first. */
  range?: { start: number; end: number }
}

export interface ListEntry {
  key: string
  bytes: number
  mtimeMs: number
}

export interface StatResult {
  bytes: number
  mtimeMs: number
}

/** Objects are immutable: `put` never overwrites. Keys come from `keys.ts`. */
export interface Storage {
  put(key: string, body: Readable | Uint8Array, options: PutOptions): Promise<PutResult>
  get(key: string, options?: GetOptions): Promise<{ stream: Readable; bytes: number }>
  stat(key: string): Promise<StatResult | null>
  exists(key: string): Promise<boolean>
  /** Removes one object. Returns false when it did not exist. Callers decide when this is allowed (see docs/storage.md). */
  delete(key: string): Promise<boolean>
  /** Every stored object (not temp files, not symlinks), sorted by key, with size and modification time. */
  list(): Promise<ListEntry[]>
}
