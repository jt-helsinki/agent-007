// Upload limits shown to the owner. Browser copies of the server's real values: the web cap is `WEB_IMAGE_LIMITS.maxBytes` in
// src/server/image-derive.ts (a test compares them) and the per-product photo count is the server's 24 (`too_many_images`).
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
export const MAX_IMAGES = 24
export const MAX_UPLOAD_MB = Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)
export const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const

// Task C09 (decision #98): video. `MAX_VIDEO_UPLOAD_BYTES` is the DEFAULT web cap (the server's MEDIA_VIDEO_MAX_MB can differ: the server is
// authoritative and answers `video_too_large`; this is only the early, advisory check). A product holds at most MAX_IMAGES photos AND videos together.
export const MAX_VIDEO_UPLOAD_BYTES = 200 * 1024 * 1024
export const MAX_VIDEO_UPLOAD_MB = Math.round(MAX_VIDEO_UPLOAD_BYTES / 1024 / 1024)
export const ACCEPTED_VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'] as const
const VIDEO_EXTENSIONS = ['mp4', 'mov', 'webm'] as const
/** Types AND extensions for the file picker (some systems report an empty type for .mov / .webm). */
export const ACCEPTED_MEDIA_TYPES = [...ACCEPTED_TYPES, ...ACCEPTED_VIDEO_TYPES, ...VIDEO_EXTENSIONS.map((e) => `.${e}`)] as const

/** Whether the browser should send this file as a video (raw body). Only picks the upload path: the server decides the real type from the bytes. */
export function isVideoFile(file: Pick<File, 'type' | 'name'>): boolean {
  if ((ACCEPTED_VIDEO_TYPES as readonly string[]).includes(file.type)) return true
  if (file.type && file.type !== 'application/octet-stream') return false
  return (VIDEO_EXTENSIONS as readonly string[]).includes(file.name.split('.').pop()?.toLowerCase() ?? '')
}
