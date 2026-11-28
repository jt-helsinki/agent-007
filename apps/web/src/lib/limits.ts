// Upload limits shown to the owner. Browser copies of the server's real values: the web cap is `WEB_IMAGE_LIMITS.maxBytes` in
// src/server/image-derive.ts (a test compares them) and the per-product photo count is the server's 24 (`too_many_images`).
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024
export const MAX_IMAGES = 24
export const MAX_UPLOAD_MB = Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)
export const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const
