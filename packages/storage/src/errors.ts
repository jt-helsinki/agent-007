export type StorageErrorCode =
  | 'invalid_key'
  | 'already_exists'
  | 'not_found'
  | 'too_large'
  | 'checksum_mismatch'
  | 'escape_attempt'
  | 'io_error'

/** Messages never contain file contents or filesystem paths; the key is a logical name and may appear. */
export class StorageError extends Error {
  readonly code: StorageErrorCode
  constructor(code: StorageErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'StorageError'
    this.code = code
  }
}
