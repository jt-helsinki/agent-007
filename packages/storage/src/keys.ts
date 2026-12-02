import { StorageError } from './errors.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const EXT = /^[a-z0-9]{1,5}$/
const VARIANT = /^[a-z0-9][a-z0-9-]{0,31}$/
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export const KEY_ROOTS = ['originals', 'derivatives', 'exports'] as const
export const MAX_KEY_LENGTH = 512

/**
 * Accepts only `originals/...` or `derivatives/...` with at least one more segment, each segment starting with a letter
 * or digit. This rules out absolute paths, `.` and `..` segments, empty segments, backslashes, null bytes and the reserved
 * `tmp/` directory. Returns the key unchanged or throws `invalid_key`.
 */
export function validateKey(key: unknown): string {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) throw new StorageError('invalid_key')
  const parts = key.split('/')
  if (parts.length < 2 || !(KEY_ROOTS as readonly string[]).includes(parts[0]!)) throw new StorageError('invalid_key')
  for (const p of parts) if (!SEGMENT.test(p) || p.includes('..')) throw new StorageError('invalid_key')
  return key
}

export interface ImageKeyParts {
  workspaceId: string
  productId: string
  /** Random UUID chosen by the caller (crypto.randomUUID); the key is unguessable only if this is random. */
  imageId: string
  ext: string
}

function check(parts: ImageKeyParts) {
  for (const id of [parts.workspaceId, parts.productId, parts.imageId]) if (!UUID.test(id)) throw new StorageError('invalid_key')
  if (!EXT.test(parts.ext)) throw new StorageError('invalid_key')
}

/** `originals/<workspaceId>/<productId>/<imageId>.<ext>` */
export function originalKey(parts: ImageKeyParts): string {
  check(parts)
  return validateKey(`originals/${parts.workspaceId}/${parts.productId}/${parts.imageId}.${parts.ext}`)
}

/** `derivatives/<workspaceId>/<productId>/<imageId>/<variant>.<ext>` */
export function derivativeKey(parts: ImageKeyParts & { variant: string }): string {
  check(parts)
  if (!VARIANT.test(parts.variant)) throw new StorageError('invalid_key')
  return validateKey(`derivatives/${parts.workspaceId}/${parts.productId}/${parts.imageId}/${parts.variant}.${parts.ext}`)
}

export interface ExportKeyParts {
  workspaceId: string
  /** The `report_exports.id` (a database-generated random UUID, so the key is unguessable). */
  exportId: string
  ext: string
}

/** Task RPT03: `exports/<workspaceId>/<exportId>.<ext>`. One file per export row, never served directly (docs/storage.md). */
export function exportKey(parts: ExportKeyParts): string {
  for (const id of [parts.workspaceId, parts.exportId]) if (!UUID.test(id)) throw new StorageError('invalid_key')
  if (!EXT.test(parts.ext)) throw new StorageError('invalid_key')
  return validateKey(`exports/${parts.workspaceId}/${parts.exportId}.${parts.ext}`)
}
