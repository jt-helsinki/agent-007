// Mutation-testing additions (task C10): exact headers and every branch of the Range parser and the validators.
import { describe, expect, it } from 'vitest'
import { imageResponseHeaders, MAX_RANGE_BYTES, mediaResponseHeaders, parseByteRange } from '../src/index.ts'

const sha = 'a'.repeat(64)
const CSP = "default-src 'none'; sandbox"

describe('imageResponseHeaders', () => {
  it('has exactly these headers', () => {
    expect(imageResponseHeaders({ mime: 'image/png', bytes: 12, sha256: sha })).toEqual({
      'Content-Type': 'image/png', 'Content-Length': '12', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline',
      'Cache-Control': 'private, max-age=0, must-revalidate', ETag: `"${sha}"`, 'Content-Security-Policy': CSP,
    })
  })
  it('accepts an empty file and refuses bad sizes and hashes', () => {
    expect(imageResponseHeaders({ mime: 'image/webp', bytes: 0, sha256: sha })?.['Content-Length']).toBe('0')
    for (const bytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(imageResponseHeaders({ mime: 'image/png', bytes, sha256: sha })).toBeNull()
    for (const bad of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), `${sha}\n`, `\n${sha}`, 'g'.repeat(64)]) {
      expect(imageResponseHeaders({ mime: 'image/png', bytes: 1, sha256: bad })).toBeNull()
    }
    expect(imageResponseHeaders({ mime: 'image/svg+xml', bytes: 1, sha256: sha })).toBeNull()
  })
})

describe('parseByteRange', () => {
  const r = (h: string | null | undefined, size = 1000) => parseByteRange(h, size)
  it('no usable header means none', () => {
    for (const h of [null, undefined, '', 'items=0-5', 'bytes0-5', ' items = 1-2', 'xbytes=0-1']) expect(r(h)).toEqual({ kind: 'none' })
  })
  it('a malformed or unsatisfiable range is unsatisfiable', () => {
    for (const h of ['bytes=', 'bytes=-', 'bytes=0-1,5-6', 'bytes=a-b', 'bytes=1', 'bytes=-0', 'bytes=1000-', 'bytes=1000-1001', 'bytes=5-2', 'bytes=1234567890123456-', 'bytes=0-1x']) {
      expect(r(h)).toEqual({ kind: 'unsatisfiable' })
    }
    expect(r('bytes=0-1', 0)).toEqual({ kind: 'unsatisfiable' })
    expect(r('bytes=-5', 0)).toEqual({ kind: 'unsatisfiable' })
    expect(r('bytes=0-1', -1)).toEqual({ kind: 'unsatisfiable' })
  })
  it('interprets closed, open and suffix ranges inclusively', () => {
    expect(r('bytes=0-0')).toEqual({ kind: 'range', start: 0, end: 0 })
    expect(r('bytes=0-499')).toEqual({ kind: 'range', start: 0, end: 499 })
    expect(r('bytes=999-')).toEqual({ kind: 'range', start: 999, end: 999 })
    expect(r('bytes=500-')).toEqual({ kind: 'range', start: 500, end: 999 })
    expect(r('bytes=990-5000')).toEqual({ kind: 'range', start: 990, end: 999 })
    expect(r('bytes=-100')).toEqual({ kind: 'range', start: 900, end: 999 })
    expect(r('bytes=-5000')).toEqual({ kind: 'range', start: 0, end: 999 })
    expect(r('bytes=-1')).toEqual({ kind: 'range', start: 999, end: 999 })
    expect(r('bytes=5-5', 6)).toEqual({ kind: 'range', start: 5, end: 5 })
  })
  it('tolerates case, spaces and surrounding whitespace', () => {
    expect(r('  BYTES = 1-2  ')).toEqual({ kind: 'range', start: 1, end: 2 })
    expect(r('bytes= 3-4')).toEqual({ kind: 'range', start: 3, end: 4 })
    expect(r('bytes =3-4')).toEqual({ kind: 'range', start: 3, end: 4 })
  })
  it('never answers more than MAX_RANGE_BYTES', () => {
    const size = MAX_RANGE_BYTES * 3
    expect(r('bytes=0-', size)).toEqual({ kind: 'range', start: 0, end: MAX_RANGE_BYTES - 1 })
    expect(r(`bytes=10-${size}`, size)).toEqual({ kind: 'range', start: 10, end: 10 + MAX_RANGE_BYTES - 1 })
    expect(r(`bytes=0-${MAX_RANGE_BYTES - 1}`, size)).toEqual({ kind: 'range', start: 0, end: MAX_RANGE_BYTES - 1 })
    expect(r('bytes=-5', size)).toEqual({ kind: 'range', start: size - 5, end: size - 1 })
  })
})

describe('mediaResponseHeaders', () => {
  const input = { mime: 'video/mp4', bytes: 1000, sha256: sha }
  it('has exactly these headers, and Content-Range for a range', () => {
    const base = {
      'Content-Type': 'video/mp4', 'Content-Length': '1000', 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline',
      'Cache-Control': 'private, max-age=0, must-revalidate', ETag: `"${sha}"`, 'Content-Security-Policy': CSP,
    }
    expect(mediaResponseHeaders(input)).toEqual(base)
    expect(mediaResponseHeaders(input, { start: 10, end: 19 })).toEqual({ ...base, 'Content-Length': '10', 'Content-Range': 'bytes 10-19/1000' })
    expect(mediaResponseHeaders(input, { start: 0, end: 999 })?.['Content-Range']).toBe('bytes 0-999/1000')
    expect(mediaResponseHeaders(input, { start: 5, end: 5 })?.['Content-Length']).toBe('1')
  })
  it('refuses other mimes, empty files, bad hashes and bad ranges', () => {
    expect(mediaResponseHeaders({ ...input, mime: 'image/png' })).toBeNull()
    expect(mediaResponseHeaders({ ...input, bytes: 0 })).toBeNull()
    expect(mediaResponseHeaders({ ...input, bytes: 1.5 })).toBeNull()
    expect(mediaResponseHeaders({ ...input, bytes: -1 })).toBeNull()
    for (const bad of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), `${sha}\n`, `\n${sha}`]) expect(mediaResponseHeaders({ ...input, sha256: bad })).toBeNull()
    for (const range of [{ start: -1, end: 5 }, { start: 5, end: 4 }, { start: 0, end: 1000 }, { start: 1.5, end: 5 }, { start: 0, end: 5.5 }, { start: Number.NaN, end: 5 }, { start: 0, end: Number.NaN }]) {
      expect(mediaResponseHeaders(input, range)).toBeNull()
    }
    expect(mediaResponseHeaders(input, { start: 0, end: 0 })).not.toBeNull()
  })
})
