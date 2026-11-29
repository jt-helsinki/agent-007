// Child process of the memory test: writes a noisy synthetic image (kind width height outfile) for media-memory.test.ts. Kinds: jpeg-prog, jpeg-base,
// png, png-interlaced, webp-lossless. Run in its own process so its encoder memory never pollutes the measurement of the deriver.
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import '@marketplace/storage/derive'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const req = createRequire(import.meta.url)
const dir = (n: string) => req.resolve(`${n}/package.json`).replace(/package\.json$/, '')
const wasm = (n: string, f: string) => WebAssembly.compile(readFileSync(dir(n) + f))
const je = await import('@jsquash/jpeg/encode.js')
await je.init(await wasm('@jsquash/jpeg', 'codec/enc/mozjpeg_enc.wasm'))
const jpegEncode = je.default as (d: ImageData, o: object) => Promise<ArrayBuffer>
const webpEnc = (await import('@jsquash/webp/codec/enc/webp_enc.js')).default as (o: object) => Promise<{ encode(d: Uint8ClampedArray, w: number, h: number, o: object): { buffer: ArrayBuffer } | null }>
const { defaultOptions } = await import('@jsquash/webp/meta.js')
const weW = await wasm('@jsquash/webp', 'codec/enc/webp_enc.wasm')
const mod = await webpEnc({ noInitialRun: true, instantiateWasm: (i: WebAssembly.Imports, cb: (x: WebAssembly.Instance) => void) => { const inst = new WebAssembly.Instance(weW, i); cb(inst); return inst.exports } })
const webpEncode = async (d: ImageData, o: object) => mod.encode(d.data, d.width, d.height, { ...defaultOptions, ...o })!.buffer
const [kind, w, h, out] = [process.argv[2]!, Number(process.argv[3]), Number(process.argv[4]), process.argv[5]!]
const data = new Uint8ClampedArray(w * h * 4)
let seed = 12345
for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
  const o = (y * w + x) * 4
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  const n = process.argv[2]!.startsWith('png') ? 0 : (seed >> 16) & 31
  data[o] = (x * 255 / w + n) & 255; data[o + 1] = (y * 255 / h + n) & 255; data[o + 2] = ((x + y) * 3 + n) & 255; data[o + 3] = 255
}
const img = { data, width: w, height: h, colorSpace: 'srgb' } as ImageData
if (kind === 'jpeg-prog') writeFileSync(out, Buffer.from(await jpegEncode(img, { quality: 85, progressive: true })))
else if (kind === 'jpeg-base') writeFileSync(out, Buffer.from(await jpegEncode(img, { quality: 85, progressive: false })))
else if (kind === 'webp-lossless') writeFileSync(out, Buffer.from(await webpEncode(img, { lossless: 1, quality: 60 } as never)))
else {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (b: Buffer) => { let r = 0xffffffff; for (const x of b) r = crcT[(r ^ x) & 255]! ^ (r >>> 8); return (r ^ 0xffffffff) >>> 0 }
  const chunk = (t: string, d: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const b = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(b)); return Buffer.concat([l, b, c]) }
  const parts: Buffer[] = []
  const passes = kind === 'png' ? [[0, 0, 1, 1]] : [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
  for (const [x0, y0, dx, dy] of passes as number[][]) {
    for (let y = y0!; y < h; y += dy!) {
      const n = Math.ceil((w - x0!) / dx!)
      if (n <= 0) continue
      const row = Buffer.alloc(1 + n * 3)
      for (let i = 0, x = x0!; x < w; x += dx!, i++) { const o = (y * w + x) * 4; row[1 + i * 3] = data[o]!; row[2 + i * 3] = data[o + 1]!; row[3 + i * 3] = data[o + 2]! }
      parts.push(row)
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[12] = kind === 'png' ? 0 : 1
  writeFileSync(out, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(parts), { level: 1 })), chunk('IEND', Buffer.alloc(0))]))
}
