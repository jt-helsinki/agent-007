// Synthetic video fixtures (task C09): a valid container SIGNATURE followed by filler. They are not playable videos; nothing in the
// code under test decodes anything, so a few hundred bytes are enough. Never a real video file in the repository.
export type VideoKind = 'mp4' | 'mov' | 'webm'

const u32 = (n: number) => Buffer.from([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])

/** ISO-BMFF: `ftyp` box (major brand, minor version, two compatible brands) then an `mdat` box of filler. */
function isoBmff(major: string, compat: string[], total: number, seed: number): Buffer {
  const ftyp = Buffer.concat([Buffer.from('ftyp'), Buffer.from(major, 'latin1'), u32(0x200), ...compat.map((c) => Buffer.from(c, 'latin1'))])
  const head = Buffer.concat([u32(ftyp.length + 4), ftyp])
  const mdatSize = Math.max(8, total - head.length)
  return Buffer.concat([head, u32(mdatSize), Buffer.from('mdat'), filler(mdatSize - 8, seed)])
}

/** EBML header with DocType `webm` (or `matroska` for the refusal test) then a Segment start and filler. */
export function ebml(docType: string, total: number, seed = 0): Buffer {
  const docTypeEl = Buffer.concat([Buffer.from([0x42, 0x82, 0x80 | docType.length]), Buffer.from(docType, 'latin1')])
  const version = Buffer.from([0x42, 0x86, 0x81, 0x01])
  const children = Buffer.concat([version, docTypeEl])
  const head = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | children.length]), children, Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])])
  return Buffer.concat([head, filler(Math.max(0, total - head.length), seed)])
}

export function filler(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length)
  let x = (seed * 2654435761 + 12345) >>> 0
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    out[i] = x >>> 24
  }
  return out
}

/** A synthetic video of `total` bytes (at least about 40) with a valid signature of `kind`; `seed` makes the bytes (and hash) unique. */
export function makeVideo(kind: VideoKind, total = 512, seed = 0): Buffer {
  switch (kind) {
    case 'mp4': return isoBmff('isom', ['isom', 'mp42'], total, seed)
    case 'mov': return isoBmff('qt  ', ['qt  '], total, seed)
    case 'webm': return ebml('webm', total, seed)
  }
}
export { isoBmff }
