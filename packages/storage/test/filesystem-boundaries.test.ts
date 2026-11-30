// Mutation-testing additions (task C10): filesystem adapter edge cases, error codes and messages, temp cleanup, ranges, listing and sweeping.
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertHardLinkSupport, FilesystemStorage, StorageError } from '../src/index.ts'

const ws = '11111111-1111-4111-8111-111111111111'
const key = (n: number) => `originals/${ws}/22222222-2222-4222-8222-222222222222/00000000-0000-4000-8000-${String(n).padStart(12, '0')}.jpg`
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const body = Buffer.from('0123456789')

let dir: string
let root: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'storage-c10-'))
  root = join(dir, 'storage')
})
afterEach(() => rm(dir, { recursive: true, force: true }))
const tmpFiles = async () => readdir(join(root, 'tmp')).catch(() => [] as string[])
const fails = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(StorageError)
    return e as StorageError
  }
  throw new Error('expected a StorageError')
}
const read = async (s: { stream: Readable }) => Buffer.concat(await Array.fromAsync(s.stream)).toString()

describe('constructor and hard link check', () => {
  it('needs an absolute path without a NUL', () => {
    for (const bad of ['', 'relative/path', '\0/x', '/x\0y']) {
      expect(() => new FilesystemStorage(bad)).toThrow(expect.objectContaining({ code: 'invalid_key', message: 'storage root must be an absolute path' }))
    }
  })
  it('accepts a trailing slash and a lone slash is not stripped away', async () => {
    const s = new FilesystemStorage(`${root}/`)
    await s.put(key(1), body, { maxBytes: 100 })
    expect((await s.list()).map((e) => e.key)).toEqual([key(1)])
    expect(() => new FilesystemStorage('/')).not.toThrow()
  })
  it('assertHardLinkSupport validates the root, leaves nothing behind and passes on a normal disk', async () => {
    for (const bad of ['', 'relative', '\0/x']) {
      expect(await fails(assertHardLinkSupport(bad))).toMatchObject({ code: 'invalid_key', message: 'storage root must be an absolute path' })
    }
    await assertHardLinkSupport(root)
    expect(await tmpFiles()).toEqual([])
  })
  it('assertHardLinkSupport says so, without a path, when the root cannot be used', async () => {
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'tmp'), 'a file where the directory should be')
    const e = await fails(assertHardLinkSupport(root))
    expect(e).toMatchObject({ code: 'io_error', message: 'storage root does not support hard links' })
    expect(e.message).not.toContain(root)
  })
})

describe('put', () => {
  it('refuses a bad maxBytes before touching the disk', async () => {
    const s = new FilesystemStorage(root)
    for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(await fails(s.put(key(1), body, { maxBytes }))).toMatchObject({ code: 'too_large', message: 'maxBytes must be a positive integer' })
    }
    await expect(stat(root)).rejects.toThrow()
  })
  it('refuses an empty body and a body over the cap by exactly one byte, leaving no temp file', async () => {
    const s = new FilesystemStorage(root)
    expect(await fails(s.put(key(1), new Uint8Array(), { maxBytes: 10 }))).toMatchObject({ code: 'too_large', message: 'empty body' })
    expect(await fails(s.put(key(1), body, { maxBytes: 9 }))).toMatchObject({ code: 'too_large' })
    expect((await s.put(key(1), body, { maxBytes: 10 })).bytes).toBe(10)
    expect(await tmpFiles()).toEqual([])
  })
  it('reads a stream of string chunks and several chunks, and counts them', async () => {
    const s = new FilesystemStorage(root)
    const r = await s.put(key(2), Readable.from(['01234', '56789'], { objectMode: false }), { maxBytes: 100 })
    expect(r).toEqual({ key: key(2), sha256: sha(body), bytes: 10 })
    expect(await read(await s.get(key(2)))).toBe('0123456789')
    expect(await fails(s.put(key(3), Readable.from([Buffer.from('012'), Buffer.from('3456789')]), { maxBytes: 9 }))).toMatchObject({ code: 'too_large' })
    expect(await tmpFiles()).toEqual([])
  })
  it('cleans up the temp file after every failure and reports the right code', async () => {
    const s = new FilesystemStorage(root)
    await s.put(key(1), body, { maxBytes: 100 })
    expect((await fails(s.put(key(1), body, { maxBytes: 100 }))).code).toBe('already_exists')
    expect((await fails(s.put(key(4), body, { maxBytes: 100, expectedSha256: sha('x') }))).code).toBe('checksum_mismatch')
    await s.put(key(4), body, { maxBytes: 100, expectedSha256: sha(body).toUpperCase() }) // the expected hash is case-insensitive
    expect(await tmpFiles()).toEqual([])
    expect(await s.exists(key(4))).toBe(true)
  })
  it('runs beforeFinalise after the data is on disk and before the link', async () => {
    const seen: string[] = []
    const s = new FilesystemStorage(root, { beforeFinalise: async () => { seen.push(`tmp:${(await tmpFiles()).length}`) } })
    await s.put(key(5), body, { maxBytes: 100 })
    expect(seen).toEqual(['tmp:1'])
    expect(await tmpFiles()).toEqual([])
  })
  it('a failing beforeFinalise removes the temp file and is reported as io_error', async () => {
    const s = new FilesystemStorage(root, { beforeFinalise: async () => { throw new Error('boom') } })
    expect(await fails(s.put(key(6), body, { maxBytes: 100 }))).toMatchObject({ code: 'io_error', message: 'io_error' })
    expect(await tmpFiles()).toEqual([])
  })
  it('a key path blocked by a file is an escape attempt', async () => {
    const s = new FilesystemStorage(root)
    await mkdir(join(root, 'originals'), { recursive: true })
    await writeFile(join(root, 'originals', ws), 'a file where the workspace directory belongs')
    expect((await fails(s.put(key(1), body, { maxBytes: 100 }))).code).toBe('escape_attempt')
    expect(await tmpFiles()).toEqual([])
  })
})

describe('get', () => {
  it('streams a range inclusively and refuses ranges outside the file', async () => {
    const s = new FilesystemStorage(root)
    await s.put(key(1), body, { maxBytes: 100 })
    expect(await read(await s.get(key(1), { range: { start: 2, end: 4 } }))).toBe('234')
    expect(await read(await s.get(key(1), { range: { start: 0, end: 0 } }))).toBe('0')
    expect(await read(await s.get(key(1), { range: { start: 9, end: 9 } }))).toBe('9')
    expect(await read(await s.get(key(1), { range: { start: 0, end: 9 } }))).toBe('0123456789')
    for (const range of [{ start: -1, end: 3 }, { start: 3, end: 2 }, { start: 0, end: 10 }, { start: 1.5, end: 3 }, { start: 0, end: 2.5 }, { start: Number.NaN, end: 3 }, { start: 0, end: Number.NaN }]) {
      expect(await fails(s.get(key(1), { range }))).toMatchObject({ code: 'io_error', message: 'range outside the file' })
    }
  })
  it('streams everything without a range, and verifies the hash (case-insensitively) before returning', async () => {
    const s = new FilesystemStorage(root)
    await s.put(key(1), body, { maxBytes: 100 })
    const got = await s.get(key(1))
    expect(got.bytes).toBe(10)
    expect(await read(got)).toBe('0123456789')
    expect(await read(await s.get(key(1), { verifySha256: sha(body).toUpperCase() }))).toBe('0123456789')
    expect((await fails(s.get(key(1), { verifySha256: sha('nope') }))).code).toBe('checksum_mismatch')
  })
  it('verifies a file larger than one read buffer', async () => {
    const s = new FilesystemStorage(root)
    const big = Buffer.alloc(200 * 1024, 7)
    await s.put(key(2), big, { maxBytes: big.length })
    const got = await s.get(key(2), { verifySha256: sha(big) })
    expect(got.bytes).toBe(big.length)
    got.stream.destroy()
    expect((await fails(s.get(key(2), { verifySha256: sha('x') }))).code).toBe('checksum_mismatch')
  })
  it('a missing file, a directory and a symlink leaf are not_found; a symlinked parent is an escape attempt', async () => {
    const s = new FilesystemStorage(root)
    expect((await fails(s.get(key(9)))).code).toBe('not_found')
    await mkdir(join(root, key(8)), { recursive: true })
    expect((await fails(s.get(key(8)))).code).toBe('not_found')
    await s.put(key(1), body, { maxBytes: 100 })
    const leaf = join(root, key(7))
    await symlink(join(root, key(1)), leaf)
    expect((await fails(s.get(key(7)))).code).toBe('not_found')
    expect(await s.stat(key(7))).toBeNull()
    expect(await s.exists(key(7))).toBe(false)
    expect(await s.delete(key(7))).toBe(false)
    await rm(join(root, 'originals', ws, '22222222-2222-4222-8222-222222222222'), { recursive: true })
    await symlink(dir, join(root, 'originals', ws, '22222222-2222-4222-8222-222222222222'))
    expect((await fails(s.get(key(1)))).code).toBe('escape_attempt')
  })
})

describe('stat, exists, delete and list', () => {
  it('stat is null for a missing key or a directory, exists follows it, and a missing directory chain is null', async () => {
    const s = new FilesystemStorage(root)
    expect(await s.stat(key(1))).toBeNull()
    await mkdir(join(root, key(2)), { recursive: true })
    expect(await s.stat(key(2))).toBeNull()
    expect(await s.exists(key(2))).toBe(false)
    await s.put(key(1), body, { maxBytes: 100 })
    expect(await s.stat(key(1))).toEqual({ bytes: 10, mtimeMs: expect.any(Number) })
    expect(await s.exists(key(1))).toBe(true)
  })
  it('delete removes a file once, never a directory, and reports false when there is nothing', async () => {
    const s = new FilesystemStorage(root)
    expect(await s.delete(key(1))).toBe(false)
    await s.put(key(1), body, { maxBytes: 100 })
    await mkdir(join(root, key(2)), { recursive: true })
    expect(await s.delete(key(2))).toBe(false)
    expect((await stat(join(root, key(2)))).isDirectory()).toBe(true)
    expect(await s.delete(key(1))).toBe(true)
    expect(await s.delete(key(1))).toBe(false)
    expect(await s.exists(key(1))).toBe(false)
  })
  it('list is empty for a new root, sorted by key, includes only regular files under the two roots, and skips symlinks', async () => {
    const s = new FilesystemStorage(root)
    expect(await s.list()).toEqual([])
    await s.put(key(3), body, { maxBytes: 100 })
    await s.put(key(1), Buffer.from('ab'), { maxBytes: 100 })
    const derivative = `derivatives/${ws}/22222222-2222-4222-8222-222222222222/00000000-0000-4000-8000-000000000001/thumb.webp`
    await s.put(derivative, Buffer.from('abc'), { maxBytes: 100 })
    await symlink(join(root, key(1)), join(root, `originals/${ws}/link.jpg`))
    await writeFile(join(root, 'stray.txt'), 'x')
    const list = await s.list()
    expect(list).toEqual([
      { key: derivative, bytes: 3, mtimeMs: expect.any(Number) },
      { key: key(1), bytes: 2, mtimeMs: expect.any(Number) },
      { key: key(3), bytes: 10, mtimeMs: expect.any(Number) },
    ])
    const real = await stat(join(root, key(1)))
    expect(list.find((e) => e.key === key(1))?.mtimeMs).toBe(real.mtimeMs)
  })
})

describe('sweepTmp', () => {
  const age = async (path: string, ms: number, now: number) => utimes(path, new Date(now - ms), new Date(now - ms))
  it('is 0 when there is no tmp directory', async () => {
    expect(await new FilesystemStorage(root).sweepTmp(1000)).toBe(0)
  })
  it('removes .part files at least maxAgeMs old (inclusive), keeps younger ones, other names and directories', async () => {
    const s = new FilesystemStorage(root)
    await s.put(key(1), body, { maxBytes: 100 })
    const tmp = join(root, 'tmp')
    const now = Date.now()
    await writeFile(join(tmp, 'old.part'), 'x')
    await writeFile(join(tmp, 'exact.part'), 'x')
    await writeFile(join(tmp, 'young.part'), 'x')
    await writeFile(join(tmp, 'other.txt'), 'x')
    await mkdir(join(tmp, 'dir.part'))
    await age(join(tmp, 'old.part'), 5000, now)
    await age(join(tmp, 'exact.part'), 1000, now)
    await age(join(tmp, 'young.part'), 999, now)
    await age(join(tmp, 'other.txt'), 9000, now)
    await utimes(join(tmp, 'dir.part'), new Date(now - 9000), new Date(now - 9000))
    expect(await s.sweepTmp(1000, now)).toBe(2)
    expect((await readdir(tmp)).sort()).toEqual(['dir.part', 'other.txt', 'young.part'])
    expect(await readFile(join(root, key(1)), 'utf8')).toBe('0123456789')
  })
  it('defaults the clock to now', async () => {
    const s = new FilesystemStorage(root)
    await mkdir(join(root, 'tmp'), { recursive: true })
    await writeFile(join(root, 'tmp', 'a.part'), 'x')
    expect(await s.sweepTmp(60_000)).toBe(0)
    await utimes(join(root, 'tmp', 'a.part'), new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
    expect(await s.sweepTmp(60_000)).toBe(1)
  })
})
