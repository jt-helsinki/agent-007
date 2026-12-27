// The Etsy adapter's photo source (task E04a): reads a listing photo from the private store on behalf of an account. Three rules:
//  - ONLY the `web-1600` derivative is ever sent. It is JPEG or PNG, small enough for Etsy, and re-encoded with EXIF, GPS and colour profile dropped. The ORIGINAL keeps
//    that metadata, so it is never a fallback: an image whose derivation failed is `not_found` (the owner sees "could not be read"), one still waiting is `unavailable` (retry);
//  - the image must lie in the workspace of the account the read is for (`getProductImageForAccount`), so another workspace's id looks like an unknown one;
//  - the stored hash is verified while reading, and nothing here puts an id, key or path in an error or a log line (the reader returns codes only).
import { createHash } from 'node:crypto'
import { getProductImageForAccount, parseImageVariants, type Db } from '@marketplace/db'
import type { MediaReader } from '@marketplace/etsy'
import type { Storage } from '@marketplace/storage'

export const ETSY_PHOTO_VARIANT = 'web-1600'
/** Etsy takes at most 10 MiB per photo (the adapter checks it too). */
const MAX_PHOTO_BYTES = 10 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function createStorageMediaReader(deps: { db: Db; storage: Storage | null }): MediaReader {
  return {
    async read(imageId, signal, accountId) {
      if (accountId === undefined || !UUID.test(accountId) || !UUID.test(imageId)) return { ok: false, code: 'not_found' }
      try {
        if (signal?.aborted) return { ok: false, code: 'unavailable' }
        const row = await getProductImageForAccount(deps.db, accountId, imageId)
        if (!row || row.mediaKind !== 'image') return { ok: false, code: 'not_found' }
        const variant = parseImageVariants(row.variants).find((v) => v.variant === ETSY_PHOTO_VARIANT)
        if (!variant) return { ok: false, code: row.uploadState === 'failed' ? 'not_found' : 'unavailable' }
        if (!variant.key.startsWith(`derivatives/${row.workspaceId}/${row.productId}/${row.id}/`)) return { ok: false, code: 'not_found' }
        if ((variant.mime !== 'image/jpeg' && variant.mime !== 'image/png') || variant.bytes > MAX_PHOTO_BYTES) return { ok: false, code: 'not_found' }
        if (!deps.storage) return { ok: false, code: 'unavailable' }
        const { stream } = await deps.storage.get(variant.key)
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of stream) {
          total += (chunk as Buffer).length
          if (total > variant.bytes) {
            stream.destroy()
            return { ok: false, code: 'unavailable' }
          }
          chunks.push(chunk as Buffer)
        }
        const bytes = Buffer.concat(chunks)
        if (bytes.length !== variant.bytes || createHash('sha256').update(bytes).digest('hex') !== variant.sha256) return { ok: false, code: 'unavailable' }
        return { ok: true, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length), mimeType: variant.mime }
      } catch {
        return { ok: false, code: 'unavailable' }
      }
    },
  }
}
