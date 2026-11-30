// Mutation-testing additions (task C10): orphan listing order, the age cut-off, and idempotent writes.
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteOrphans, FilesystemStorage, findOrphans, putIfAbsentVerified, StorageError, type ListEntry, type Storage } from '../src/index.ts'

const entry = (key: string, mtimeMs = 0): ListEntry => ({ key, bytes: 1, mtimeMs })

describe('findOrphans', () => {
  it('returns the unknown entries sorted by key in code unit order', () => {
    const entries = [entry('originals/b'), entry('originals/B'), entry('originals/a'), entry('originals/known'), entry('derivatives/z')]
    const out = findOrphans(entries, new Set(['originals/known']))
    expect(out.map((e) => e.key)).toEqual(['derivatives/z', 'originals/B', 'originals/a', 'originals/b'])
  })
  it('sorts whatever the input order', () => {
    const keys = ['originals/c', 'originals/a', 'originals/b', 'originals/d']
    for (const order of [keys, [...keys].reverse(), [keys[1]!, keys[3]!, keys[0]!, keys[2]!]]) {
      expect(findOrphans(order.map((k) => entry(k)), new Set()).map((e) => e.key)).toEqual(['originals/a', 'originals/b', 'originals/c', 'originals/d'])
    }
  })
  it('works on a one-shot iterable', () => {
    expect(findOrphans(new Set([entry('originals/x')]).values(), new Set())).toEqual([entry('originals/x')])
  })
})

describe('deleteOrphans', () => {
  const fake = (mtimes: Record<string, number | null>) => {
    const deleted: string[] = []
    const storage = {
      stat: async (k: string) => (mtimes[k] === null || mtimes[k] === undefined ? null : { bytes: 1, mtimeMs: mtimes[k]! }),
      delete: async (k: string) => {
        deleted.push(k)
        return true
      },
    } as unknown as Storage
    return { storage, deleted }
  }
  it('refuses a missing, zero, negative or non-finite age with a message', async () => {
    const { storage } = fake({})
    for (const olderThanMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(deleteOrphans(storage, [], new Set(), { olderThanMs })).rejects.toThrow(expect.objectContaining({ code: 'io_error', message: 'olderThanMs must be a positive number' }))
    }
    await expect(deleteOrphans(storage, [], new Set(), { olderThanMs: 1 })).resolves.toEqual([])
  })
  it('deletes only objects at least olderThanMs old (the boundary is inclusive), re-stats, and skips known and vanished keys', async () => {
    const { storage, deleted } = fake({ old: 900, exact: 1000, young: 1001, known: 0, listedOldButTouched: 5000 })
    const orphans = ['old', 'exact', 'young', 'known', 'gone', 'listedOldButTouched'].map((k) => entry(k, 0))
    const out = await deleteOrphans(storage, orphans, new Set(['known']), { olderThanMs: 1000, now: 2000 })
    expect(out).toEqual(['old', 'exact'])
    expect(deleted).toEqual(['old', 'exact'])
  })
  it('does not report a key whose delete found nothing, and defaults now to the clock', async () => {
    const storage = { stat: async () => ({ bytes: 1, mtimeMs: 0 }), delete: async () => false } as unknown as Storage
    expect(await deleteOrphans(storage, [entry('a')], new Set(), { olderThanMs: 10 })).toEqual([])
    vi.useFakeTimers()
    try {
      vi.setSystemTime(10_000)
      const { storage: s2, deleted } = fake({ a: 4_999, b: 5_000 })
      expect(await deleteOrphans(s2, [entry('a'), entry('b')], new Set(), { olderThanMs: 5_000 })).toEqual(['a', 'b'])
      expect(deleted).toEqual(['a', 'b'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('putIfAbsentVerified', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'storage-c10-'))
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))
  const key = 'originals/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/00000000-0000-4000-8000-000000000001.jpg'
  const bytes = Buffer.from('some image bytes')
  const sha = createHash('sha256').update(bytes).digest('hex')

  it('writes once, then reports the existing identical file as not created, with a lower-case hash', async () => {
    const s = new FilesystemStorage(join(dir, 'root'))
    expect(await putIfAbsentVerified(s, key, bytes, sha)).toEqual({ key, sha256: sha, bytes: bytes.length, created: true })
    expect(await putIfAbsentVerified(s, key, bytes, sha.toUpperCase())).toEqual({ key, sha256: sha, bytes: bytes.length, created: false })
  })
  it('closes the verification stream it opens', async () => {
    const s = new FilesystemStorage(join(dir, 'root'))
    await putIfAbsentVerified(s, key, bytes, sha)
    const destroy = vi.fn()
    const spy = vi.spyOn(s, 'get').mockResolvedValue({ stream: { destroy } as never, bytes: bytes.length })
    await putIfAbsentVerified(s, key, bytes, sha)
    expect(destroy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })
  it('a different stored file is a checksum mismatch and other errors pass through', async () => {
    const s = new FilesystemStorage(join(dir, 'root'))
    await s.put(key, Buffer.from('other'), { maxBytes: 100 })
    await expect(putIfAbsentVerified(s, key, bytes, sha)).rejects.toThrow(expect.objectContaining({ code: 'checksum_mismatch' }))
    await expect(putIfAbsentVerified(s, 'not-a-key', bytes, sha)).rejects.toThrow(expect.objectContaining({ code: 'invalid_key' }))
    await expect(putIfAbsentVerified(s, key.replace('0001', '0002'), bytes, sha.replace(/^./, sha[0] === 'a' ? 'b' : 'a'))).rejects.toThrow(expect.objectContaining({ code: 'checksum_mismatch' }))
  })
})

describe('StorageError', () => {
  it('defaults the message to the code and has a name', () => {
    const e = new StorageError('not_found')
    expect([e.name, e.code, e.message]).toEqual(['StorageError', 'not_found', 'not_found'])
    expect(new StorageError('io_error', 'why').message).toBe('why')
    expect(new StorageError('io_error', '').message).toBe('')
  })
})
