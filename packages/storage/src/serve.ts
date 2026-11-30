import { SERVABLE_VIDEO_MIMES } from './video.ts'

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

/** Largest body one `Range` answer carries (task C09): a longer (or open-ended) range is cut to this and answered 206; the player asks again. */
export const MAX_RANGE_BYTES = 8 * 1024 * 1024

export type ByteRange = { start: number; end: number }

/**
 * Pure. Interprets a `Range` request header for a file of `size` bytes. `none` = no usable header (a unit other than `bytes` is
 * ignored per RFC 9110): answer 200 with the whole file. `unsatisfiable` = answer 416 (malformed, more than one range, or start
 * beyond the end). `range` = answer 206 with `start..end` INCLUSIVE, never longer than `MAX_RANGE_BYTES`.
 */
export function parseByteRange(header: string | null | undefined, size: number): { kind: 'none' } | { kind: 'unsatisfiable' } | ({ kind: 'range' } & ByteRange) {
  // Stryker disable next-line ConditionalExpression,StringLiteral: an empty header is trimmed to '' and fails the `bytes=` test below, which also answers none
  if (header === null || header === undefined || header === '') return { kind: 'none' }
  const trimmed = header.trim()
  if (!/^bytes\s*=/i.test(trimmed)) return { kind: 'none' }
  // Stryker disable next-line Regex: the line above already proved the header starts with `bytes`, so the leading anchor here changes nothing
  const m = /^bytes\s*=\s*(\d{0,15})-(\d{0,15})$/i.exec(trimmed) // a single range only: a comma never matches
  // Stryker disable next-line ConditionalExpression,StringLiteral,EqualityOperator: each of these cases is answered unsatisfiable by a later check anyway (suffix 0, start at or beyond the size)
  if (!m || (m[1] === '' && m[2] === '') || size <= 0) return { kind: 'unsatisfiable' }
  let start: number
  let end: number
  if (m[1] === '') {
    const suffix = Number(m[2])
    // Stryker disable next-line ConditionalExpression: a zero suffix gives start = size, which the start >= size check below refuses
    if (suffix === 0) return { kind: 'unsatisfiable' }
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  // Stryker disable next-line ConditionalExpression,EqualityOperator: start equal to size is also caught by end < start, because end is capped at size - 1
  if (start >= size || end < start) return { kind: 'unsatisfiable' }
  return { kind: 'range', start, end: Math.min(end, start + MAX_RANGE_BYTES - 1) }
}

/**
 * Headers for a stored VIDEO (task C09), same rules as `imageResponseHeaders` plus `Accept-Ranges: bytes`. `Content-Type` is only ever
 * one of the allowlisted video types, taken from the row. With `range` the headers are those of a 206 (`Content-Range`, the range
 * length as `Content-Length`). Null for a type that must not be served.
 */
export function mediaResponseHeaders(input: ServeInput, range?: ByteRange): Record<string, string> | null {
  if (!(SERVABLE_VIDEO_MIMES as readonly string[]).includes(input.mime)) return null
  if (!Number.isInteger(input.bytes) || input.bytes <= 0 || !/^[0-9a-f]{64}$/.test(input.sha256)) return null
  const headers: Record<string, string> = {
    'Content-Type': input.mime,
    'Content-Length': String(input.bytes),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline',
    'Cache-Control': 'private, max-age=0, must-revalidate',
    ETag: `"${input.sha256}"`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
  }
  if (range) {
    if (!Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < 0 || range.end < range.start || range.end >= input.bytes) return null
    headers['Content-Length'] = String(range.end - range.start + 1)
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${input.bytes}`
  }
  return headers
}
