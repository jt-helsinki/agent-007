// Video inspection (task C09, decision #98). PURE: container signature and size only. Nothing is decoded, demuxed, probed or
// extracted (no duration, no poster, no metadata); the stored file is the original and the browser plays it. The type comes from the
// container magic bytes, NEVER from a declared MIME type or a file name:
//  - ISO base media (mp4, mov): a leading `ftyp` box whose MAJOR brand names the family (`qt  ` = QuickTime/mov, the common MPEG-4
//    brands = mp4). HEIC/AVIF (`heic`, `mif1`, `avif`), audio-only (`M4A `), 3GPP and every other brand are `unsupported_type`.
//  - EBML (webm): the EBML magic, then the DocType element of the header must be exactly `webm` (`matroska`/mkv is refused).
// Only the first `VIDEO_HEAD_BYTES` are looked at, so a caller that streams may pass just that prefix plus the total size.
/** The only video content types ever stored or served. Mirrors VIDEO_MIMES in @marketplace/domain (the storage package imports nothing of ours; a web test compares the two). */
export const VIDEO_MIMES = ['video/mp4', 'video/quicktime', 'video/webm'] as const
export type VideoMime = (typeof VIDEO_MIMES)[number]
export type VideoRejection = 'empty' | 'too_large' | 'unsupported_type'

export class VideoRejectedError extends Error {
  readonly reason: VideoRejection
  constructor(reason: VideoRejection) {
    super(reason)
    this.name = 'VideoRejectedError'
    this.reason = reason
  }
}

export interface VideoLimits {
  maxBytes: number
}

/** Telegram's Bot API download limit is 20 MB; 20 MiB is used so a file Telegram still serves is never refused here. */
export const TELEGRAM_VIDEO_MAX_BYTES = 20 * 1024 * 1024
/** Default web upload cap (configurable by the web app: `MEDIA_VIDEO_MAX_MB`). */
export const DEFAULT_WEB_VIDEO_MAX_BYTES = 200 * 1024 * 1024
/** How many leading bytes `inspectVideo` reads. */
export const VIDEO_HEAD_BYTES = 4096

export interface VideoInfo {
  mime: VideoMime
  /** Canonical extension for the detected type (used in the storage key and the download name). */
  ext: 'mp4' | 'mov' | 'webm'
}

/** Content types the app stores and serves as video; the same list as the CHECK constraint on product_images. */
export const SERVABLE_VIDEO_MIMES: readonly VideoMime[] = VIDEO_MIMES

const EXT_FOR: Record<VideoMime, VideoInfo['ext']> = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' }
const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4VH', 'M4VP', 'mmp4', 'dash', 'F4V '])

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n))

/** True for a type a declared MIME / file name may promise: used only to refuse early, never to decide the type. */
export const isVideoMime = (mime: string): mime is VideoMime => (VIDEO_MIMES as readonly string[]).includes(mime)

/**
 * Detects the container from `head` (at least the first bytes of the file) and checks the size. `totalBytes` is the size of the
 * WHOLE file (defaults to `head.length`). Throws `VideoRejectedError`.
 */
export function inspectVideo(head: Uint8Array, limits: VideoLimits, totalBytes: number = head.length): VideoInfo {
  if (head.length === 0 || totalBytes <= 0) throw new VideoRejectedError('empty')
  if (totalBytes > limits.maxBytes) throw new VideoRejectedError('too_large')
  const mime = detect(head.subarray(0, VIDEO_HEAD_BYTES))
  if (!mime) throw new VideoRejectedError('unsupported_type')
  return { mime, ext: EXT_FOR[mime] }
}

function detect(b: Uint8Array): VideoMime | null {
  if (b.length >= 16 && ascii(b, 4, 4) === 'ftyp') return detectIsoBmff(b)
  if (b.length >= 8 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return detectWebm(b)
  return null
}

function detectIsoBmff(b: Uint8Array): VideoMime | null {
  const size = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0
  if (size !== 1 && size < 16) return null // a box smaller than header + major brand + minor version cannot be a real ftyp
  const major = ascii(b, 8, 4)
  if (major === 'qt  ') return 'video/quicktime'
  return MP4_BRANDS.has(major) ? 'video/mp4' : null
}

/** Reads an EBML variable-length integer at `at`: returns [value, length] or null. `keepMarker` keeps the length bit (element IDs). */
function vint(b: Uint8Array, at: number, keepMarker: boolean): [number, number] | null {
  const first = b[at]
  if (first === undefined || first === 0) return null
  let length = 1
  while ((first & (0x80 >> (length - 1))) === 0) length++
  if (length > 4 || at + length > b.length) return null // IDs are at most 4 bytes; sizes in the header are far below 2^28
  let value = keepMarker ? first : first & (0xff >> length)
  for (let i = 1; i < length; i++) value = value * 256 + b[at + i]!
  return [value, length]
}

function detectWebm(b: Uint8Array): VideoMime | null {
  const size = vint(b, 4, false)
  if (!size) return null
  let at = 4 + size[1]
  const end = Math.min(b.length, at + size[0])
  while (at < end) {
    const id = vint(b, at, true)
    if (!id) return null
    const len = vint(b, at + id[1], false)
    if (!len) return null
    const start = at + id[1] + len[1]
    if (start + len[0] > end) return null
    if (id[0] === 0x4282) return ascii(b, start, len[0]) === 'webm' ? 'video/webm' : null // DocType
    at = start + len[0]
  }
  return null
}
