export type ImageMime = 'image/jpeg' | 'image/png' | 'image/webp'

export interface ImageLimits {
  maxBytes: number
  maxWidth: number
  maxHeight: number
  /** width * height; the decompression-bomb guard. Checked from the header, before any decoder runs. */
  maxPixels: number
  /**
   * Optional lower pixel limit for formats whose decoder needs much more memory per pixel: progressive JPEG (SOF2), interlaced PNG
   * (Adam7) and lossless WebP (VP8L). Checked from the header with the same rule as `maxPixels`, before any decoder runs.
   */
  maxPixelsHeavy?: number
}

/**
 * The one set of limits for uploads AND derivation: 25 MiB, 12000 px a side, 24 million pixels. The pixel limit is what the
 * derivation memory was measured for (docs/storage.md, memory); raising it needs a new measurement.
 */
export const DEFAULT_IMAGE_LIMITS: ImageLimits = {
  maxBytes: 25 * 1024 * 1024,
  maxWidth: 12000,
  maxHeight: 12000,
  maxPixels: 24_000_000,
  // Task C03 (docs/storage.md, Memory): progressive JPEG, interlaced PNG and lossless WebP peaked at 485 to 509 MB (24 MP noisy input,
  // arm64 macOS, whole thread-deriver process) against about 380 MB for baseline JPEG; with Graphile, pg and two download buffers that
  // leaves little margin in 768m, so these formats are limited to 16 MP (about 405 MB by the linear fit). Phones write baseline JPEG.
  maxPixelsHeavy: 16_000_000,
}

export type ImageRejection = 'empty' | 'too_large' | 'unsupported_type' | 'truncated' | 'corrupt' | 'dimensions_too_large' | 'extension_mismatch'

export class ImageRejectedError extends Error {
  readonly reason: ImageRejection
  constructor(reason: ImageRejection) {
    super(reason)
    this.name = 'ImageRejectedError'
    this.reason = reason
  }
}

export interface ImageInfo {
  mime: ImageMime
  width: number
  height: number
  /** Canonical extension for the detected type. */
  ext: 'jpg' | 'png' | 'webp'
}

const EXT_FOR: Record<ImageMime, ImageInfo['ext']> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }
const ALIASES: Record<ImageInfo['ext'], string[]> = { jpg: ['jpg', 'jpeg'], png: ['png'], webp: ['webp'] }

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const startsWith = (b: Uint8Array, sig: number[]) => b.length >= sig.length && sig.every((v, i) => b[i] === v)
const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n))

/**
 * Pure. Detects the type from magic bytes (never the file name), reads the pixel size from the header, checks the limits and
 * that the file is complete (the JPEG EOI or PNG IEND marker must be the last bytes, so trailing data is refused as
 * `truncated`; only zero padding after a JPEG EOI is tolerated). SVG, GIF, HTML, animated WebP and everything else is `unsupported_type`. This does NOT decode pixels;
 * `deriveImage` calls it before decoding and checks the decoded size again.
 * `declaredExt` (optional, from a file name) must agree with the detected type.
 */
export function inspectImage(bytes: Uint8Array, limits: ImageLimits = DEFAULT_IMAGE_LIMITS, declaredExt?: string): ImageInfo {
  if (bytes.length === 0) throw new ImageRejectedError('empty')
  if (bytes.length > limits.maxBytes) throw new ImageRejectedError('too_large')
  let parsed: { mime: ImageMime; width: number; height: number; heavy: boolean }
  if (startsWith(bytes, PNG_SIG)) parsed = { mime: 'image/png', ...parsePng(bytes) }
  else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) parsed = { mime: 'image/jpeg', ...parseJpeg(bytes) }
  else if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') parsed = { mime: 'image/webp', ...parseWebp(bytes) }
  else throw new ImageRejectedError('unsupported_type')
  const { width, height } = parsed
  if (width < 1 || height < 1) throw new ImageRejectedError('corrupt')
  if (width > limits.maxWidth || height > limits.maxHeight || width * height > limits.maxPixels) throw new ImageRejectedError('dimensions_too_large')
  if (parsed.heavy && limits.maxPixelsHeavy !== undefined && width * height > limits.maxPixelsHeavy) throw new ImageRejectedError('dimensions_too_large')
  const ext = EXT_FOR[parsed.mime]
  if (declaredExt !== undefined && !ALIASES[ext].includes(declaredExt.toLowerCase().replace(/^\./, ''))) throw new ImageRejectedError('extension_mismatch')
  return { mime: parsed.mime, width, height, ext }
}

function parsePng(b: Uint8Array) {
  if (b.length < 33 || ascii(b, 12, 4) !== 'IHDR') throw new ImageRejectedError('corrupt')
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const tail = b.subarray(b.length - 12)
  if (!(tail[0] === 0 && tail[1] === 0 && tail[2] === 0 && tail[3] === 0 && ascii(tail, 4, 4) === 'IEND')) throw new ImageRejectedError('truncated')
  return { width: v.getUint32(16), height: v.getUint32(20), heavy: b[28] === 1 }
}

function parseJpeg(b: Uint8Array) {
  let end = b.length
  while (end > 2 && b[end - 1] === 0) end--
  if (!(b[end - 2] === 0xff && b[end - 1] === 0xd9)) throw new ImageRejectedError('truncated')
  let i = 2
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) throw new ImageRejectedError('corrupt')
    const marker = b[i + 1]!
    if (marker === 0xff) { i++; continue }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    if (marker === 0xd9 || marker === 0xda) break
    const len = (b[i + 2]! << 8) | b[i + 3]!
    if (len < 2) throw new ImageRejectedError('corrupt')
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (i + 9 > b.length) throw new ImageRejectedError('truncated')
      return { height: (b[i + 5]! << 8) | b[i + 6]!, width: (b[i + 7]! << 8) | b[i + 8]!, heavy: marker !== 0xc0 && marker !== 0xc1 }
    }
    i += 2 + len
  }
  throw new ImageRejectedError('corrupt')
}

function parseWebp(b: Uint8Array) {
  if (b.length < 30) throw new ImageRejectedError('truncated')
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (v.getUint32(4, true) + 8 !== b.length) throw new ImageRejectedError('truncated')
  const kind = ascii(b, 12, 4)
  // VP8X flag 0x02 = animation. Animated WebP is refused: one frame would silently stand for the whole file.
  if (kind === 'VP8X' && (b[20]! & 0x02) !== 0) throw new ImageRejectedError('unsupported_type')
  if (kind === 'VP8X') {
    // Lossless data is a VP8L chunk after the VP8X header (and optional ICCP/ALPH chunks): find it to apply the heavy-format limit.
    let heavy = false
    for (let at = 30; at + 8 <= b.length; ) {
      if (ascii(b, at, 4) === 'VP8L') { heavy = true; break }
      at += 8 + v.getUint32(at + 4, true) + (v.getUint32(at + 4, true) & 1)
    }
    return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)), heavy }
  }
  if (kind === 'VP8L') {
    if (b[20] !== 0x2f) throw new ImageRejectedError('corrupt')
    const bits = v.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, heavy: true }
  }
  if (kind === 'VP8 ') {
    if (!(b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a)) throw new ImageRejectedError('corrupt')
    return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff, heavy: false }
  }
  throw new ImageRejectedError('corrupt')
}
