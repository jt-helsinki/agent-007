import { StorageError } from './errors.ts'
import type { PutResult, Storage } from './types.ts'

/**
 * Idempotent write for at-least-once jobs (derivatives, retried uploads with a fixed key): stores `bytes` under `key`, or,
 * when the key already exists, proves the stored file has the same sha256 and treats that as success. A different stored
 * file is `checksum_mismatch` (never overwritten). `created` says whether this call wrote the file.
 */
export async function putIfAbsentVerified(storage: Storage, key: string, bytes: Uint8Array, sha256: string): Promise<PutResult & { created: boolean }> {
  try {
    const r = await storage.put(key, bytes, { maxBytes: Math.max(1, bytes.byteLength), expectedSha256: sha256 })
    return { ...r, created: true }
  } catch (e) {
    if (!(e instanceof StorageError) || e.code !== 'already_exists') throw e
  }
  const { stream, bytes: size } = await storage.get(key, { verifySha256: sha256 })
  stream.destroy()
  return { key, sha256: sha256.toLowerCase(), bytes: size, created: false }
}
