import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListObjectsV2Command, PutObjectCommand, UploadPartCommand,
} from '@aws-sdk/client-s3'
import { describe, expect, it } from 'vitest'
import { StorageError, putIfAbsentVerified } from '../src/index.ts'
import { PART_BYTES, S3Storage, readS3Config, storageDriverIsS3, type S3Like } from '../src/s3.ts'

const ws = '11111111-1111-4111-8111-111111111111'
const key = (n: number) => `originals/${ws}/22222222-2222-4222-8222-222222222222/00000000-0000-4000-8000-${String(n).padStart(12, '0')}.jpg`
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof StorageError ? e.code : `other:${String(e)}`))
const awsError = (status: number, name: string) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })

/** An in-memory S3 that models the parts the adapter relies on: conditional create (If-None-Match), multipart, ranges, paging and a 404 for a missing key. */
class FakeS3 implements S3Like {
  objects = new Map<string, { data: Buffer; at: Date }>()
  uploads = new Map<string, Map<number, Buffer>>()
  calls: string[] = []
  ignoreConditionalWrite = false
  failNext: { on: string; error: unknown } | null = null
  pageSize = 1000

  async send(command: unknown): Promise<unknown> {
    const name = (command as { constructor: { name: string } }).constructor.name
    this.calls.push(name)
    if (this.failNext?.on === name) {
      const e = this.failNext.error
      this.failNext = null
      throw e
    }
    const i = (command as { input: Record<string, unknown> }).input
    const k = i.Key as string
    if (command instanceof HeadObjectCommand) {
      const o = this.objects.get(k)
      if (!o) throw awsError(404, 'NotFound')
      return { ContentLength: o.data.length, LastModified: o.at }
    }
    if (command instanceof PutObjectCommand) {
      if (i.IfNoneMatch === '*' && !this.ignoreConditionalWrite && this.objects.has(k)) throw awsError(412, 'PreconditionFailed')
      this.objects.set(k, { data: Buffer.from(i.Body as Buffer), at: new Date() })
      return {}
    }
    if (command instanceof CreateMultipartUploadCommand) {
      this.uploads.set('u1', new Map())
      return { UploadId: 'u1' }
    }
    if (command instanceof UploadPartCommand) {
      this.uploads.get(i.UploadId as string)!.set(i.PartNumber as number, Buffer.from(i.Body as Buffer))
      return { ETag: `"e${i.PartNumber}"` }
    }
    if (command instanceof CompleteMultipartUploadCommand) {
      if (i.IfNoneMatch === '*' && this.objects.has(k)) throw awsError(412, 'PreconditionFailed')
      const parts = this.uploads.get(i.UploadId as string)!
      this.objects.set(k, { data: Buffer.concat([...parts.keys()].sort((a, b) => a - b).map((n) => parts.get(n)!)), at: new Date() })
      this.uploads.delete(i.UploadId as string)
      return {}
    }
    if (command instanceof AbortMultipartUploadCommand) {
      this.uploads.delete(i.UploadId as string)
      return {}
    }
    if (command instanceof GetObjectCommand) {
      const o = this.objects.get(k)
      if (!o) throw awsError(404, 'NoSuchKey')
      let data = o.data
      const m = /^bytes=(\d+)-(\d+)$/.exec((i.Range as string | undefined) ?? '')
      if (m) data = data.subarray(Number(m[1]), Number(m[2]) + 1)
      return { Body: Readable.from([data]) }
    }
    if (command instanceof DeleteObjectCommand) {
      this.objects.delete(k)
      return {}
    }
    if (command instanceof ListObjectsV2Command) {
      const keys = [...this.objects.keys()].filter((x) => x.startsWith(i.Prefix as string)).sort()
      const from = i.ContinuationToken ? Number(i.ContinuationToken) : 0
      const slice = keys.slice(from, from + this.pageSize)
      const more = from + this.pageSize < keys.length
      return { Contents: slice.map((x) => ({ Key: x, Size: this.objects.get(x)!.data.length, LastModified: this.objects.get(x)!.at })), IsTruncated: more, NextContinuationToken: more ? String(from + this.pageSize) : undefined }
    }
    throw new Error(`unexpected command ${name}`)
  }
}

const make = (prefix?: string) => {
  const fake = new FakeS3()
  return { fake, s: new S3Storage({ client: fake, bucket: 'b', ...(prefix ? { prefix } : {}) }) }
}
const body = Buffer.from('hello image bytes')

describe('S3Storage put and get', () => {
  it('stores bytes with a conditional write, returns sha256 and size, and reads back', async () => {
    const { fake, s } = make()
    const r = await s.put(key(1), body, { maxBytes: 1000 })
    expect(r).toEqual({ key: key(1), sha256: sha(body), bytes: body.length })
    expect(fake.calls).toContain('PutObjectCommand')
    const got = await s.get(key(1), { verifySha256: r.sha256 })
    expect(got.bytes).toBe(body.length)
    expect(Buffer.concat(await Array.fromAsync(got.stream))).toEqual(body)
    expect(await s.exists(key(1))).toBe(true)
    expect((await s.stat(key(1)))?.bytes).toBe(body.length)
    expect(await s.list()).toEqual([{ key: key(1), bytes: body.length, mtimeMs: expect.any(Number) }])
  })

  it('accepts a stream', async () => {
    const { s } = make()
    const r = await s.put(key(1), Readable.from([Buffer.from('ab'), Buffer.from('cd')]), { maxBytes: 100 })
    expect(r).toMatchObject({ bytes: 4, sha256: sha('abcd') })
  })

  it('never overwrites: an existing key is already_exists and keeps its bytes', async () => {
    const { fake, s } = make()
    await s.put(key(1), body, { maxBytes: 1000 })
    expect(await code(s.put(key(1), Buffer.from('other'), { maxBytes: 1000 }))).toBe('already_exists')
    expect(fake.objects.get(key(1))!.data).toEqual(body)
  })

  it('is still safe when the provider ignores the conditional header: the HEAD check refuses an existing key', async () => {
    const { fake, s } = make()
    fake.ignoreConditionalWrite = true
    await s.put(key(1), body, { maxBytes: 1000 })
    expect(await code(s.put(key(1), Buffer.from('other'), { maxBytes: 1000 }))).toBe('already_exists')
    expect(fake.objects.get(key(1))!.data).toEqual(body)
  })

  it('maps a refused conditional write (412) to already_exists when two writers race past the HEAD', async () => {
    const { fake, s } = make()
    fake.failNext = { on: 'PutObjectCommand', error: awsError(412, 'PreconditionFailed') }
    expect(await code(s.put(key(1), body, { maxBytes: 1000 }))).toBe('already_exists')
  })

  it('refuses an oversize body, an empty body and a wrong checksum, and stores nothing', async () => {
    const { fake, s } = make()
    expect(await code(s.put(key(1), Buffer.alloc(11), { maxBytes: 10 }))).toBe('too_large')
    expect(await code(s.put(key(1), Buffer.alloc(0), { maxBytes: 10 }))).toBe('too_large')
    expect(await code(s.put(key(1), body, { maxBytes: 100, expectedSha256: sha('x') }))).toBe('checksum_mismatch')
    expect(await code(s.put(key(1), body, { maxBytes: 0 }))).toBe('too_large')
    expect(fake.objects.size).toBe(0)
  })

  it('uploads a body larger than one part as a multipart upload and reads it back intact', async () => {
    const { fake, s } = make()
    const big = Buffer.alloc(PART_BYTES * 2 + 10, 7)
    const r = await s.put(key(1), Readable.from([big.subarray(0, PART_BYTES + 5), big.subarray(PART_BYTES + 5)]), { maxBytes: big.length })
    expect(r).toMatchObject({ bytes: big.length, sha256: sha(big) })
    expect(fake.calls).toEqual(expect.arrayContaining(['CreateMultipartUploadCommand', 'UploadPartCommand', 'CompleteMultipartUploadCommand']))
    expect(fake.objects.get(key(1))!.data.equals(big)).toBe(true)
    expect(fake.uploads.size).toBe(0)
  })

  it('aborts a multipart upload that goes over the cap, and one whose completion fails, leaving nothing behind', async () => {
    const { fake, s } = make()
    const big = Buffer.alloc(PART_BYTES * 2, 1)
    expect(await code(s.put(key(1), Readable.from([big.subarray(0, PART_BYTES), big.subarray(PART_BYTES)]), { maxBytes: PART_BYTES + 1 }))).toBe('too_large')
    expect(fake.calls).toContain('AbortMultipartUploadCommand')
    expect(fake.uploads.size).toBe(0)
    fake.failNext = { on: 'CompleteMultipartUploadCommand', error: awsError(500, 'InternalError') }
    expect(await code(s.put(key(2), big, { maxBytes: big.length }))).toBe('io_error')
    expect(fake.uploads.size).toBe(0)
    expect(fake.objects.size).toBe(0)
  })

  it('reads a byte range and refuses a range outside the object', async () => {
    const { s } = make()
    await s.put(key(1), Buffer.from('0123456789'), { maxBytes: 100 })
    const got = await s.get(key(1), { range: { start: 2, end: 5 } })
    expect(Buffer.concat(await Array.fromAsync(got.stream)).toString()).toBe('2345')
    expect(got.bytes).toBe(10)
    expect(await code(s.get(key(1), { range: { start: 5, end: 10 } }))).toBe('io_error')
    expect(await code(s.get(key(1), { range: { start: 5, end: 2 } }))).toBe('io_error')
  })

  it('verifies the checksum on read and refuses a mismatch', async () => {
    const { s } = make()
    await s.put(key(1), body, { maxBytes: 100 })
    expect(await code(s.get(key(1), { verifySha256: sha('x') }))).toBe('checksum_mismatch')
  })

  it('answers not_found for a missing key, and null for stat and false for exists', async () => {
    const { s } = make()
    expect(await code(s.get(key(9)))).toBe('not_found')
    expect(await s.stat(key(9))).toBeNull()
    expect(await s.exists(key(9))).toBe(false)
  })
})

describe('S3Storage keys, delete, list', () => {
  it('validates every key before any request', async () => {
    const { fake, s } = make()
    for (const bad of ['../x', 'originals/../x', '/originals/a', 'nope/x', '']) expect(await code(s.stat(bad))).toBe('invalid_key')
    expect(await code(s.put('../x', body, { maxBytes: 10 }))).toBe('invalid_key')
    expect(fake.calls).toEqual([])
  })

  it('delete reports whether the object existed', async () => {
    const { fake, s } = make()
    await s.put(key(1), body, { maxBytes: 100 })
    expect(await s.delete(key(1))).toBe(true)
    expect(await s.delete(key(1))).toBe(false)
    expect(fake.objects.size).toBe(0)
  })

  it('lists across pages, sorted, only under the key roots', async () => {
    const { fake, s } = make()
    fake.pageSize = 2
    for (const n of [3, 1, 2]) await s.put(key(n), body, { maxBytes: 100 })
    fake.objects.set('stray/file', { data: Buffer.from('x'), at: new Date() })
    expect((await s.list()).map((e) => e.key)).toEqual([key(1), key(2), key(3)])
  })

  it('a prefix scopes every key and is stripped from the listing', async () => {
    const { fake, s } = make('prod')
    await s.put(key(1), body, { maxBytes: 100 })
    expect([...fake.objects.keys()]).toEqual([`prod/${key(1)}`])
    expect((await s.list()).map((e) => e.key)).toEqual([key(1)])
    expect(() => new S3Storage({ client: fake, bucket: 'b', prefix: '../x' })).toThrow(StorageError)
  })

  it('never puts an endpoint, a bucket or a provider message in an error', async () => {
    const fake = new FakeS3()
    const s = new S3Storage({ client: fake, bucket: 'secret-bucket' })
    fake.failNext = { on: 'HeadObjectCommand', error: Object.assign(new Error('https://secret.example/secret-bucket denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }) }
    const e = await s.stat(key(1)).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(StorageError)
    expect(String((e as Error).message)).not.toMatch(/secret/)
  })

  it('works with putIfAbsentVerified for at-least-once writers', async () => {
    const { s } = make()
    expect((await putIfAbsentVerified(s, key(1), body, sha(body))).created).toBe(true)
    expect((await putIfAbsentVerified(s, key(1), body, sha(body))).created).toBe(false)
    await expect(putIfAbsentVerified(s, key(1), Buffer.from('different'), sha('different'))).rejects.toMatchObject({ code: 'checksum_mismatch' })
  })
})

describe('S3 settings from the environment', () => {
  const ok = { STORAGE_DRIVER: 's3', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'AKID-SECRET', S3_SECRET_ACCESS_KEY: 'SHHH-SECRET' }
  it('selects the driver: unset, empty and filesystem are the filesystem; s3 is s3; anything else is refused', () => {
    expect([{}, { STORAGE_DRIVER: '' }, { STORAGE_DRIVER: 'filesystem' }].map(storageDriverIsS3)).toEqual([false, false, false])
    expect(storageDriverIsS3({ STORAGE_DRIVER: 's3' })).toBe(true)
    expect(() => storageDriverIsS3({ STORAGE_DRIVER: 'gcs' })).toThrow(/filesystem.*s3/)
  })
  it('reads a complete configuration with defaults', () => {
    expect(readS3Config(ok)).toEqual({ bucket: 'b', region: 'us-east-1', accessKeyId: 'AKID-SECRET', secretAccessKey: 'SHHH-SECRET', forcePathStyle: false })
    expect(readS3Config({ ...ok, S3_ENDPOINT: 'https://s3.example.test', S3_REGION: 'auto', S3_FORCE_PATH_STYLE: '1', S3_PREFIX: 'prod' })).toMatchObject({ endpoint: 'https://s3.example.test', region: 'auto', forcePathStyle: true, prefix: 'prod' })
  })
  it('names a missing variable, never a value', () => {
    for (const name of ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) {
      const env: Record<string, string | undefined> = { ...ok, [name]: undefined }
      expect(() => readS3Config(env)).toThrow(name)
    }
    for (const bad of [{ S3_ENDPOINT: 'ftp://x' }, { S3_ENDPOINT: 'https://x/path/secret' }, { S3_FORCE_PATH_STYLE: 'yes' }]) {
      let message = ''
      try { readS3Config({ ...ok, ...bad }) } catch (e) { message = String((e as Error).message) }
      expect(message).not.toBe('')
      expect(message).not.toMatch(/SECRET|secret|ftp:|yes/)
    }
  })
})
