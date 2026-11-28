import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertHardLinkSupport, deleteOrphans, FilesystemStorage, findOrphans, putIfAbsentVerified, StorageError } from '../src/index.ts'

const ws = '11111111-1111-4111-8111-111111111111'
const key = (n: number) => `originals/${ws}/22222222-2222-4222-8222-222222222222/00000000-0000-4000-8000-${String(n).padStart(12, '0')}.jpg`
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const body = Buffer.from('hello image bytes')

let dir: string
let root: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'storage-test-'))
  root = join(dir, 'storage')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const tmpFiles = async () => readdir(join(root, 'tmp')).catch(() => [] as string[])
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof StorageError ? e.code : `other:${String(e)}`))

describe('put and get', () => {
  it('stores bytes, returns sha256 and size, leaves no temp file, and reads back', async () => {
    const s = new FilesystemStorage(root)
    const r = await s.put(key(1), body, { maxBytes: 1000 })
    expect(r).toEqual({ key: key(1), sha256: sha(body), bytes: body.length })
    expect(await tmpFiles()).toEqual([])
    const got = await s.get(key(1), { verifySha256: r.sha256 })
    expect(got.bytes).toBe(body.length)
    expect(Buffer.concat(await Array.fromAsync(got.stream))).toEqual(body)
    expect(await s.exists(key(1))).toBe(true)
    expect((await s.stat(key(1)))?.bytes).toBe(body.length)
    expect(await s.list()).toEqual([{ key: key(1), bytes: body.length, mtimeMs: expect.any(Number) }])
  })

  it('accepts a stream', async () => {
    const s = new FilesystemStorage(root)
    const r = await s.put(key(2), Readable.from([Buffer.from('ab'), Buffer.from('cd')]), { maxBytes: 10 })
    expect(r.sha256).toBe(sha('abcd'))
  })

  it('never overwrites an existing key and keeps the original bytes', async () => {
    const s = new FilesystemStorage(root)
    await s.put(key(1), body, { maxBytes: 1000 })
    expect(await code(s.put(key(1), Buffer.from('different'), { maxBytes: 1000 }))).toBe('already_exists')
    expect(Buffer.concat(await Array.fromAsync((await s.get(key(1))).stream))).toEqual(body)
    expect(await tmpFiles()).toEqual([])
  })

  it('enforces the size cap and stores nothing', async () => {
    const s = new FilesystemStorage(root)
    expect(await code(s.put(key(1), Buffer.alloc(11), { maxBytes: 10 }))).toBe('too_large')
    expect(await code(s.put(key(1), Readable.from([Buffer.alloc(6), Buffer.alloc(6)]), { maxBytes: 10 }))).toBe('too_large')
    expect(await s.exists(key(1))).toBe(false)
    expect(await tmpFiles()).toEqual([])
  })

  it('rejects an expected checksum that does not match', async () => {
    const s = new FilesystemStorage(root)
    expect(await code(s.put(key(1), body, { maxBytes: 1000, expectedSha256: sha('other') }))).toBe('checksum_mismatch')
    expect(await s.exists(key(1))).toBe(false)
    expect(await s.put(key(1), body, { maxBytes: 1000, expectedSha256: sha(body).toUpperCase() })).toMatchObject({ bytes: body.length })
  })

  it('a failure between temp write and finalise leaves no final file (crash simulation)', async () => {
    const s = new FilesystemStorage(root, { beforeFinalise: () => { throw new Error('simulated crash') } })
    expect(await code(s.put(key(1), body, { maxBytes: 1000 }))).toBe('io_error')
    expect(await s.exists(key(1))).toBe(false)
    expect(await s.list()).toEqual([])
    expect(await tmpFiles()).toEqual([])
  })

  it('a hard crash (no cleanup) leaves only a temp file, which the sweep removes after the age limit', async () => {
    const s = new FilesystemStorage(root)
    await s.list()
    await mkdir(join(root, 'tmp'), { recursive: true })
    const stale = join(root, 'tmp', 'dead.part')
    const fresh = join(root, 'tmp', 'live.part')
    await writeFile(stale, 'x')
    await writeFile(fresh, 'x')
    const old = new Date(Date.now() - 5 * 3600_000)
    await utimes(stale, old, old)
    expect(await s.list()).toEqual([])
    expect(await s.sweepTmp(3600_000)).toBe(1)
    expect(await tmpFiles()).toEqual(['live.part'])
  })

  it('detects corruption on read when asked to verify', async () => {
    const s = new FilesystemStorage(root)
    const r = await s.put(key(1), body, { maxBytes: 1000 })
    await writeFile(join(root, key(1)), 'tampered', { flag: 'w' })
    expect(await code(s.get(key(1), { verifySha256: r.sha256 }))).toBe('checksum_mismatch')
    expect(await code(s.get(key(9)))).toBe('not_found')
  })

  it('two concurrent puts of one key: exactly one wins, the other gets already_exists, no temp files, bytes intact', async () => {
    const s = new FilesystemStorage(root)
    const a = Buffer.alloc(256 * 1024, 0x61)
    const b = Buffer.alloc(256 * 1024, 0x62)
    const results = await Promise.allSettled([s.put(key(1), a, { maxBytes: 1e6 }), s.put(key(1), b, { maxBytes: 1e6 })])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(rejected).toHaveLength(1)
    expect(((rejected[0] as PromiseRejectedResult).reason as StorageError).code).toBe('already_exists')
    expect(await tmpFiles()).toEqual([])
    const stored = Buffer.concat(await Array.fromAsync((await s.get(key(1))).stream))
    expect(stored.equals(a) || stored.equals(b)).toBe(true)
  })

  it('delete removes one object and reports a missing one', async () => {
    const s = new FilesystemStorage(root)
    await s.put(key(1), body, { maxBytes: 1000 })
    expect(await s.delete(key(1))).toBe(true)
    expect(await s.delete(key(1))).toBe(false)
  })
})

describe('traversal and symlinks', () => {
  it('refuses invalid keys on every operation', async () => {
    const s = new FilesystemStorage(root)
    for (const k of ['../x', '/etc/passwd', 'originals/../../x', 'tmp/a.part']) {
      expect(await code(s.put(k, body, { maxBytes: 100 }))).toBe('invalid_key')
      expect(await code(s.get(k))).toBe('invalid_key')
      expect(await code(s.stat(k))).toBe('invalid_key')
      expect(await code(s.delete(k))).toBe('invalid_key')
    }
  })

  it('refuses a symlinked directory that points outside the root, without writing outside', async () => {
    const outside = join(dir, 'outside')
    await mkdir(outside)
    const s = new FilesystemStorage(root)
    await s.list()
    await symlink(outside, join(root, 'originals'))
    expect(await code(s.put(`originals/${ws}/f.jpg`, body, { maxBytes: 100 }))).toBe('escape_attempt')
    expect(await readdir(outside)).toEqual([])
    expect(await code(s.get(`originals/f.jpg`))).toBe('escape_attempt')
  })

  it('does not serve or list a symlinked file that points outside the root', async () => {
    const secret = join(dir, 'secret.txt')
    await writeFile(secret, 'secret')
    const s = new FilesystemStorage(root)
    await s.put(key(1), body, { maxBytes: 1000 })
    await symlink(secret, join(root, 'originals', ws, 'link.jpg'))
    expect(await code(s.get(`originals/${ws}/link.jpg`))).toBe('not_found')
    expect(await s.exists(`originals/${ws}/link.jpg`)).toBe(false)
    expect((await s.list()).map((e) => e.key)).toEqual([key(1)])
  })

  it('refuses a leaf swapped to a symlink after the directory check (O_NOFOLLOW on open)', async () => {
    const secret = join(dir, 'secret.txt')
    await writeFile(secret, 'secret')
    const s = new FilesystemStorage(root, {
      beforeOpen: async (k) => {
        await rm(join(root, k))
        await symlink(secret, join(root, k))
      },
    })
    await new FilesystemStorage(root).put(key(1), body, { maxBytes: 1000 })
    expect(await code(s.get(key(1)))).toBe('not_found')
    expect(await code(s.get(key(1), { verifySha256: sha('secret') }))).toBe('not_found')
  })

  it('requires an absolute root', () => {
    expect(() => new FilesystemStorage('relative/dir')).toThrow()
  })

  it('error messages do not contain filesystem paths', async () => {
    const s = new FilesystemStorage(root)
    const e = await s.get(key(5)).catch((x) => x as Error)
    expect(String((e as Error).message)).not.toContain(dir)
  })
})

describe('orphans', () => {
  it('lists disk objects without a known row (pure) and deletes only old orphans, never known keys', async () => {
    const s = new FilesystemStorage(root)
    for (const n of [1, 2, 3, 4]) await s.put(key(n), body, { maxBytes: 1000 })
    const old = new Date(Date.now() - 48 * 3600_000)
    for (const n of [1, 2]) await utimes(join(root, key(n)), old, old)
    const known = new Set([key(1), key(3)])
    const orphans = findOrphans(await s.list(), known)
    expect(orphans.map((o) => o.key)).toEqual([key(2), key(4)])
    // key(2) is old, key(4) is young (could be an upload whose row is not committed yet)
    expect(await deleteOrphans(s, orphans, new Set([...known, key(2)]), { olderThanMs: 24 * 3600_000 })).toEqual([])
    expect(await deleteOrphans(s, orphans, known, { olderThanMs: 24 * 3600_000 })).toEqual([key(2)])
    // a known key passed in by mistake is never deleted, even when old
    expect(await deleteOrphans(s, [{ key: key(1), bytes: 1, mtimeMs: 0 }], known, { olderThanMs: 1 })).toEqual([])
    expect((await s.list()).map((e) => e.key)).toEqual([key(1), key(3), key(4)])
  })

  it('requires a positive age', async () => {
    const s = new FilesystemStorage(root)
    await expect(deleteOrphans(s, [], new Set(), { olderThanMs: 0 })).rejects.toThrow()
    // @ts-expect-error olderThanMs is required
    await expect(deleteOrphans(s, [], new Set(), {})).rejects.toThrow()
  })
})

describe('putIfAbsentVerified', () => {
  it('a second run with the same bytes succeeds without writing; different bytes are refused', async () => {
    const s = new FilesystemStorage(root)
    const derived = `derivatives/${ws}/22222222-2222-4222-8222-222222222222/00000000-0000-4000-8000-000000000001/thumb-320.jpg`
    const run = async () => [await putIfAbsentVerified(s, key(1), body, sha(body)), await putIfAbsentVerified(s, derived, Buffer.from('thumb'), sha('thumb'))]
    expect((await run()).map((r) => r.created)).toEqual([true, true])
    expect((await run()).map((r) => r.created)).toEqual([false, false])
    expect((await s.list()).map((e) => e.key)).toEqual([derived, key(1)])
    expect(await code(putIfAbsentVerified(s, key(1), Buffer.from('other'), sha('other')))).toBe('checksum_mismatch')
    expect(await code(putIfAbsentVerified(s, key(2), body, sha('other')))).toBe('checksum_mismatch')
    expect(await s.exists(key(2))).toBe(false)
  })
})

describe('assertHardLinkSupport', () => {
  it('passes on a local directory and leaves nothing behind', async () => {
    await assertHardLinkSupport(root)
    expect(await tmpFiles()).toEqual([])
  })
  it('fails without naming a path when the root cannot be used', async () => {
    await writeFile(join(dir, 'file'), 'x')
    const e = await assertHardLinkSupport(join(dir, 'file')).catch((x) => x as StorageError)
    expect((e as StorageError).code).toBe('io_error')
    expect((e as StorageError).message).not.toContain(dir)
    await expect(assertHardLinkSupport('relative')).rejects.toThrow()
  })
})
