// Regenerates the committed image fixtures (see test/fixtures/README.md). Deterministic for a given Node zlib and
// @jsquash/webp version. Run from packages/storage:  node test/make-fixtures.ts <output dir>   then diff with test/fixtures.
// photo.jpg is the one input it does not make (macOS `sips`, see the README); photo-exif-rotated.jpg is derived from it.
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'

const out = process.argv[2]
if (!out) throw new Error('usage: node test/make-fixtures.ts <output dir>')
const fixtures = join(import.meta.dirname, 'fixtures')
const W = 16, H = 8
/** The test image: red = 16x, green = 30y, blue = 128 (tests rely on this to check rotation). */
const rgb = (x: number, y: number) => [x * 16, y * 30, 128]

// --- PNG (photo.png, bomb.png) ------------------------------------------------------------------------------------------
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (b: Buffer) => { let r = 0xffffffff; for (const x of b) r = crcTable[(r ^ x) & 255]! ^ (r >>> 8); return (r ^ 0xffffffff) >>> 0 }
const pngChunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
  return Buffer.concat([len, td, c])
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ihdr = (w: number, h: number) => { const b = Buffer.alloc(13); b.writeUInt32BE(w, 0); b.writeUInt32BE(h, 4); b[8] = 8; b[9] = 2; return b }
const raw = Buffer.alloc((W * 3 + 1) * H)
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) raw.set(rgb(x, y), y * (W * 3 + 1) + 1 + x * 3)
writeFileSync(join(out, 'photo.png'), Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr(W, H)), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]))
// Header claims 60000 x 60000 (3.6 billion pixels); the data is 10 zero bytes. Only the header matters for the guard.
writeFileSync(join(out, 'bomb.png'), Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr(60000, 60000)), pngChunk('IDAT', deflateSync(Buffer.alloc(10))), pngChunk('IEND', Buffer.alloc(0))]))

// --- SVG ----------------------------------------------------------------------------------------------------------------
writeFileSync(join(out, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><script>alert(1)</script></svg>')

// --- JPEG with EXIF orientation 6, GPS-looking text and a comment (from photo.jpg) ---------------------------------------
const jpg = readFileSync(join(fixtures, 'photo.jpg'))
const parts: Buffer[] = [jpg.subarray(0, 2)]
for (let i = 2; i < jpg.length;) {
  const marker = jpg[i + 1]!
  if (marker === 0xda) { parts.push(jpg.subarray(i)); break }
  const len = jpg.readUInt16BE(i + 2)
  if (marker !== 0xe1) parts.push(jpg.subarray(i, i + 2 + len)) // drop the APP1 that sips wrote
  if (marker === 0xe0) {
    // TIFF (big endian), IFD0 with ONE entry: Orientation (0x0112), SHORT, count 1, value 6.
    const tiff = Buffer.alloc(26)
    tiff.write('MM', 0); tiff.writeUInt16BE(42, 2); tiff.writeUInt32BE(8, 4); tiff.writeUInt16BE(1, 8)
    tiff.writeUInt16BE(0x0112, 10); tiff.writeUInt16BE(3, 12); tiff.writeUInt32BE(1, 14); tiff.writeUInt16BE(6, 18)
    const app1 = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, Buffer.from('GPSLatitude=60.1699N GPSLongitude=24.9384E Serial=SN-12345')])
    const h1 = Buffer.from([0xff, 0xe1, 0, 0]); h1.writeUInt16BE(app1.length + 2, 2)
    const com = Buffer.from('camera-owner-secret')
    const h2 = Buffer.from([0xff, 0xfe, 0, 0]); h2.writeUInt16BE(com.length + 2, 2)
    parts.push(h1, app1, h2, com)
  }
  i += 2 + len
}
writeFileSync(join(out, 'photo-exif-rotated.jpg'), Buffer.concat(parts))

// --- WebP: lossy VP8 frame from the same pixels, wrapped with an EXIF chunk; and an animated file -----------------------
const req = createRequire(import.meta.url)
const webpDir = req.resolve('@jsquash/webp/package.json').replace(/package\.json$/, '')
const factory = (await import(join(webpDir, 'codec/enc/webp_enc.js'))).default
const { defaultOptions } = await import(join(webpDir, 'meta.js'))
const mod = await new WebAssembly.Module(readFileSync(join(webpDir, 'codec/enc/webp_enc.wasm')))
const enc = await factory({ noInitialRun: true, instantiateWasm: (imports: WebAssembly.Imports, cb: (i: WebAssembly.Instance) => void) => { const i = new WebAssembly.Instance(mod, imports); cb(i); return i.exports } })
const rgba = new Uint8ClampedArray(W * H * 4)
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) rgba.set([...rgb(x, y), 255], (y * W + x) * 4)
const simple = Buffer.from(enc.encode(rgba, W, H, { ...defaultOptions, quality: 90 }))
const vp8 = simple.subarray(12) // the 'VP8 ' chunk (header + data) after RIFF....WEBP
const riffChunk = (type: string, data: Buffer) => {
  const h = Buffer.alloc(8); h.write(type, 0, 'latin1'); h.writeUInt32LE(data.length, 4)
  return Buffer.concat([h, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)])
}
const riff = (chunks: Buffer[]) => {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks])
  const h = Buffer.alloc(8); h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(body.length, 4)
  return Buffer.concat([h, body])
}
const vp8x = (flags: number) => { const b = Buffer.alloc(10); b[0] = flags; b.writeUIntLE(W - 1, 4, 3); b.writeUIntLE(H - 1, 7, 3); return riffChunk('VP8X', b) }
const exif = Buffer.concat([Buffer.from('MM\0*\0\0\0\x08\0\0', 'latin1'), Buffer.from('GPSLatitude=60.1699N Serial=SN-12345')])
writeFileSync(join(out, 'photo.webp'), riff([vp8x(0x08), vp8, riffChunk('EXIF', exif)]))
const anmf = () => { const f = Buffer.alloc(16); f.writeUIntLE(W - 1, 6, 3); f.writeUIntLE(H - 1, 9, 3); f.writeUIntLE(100, 12, 3); return riffChunk('ANMF', Buffer.concat([f, vp8])) }
writeFileSync(join(out, 'animated.webp'), riff([vp8x(0x02), riffChunk('ANIM', Buffer.alloc(6)), anmf(), anmf()]))
