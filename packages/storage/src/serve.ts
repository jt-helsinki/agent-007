/** Raster types the app serves. SVG and anything else is never served as an image. */
export const SERVABLE_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const

export interface ServeInput {
  /** Values from the product_images row, never from the request. */
  mime: string
  bytes: number
  sha256: string
}

/**
 * Pure helper for the authenticated image route (I05): headers for a response that streams a stored file. The route must
 * first authenticate, then look up product_images by id AND workspace, and only then read `storage_key` from that row.
 * Storage keys and paths are never taken from the request. Returns null for a mime that must not be served.
 */
export function imageResponseHeaders(input: ServeInput): Record<string, string> | null {
  if (!(SERVABLE_MIMES as readonly string[]).includes(input.mime)) return null
  if (!Number.isInteger(input.bytes) || input.bytes < 0 || !/^[0-9a-f]{64}$/.test(input.sha256)) return null
  return {
    'Content-Type': input.mime,
    'Content-Length': String(input.bytes),
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline',
    'Cache-Control': 'private, max-age=0, must-revalidate',
    ETag: `"${input.sha256}"`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
  }
}
