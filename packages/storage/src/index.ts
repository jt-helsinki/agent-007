// Root entry: no WebAssembly, no globals. Image derivation lives at `@marketplace/storage/derive` (src/derive.ts).
export { StorageError, type StorageErrorCode } from './errors.ts'
export { validateKey, originalKey, derivativeKey, exportKey, KEY_ROOTS, MAX_KEY_LENGTH, type ImageKeyParts, type ExportKeyParts } from './keys.ts'
export type { Storage, PutOptions, PutResult, GetOptions, StatResult, ListEntry } from './types.ts'
export { FilesystemStorage, assertHardLinkSupport, type FilesystemStorageOptions } from './filesystem.ts'
export { putIfAbsentVerified } from './idempotent.ts'
export { findOrphans, deleteOrphans } from './orphans.ts'
export { imageResponseHeaders, mediaResponseHeaders, parseByteRange, MAX_RANGE_BYTES, SERVABLE_MIMES, type ServeInput, type ByteRange } from './serve.ts'
export { inspectImage, ImageRejectedError, DEFAULT_IMAGE_LIMITS, type ImageInfo, type ImageLimits, type ImageMime, type ImageRejection } from './inspect.ts'
export {
  inspectVideo, isVideoMime, VideoRejectedError, SERVABLE_VIDEO_MIMES, TELEGRAM_VIDEO_MAX_BYTES, DEFAULT_WEB_VIDEO_MAX_BYTES, VIDEO_HEAD_BYTES,
  type VideoInfo, type VideoLimits, type VideoMime, type VideoRejection,
} from './video.ts'
