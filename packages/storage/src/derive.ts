import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { DEFAULT_IMAGE_LIMITS, ImageRejectedError, inspectImage, type ImageInfo, type ImageLimits, type ImageMime } from './inspect.ts'

/**
 * Import from `@marketplace/storage/derive` (NOT the package root): loading this module defines `globalThis.ImageData` when
 * missing and, on first use, compiles the codec WebAssembly. The root entry stays free of both.
 *
 * Pure derivative generation (jSquash, WebAssembly: no native binaries, no install scripts, Apache-2.0 packages).
 * Bytes in, re-encoded bytes out; no file or network access except reading the codec `.wasm` files shipped in the
 * installed packages. Every output is a fresh decode and encode, so EXIF, GPS, ICC profiles, comments and any other
 * metadata of the input are dropped. JPEG EXIF orientation is applied to the pixels before it is dropped.
 */

export interface VariantSpec {
  variant: string
  /** Longest edge in pixels. Never upscaled: a smaller image keeps its own size. */
  maxEdge: number
}

export const DEFAULT_VARIANTS: readonly VariantSpec[] = [
  { variant: 'thumb-320', maxEdge: 320 },
  { variant: 'web-1600', maxEdge: 1600 },
]

export interface DerivedVariant {
  variant: string
  mime: ImageMime
  ext: 'jpg' | 'png' | 'webp'
  width: number
  height: number
  bytes: Uint8Array
  sha256: string
  /** How the bytes were made, e.g. `v1|@jsquash/jpeg@1.6.0|box|q82`. A different recipe means a different output. */
  recipe: string
}

export interface DeriveResult {
  source: ImageInfo
  variants: DerivedVariant[]
}

interface Bitmap { data: Uint8ClampedArray; width: number; height: number }

const JPEG_QUALITY = 82
const WEBP_QUALITY = 80
const RECIPE_VERSION = 'v1'

// jSquash builds ImageData objects; Node has no ImageData global. A minimal stand-in is enough for the codecs.
if (typeof (globalThis as { ImageData?: unknown }).ImageData === 'undefined') {
  ;(globalThis as { ImageData?: unknown }).ImageData = class ImageData {
    data: Uint8ClampedArray
    width: number
    height: number
    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data
      this.width = width
      this.height = height
    }
  }
}

const req = createRequire(import.meta.url)
const packageDir = (name: string) => req.resolve(`${name}/package.json`).replace(/package\.json$/, '')
const version = (name: string): string => (req(`${name}/package.json`) as { version: string }).version
/** Pure function of the codec package version and settings; recorded with every variant. */
export function recipeFor(mime: ImageMime): string {
  if (mime === 'image/jpeg') return `${RECIPE_VERSION}|@jsquash/jpeg@${version('@jsquash/jpeg')}|box|q${JPEG_QUALITY}`
  if (mime === 'image/png') return `${RECIPE_VERSION}|@jsquash/png@${version('@jsquash/png')}|box|lossless`
  return `${RECIPE_VERSION}|@jsquash/webp@${version('@jsquash/webp')}|box|q${WEBP_QUALITY}`
}
const wasm = async (name: string, file: string) => WebAssembly.compile(await readFile(packageDir(name) + file))

interface Codecs {
  jpegDecode: (b: ArrayBuffer, o: { preserveOrientation: boolean }) => Promise<Bitmap>
  jpegEncode: (d: Bitmap, o: { quality: number }) => Promise<ArrayBuffer>
  pngDecode: (b: ArrayBuffer) => Promise<Bitmap>
  pngEncode: (d: Bitmap) => Promise<ArrayBuffer>
  webpDecode: (b: ArrayBuffer) => Promise<Bitmap>
  webpEncode: (d: Bitmap, o: { quality: number }) => Promise<ArrayBuffer>
}

let codecs: Promise<Codecs> | undefined
/** Loads the five WASM modules once. The non-SIMD WebP encoder is used on purpose so output does not depend on the CPU. */
function load(): Promise<Codecs> {
  codecs ??= (async () => {
    const [jd, je, pd, pe, wd] = await Promise.all([
      import('@jsquash/jpeg/decode.js'), import('@jsquash/jpeg/encode.js'),
      import('@jsquash/png/decode.js'), import('@jsquash/png/encode.js'),
      import('@jsquash/webp/decode.js'),
    ])
    const webpEnc = (await import('@jsquash/webp/codec/enc/webp_enc.js')).default as (o: object) => Promise<{ encode(d: Uint8ClampedArray, w: number, h: number, o: object): { buffer: ArrayBuffer } | null }>
    const { defaultOptions: webpDefaults } = await import('@jsquash/webp/meta.js')
    const [jdW, jeW, pdW, peW, wdW, weW] = await Promise.all([
      wasm('@jsquash/jpeg', 'codec/dec/mozjpeg_dec.wasm'), wasm('@jsquash/jpeg', 'codec/enc/mozjpeg_enc.wasm'),
      wasm('@jsquash/png', 'codec/pkg/squoosh_png_bg.wasm'), wasm('@jsquash/png', 'codec/pkg/squoosh_png_bg.wasm'),
      wasm('@jsquash/webp', 'codec/dec/webp_dec.wasm'),
      wasm('@jsquash/webp', 'codec/enc/webp_enc.wasm'),
    ])
    await jd.init(jdW)
    await je.init(jeW)
    await pd.init(pdW)
    await pe.init(peW)
    await wd.init(wdW)
    const wasmInstance = (m: WebAssembly.Module) => (imports: WebAssembly.Imports, cb: (i: WebAssembly.Instance) => void) => {
      const instance = new WebAssembly.Instance(m, imports)
      cb(instance)
      return instance.exports
    }
    const webpModule = await webpEnc({ noInitialRun: true, instantiateWasm: wasmInstance(weW) })
    return {
      jpegDecode: jd.default as Codecs['jpegDecode'],
      jpegEncode: je.default as unknown as Codecs['jpegEncode'],
      pngDecode: pd.default as Codecs['pngDecode'],
      pngEncode: pe.default as unknown as Codecs['pngEncode'],
      webpDecode: wd.default as Codecs['webpDecode'],
      webpEncode: async (d, o) => {
        const r = webpModule.encode(d.data, d.width, d.height, { ...webpDefaults, ...o })
        if (!r) throw new Error('webp encoder returned nothing')
        return r.buffer
      },
    }
  })()
  return codecs
}

/**
 * Area-average (box) downscale in plain TypeScript, alpha-weighted, deterministic. Used instead of @jsquash/resize because that
 * WebAssembly resizer needed about 30 bytes per source pixel extra (measured), which does not fit the worker's memory limit;
 * this one allocates only the output bitmap. Box filtering is the right filter for shrinking (no ringing, no aliasing).
 */
export function boxResize(src: Bitmap, width: number, height: number): Bitmap {
  const out = new Uint8ClampedArray(width * height * 4)
  const sx = src.width / width
  const sy = src.height / height
  const d = src.data
  for (let y = 0; y < height; y++) {
    const y0 = y * sy, y1 = (y + 1) * sy
    for (let x = 0; x < width; x++) {
      const x0 = x * sx, x1 = (x + 1) * sx
      let r = 0, g = 0, b = 0, a = 0, wsum = 0
      for (let j = Math.floor(y0); j < Math.min(src.height, Math.ceil(y1)); j++) {
        const wy = Math.min(j + 1, y1) - Math.max(j, y0)
        for (let i = Math.floor(x0); i < Math.min(src.width, Math.ceil(x1)); i++) {
          const w = wy * (Math.min(i + 1, x1) - Math.max(i, x0))
          const o = (j * src.width + i) * 4
          const wa = w * d[o + 3]!
          r += d[o]! * wa; g += d[o + 1]! * wa; b += d[o + 2]! * wa; a += wa; wsum += w
        }
      }
      const o = (y * width + x) * 4
      if (a > 0) { out[o] = r / a; out[o + 1] = g / a; out[o + 2] = b / a }
      out[o + 3] = wsum > 0 ? a / wsum : 0
    }
  }
  return { data: out, width, height }
}

const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer

/**
 * Decodes the input and produces each requested variant. Calls `inspectImage` FIRST, so type, size and the pixel limit are
 * enforced from the header before any decoder allocates memory. Throws `ImageRejectedError` for anything refused.
 */
export async function deriveImage(
  input: Uint8Array,
  options: { limits?: ImageLimits; variants?: readonly VariantSpec[]; declaredExt?: string } = {},
): Promise<DeriveResult> {
  const source = inspectImage(input, options.limits ?? DEFAULT_IMAGE_LIMITS, options.declaredExt)
  const specs = options.variants ?? DEFAULT_VARIANTS
  const c = await load()
  let bitmap: Bitmap
  try {
    // @jsquash/jpeg names this option backwards: `true` applies the EXIF orientation to the pixels (verified by a test).
    bitmap = source.mime === 'image/jpeg' ? await c.jpegDecode(ab(input), { preserveOrientation: true })
      : source.mime === 'image/png' ? await c.pngDecode(ab(input))
        : await c.webpDecode(ab(input))
  } catch {
    throw new ImageRejectedError('corrupt')
  }
  if (bitmap.width * bitmap.height > (options.limits ?? DEFAULT_IMAGE_LIMITS).maxPixels) throw new ImageRejectedError('dimensions_too_large')

  const variants: DerivedVariant[] = []
  for (const spec of specs) {
    const scale = Math.min(1, spec.maxEdge / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const pixels = scale === 1 ? bitmap : boxResize(bitmap, width, height)
    let out: ArrayBuffer
    try {
      out = source.mime === 'image/jpeg' ? await c.jpegEncode(pixels, { quality: JPEG_QUALITY })
        : source.mime === 'image/png' ? await c.pngEncode(pixels)
          : await c.webpEncode(pixels, { quality: WEBP_QUALITY })
    } catch {
      throw new ImageRejectedError('corrupt')
    }
    const bytes = new Uint8Array(out)
    variants.push({
      variant: spec.variant, mime: source.mime, ext: source.ext, width: pixels.width, height: pixels.height, bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'), recipe: recipeFor(source.mime),
    })
  }
  return { source, variants }
}
