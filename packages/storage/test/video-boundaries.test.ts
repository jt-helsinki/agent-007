// Mutation-testing additions (task C10): every brand, the EBML header walk and the size rules of inspectVideo.
import { describe, expect, it } from 'vitest'
import { inspectVideo, isVideoMime, SERVABLE_VIDEO_MIMES, VIDEO_HEAD_BYTES, VIDEO_MIMES, VideoRejectedError } from '../src/video.ts'

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0))
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
const box = (major: string, size = 24, total = 32) => {
  const b = new Uint8Array(total)
  b.set([...u32(size), ...ascii('ftyp'), ...ascii(major)])
  return b
}
const LIMIT = { maxBytes: 1 << 20 }
const outcome = (head: Uint8Array, total?: number, limits = LIMIT) => {
  try {
    const info = inspectVideo(head, limits, total)
    return `${info.mime}/${info.ext}`
  } catch (e) {
    expect(e).toBeInstanceOf(VideoRejectedError)
    expect((e as Error).name).toBe('VideoRejectedError')
    expect((e as Error).message).toBe((e as VideoRejectedError).reason)
    return (e as VideoRejectedError).reason
  }
}

// EBML: magic, one-byte size, then the given elements.
const el = (id: number[], payload: number[]) => [...id, 0x80 | payload.length, ...payload]
const docType = (t: string) => el([0x42, 0x82], ascii(t))
const ebml = (elements: number[], declared = elements.length, tail: number[] = []) => Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | declared, ...elements, ...tail])

describe('constants', () => {
  it('lists the three types', () => {
    expect([...VIDEO_MIMES]).toEqual(['video/mp4', 'video/quicktime', 'video/webm'])
    expect(SERVABLE_VIDEO_MIMES).toEqual(VIDEO_MIMES)
    expect(VIDEO_HEAD_BYTES).toBe(4096)
    expect(['video/mp4', 'video/quicktime', 'video/webm'].every(isVideoMime)).toBe(true)
    expect(['video/ogg', 'image/png', '', 'VIDEO/MP4'].some(isVideoMime)).toBe(false)
  })
})

describe('ISO base media', () => {
  it.each(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'mp41', 'mp42', 'avc1', 'M4V ', 'M4VH', 'M4VP', 'mmp4', 'dash', 'F4V '])('%s is mp4', (brand) => {
    expect(outcome(box(brand))).toBe('video/mp4/mp4')
  })
  it('qt is mov', () => expect(outcome(box('qt  '))).toBe('video/quicktime/mov'))
  it.each(['heic', 'mif1', 'avif', 'M4A ', '3gp4', 'xxxx', 'QT  ', 'isoX'])('%s is not a video', (brand) => {
    expect(outcome(box(brand))).toBe('unsupported_type')
  })
  it('needs 16 bytes, ftyp at offset 4 and a plausible box size', () => {
    expect(outcome(box('isom', 24, 16))).toBe('video/mp4/mp4')
    expect(outcome(box('isom', 24, 15))).toBe('unsupported_type')
    const moved = box('isom')
    moved.set(ascii('ftyq'), 4)
    expect(outcome(moved)).toBe('unsupported_type')
    for (const size of [0, 2, 15]) expect(outcome(box('isom', size))).toBe('unsupported_type')
    for (const size of [1, 16, 17, 0xffffffff]) expect(outcome(box('isom', size))).toBe('video/mp4/mp4')
  })
})

describe('EBML (webm)', () => {
  it('accepts a webm DocType, also after other elements, and nothing else', () => {
    expect(outcome(ebml(docType('webm')))).toBe('video/webm/webm')
    expect(outcome(ebml([...el([0x42, 0x86], [1]), ...docType('webm')]))).toBe('video/webm/webm')
    expect(outcome(ebml(docType('matroska')))).toBe('unsupported_type')
    expect(outcome(ebml(docType('webx')))).toBe('unsupported_type')
    expect(outcome(ebml(el([0x42, 0x86], [1])))).toBe('unsupported_type') // no DocType at all
    expect(outcome(ebml([]))).toBe('unsupported_type')
  })
  it('needs the whole 4-byte magic and 8 bytes', () => {
    for (const k of [0, 1, 2, 3]) {
      const b = ebml(docType('webm'))
      b[k] = 0x00
      expect(outcome(b)).toBe('unsupported_type')
    }
    expect(outcome(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0, 0]))).toBe('unsupported_type')
  })
  it('reads variable-length sizes and refuses malformed ones', () => {
    const good = docType('webm')
    // two-byte and four-byte size fields
    expect(outcome(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x40, good.length, ...good]))).toBe('video/webm/webm')
    expect(outcome(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x10, 0, 0, good.length, ...good]))).toBe('video/webm/webm')
    expect(outcome(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x08, 0, 0, 0, good.length, ...good]))).toBe('unsupported_type') // five bytes
    expect(outcome(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x06, ...good]))).toBe('unsupported_type') // zero first byte
    expect(outcome(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x10, 0, 0]))).toBe('unsupported_type') // size cut off by the end
    // a four-byte element id (0x1A45DFA3-like) and a size that runs off the buffer
    expect(outcome(ebml([0x1f, 0x43, 0xb6, 0x75, 0x81, 0, ...docType('webm')]))).toBe('video/webm/webm')
    expect(outcome(ebml([0x08, 0x42, 0x82, 0x84, ...ascii('webm')]))).toBe('unsupported_type') // five-byte id
    expect(outcome(ebml([0x42, 0x82]))).toBe('unsupported_type') // id with no length
    expect(outcome(ebml([0x42]))).toBe('unsupported_type') // id cut off
    expect(outcome(ebml([0x42, 0x82, 0x00, ...ascii('webm')]))).toBe('unsupported_type') // zero length byte
  })
  it('the DocType must fit inside the declared header size', () => {
    const dt = docType('webm')
    expect(outcome(ebml(dt, dt.length))).toBe('video/webm/webm') // ends exactly at the declared end
    expect(outcome(ebml(dt, dt.length - 1, [0]))).toBe('unsupported_type') // declared header one byte too short
    expect(outcome(ebml(dt, dt.length + 5))).toBe('video/webm/webm') // declared longer than the buffer: the buffer end applies
    expect(outcome(ebml([0x42, 0x82, 0x88, ...ascii('webm')], 7))).toBe('unsupported_type') // DocType longer than what is there
    // a header element that overruns the declared header
    expect(outcome(ebml([...el([0x42, 0x86], [1, 2, 3, 4, 5, 6]), ...docType('webm')], 4))).toBe('unsupported_type')
  })
  it('stops at the declared end even when a webm DocType follows', () => {
    const first = el([0x42, 0x86], [1])
    expect(outcome(ebml([...first, ...docType('webm')], first.length))).toBe('unsupported_type')
  })
})

describe('inspectVideo sizes', () => {
  const mp4 = box('isom')
  it('is empty for no bytes or no size', () => {
    expect(outcome(new Uint8Array())).toBe('empty')
    expect(outcome(mp4, 0)).toBe('empty')
    expect(outcome(mp4, -1)).toBe('empty')
    expect(outcome(mp4, 1)).toBe('video/mp4/mp4')
  })
  it('the byte limit applies to the whole file and is inclusive', () => {
    expect(outcome(mp4, 1000, { maxBytes: 1000 })).toBe('video/mp4/mp4')
    expect(outcome(mp4, 1001, { maxBytes: 1000 })).toBe('too_large')
    expect(outcome(mp4, undefined, { maxBytes: mp4.length })).toBe('video/mp4/mp4')
    expect(outcome(mp4, undefined, { maxBytes: mp4.length - 1 })).toBe('too_large')
  })
  it('only the first 4096 bytes are looked at', () => {
    const dt = docType('webm')
    const padding = [0x42, 0x86, ...Array.from({ length: 1 }, () => 0x81), 1]
    const filler = Array.from({ length: VIDEO_HEAD_BYTES }, () => 0)
    const head = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20, 0x00, ...padding, ...filler, ...dt])
    expect(outcome(head, head.length)).toBe('unsupported_type')
  })
})
