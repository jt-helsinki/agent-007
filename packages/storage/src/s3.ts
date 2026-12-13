// S3-compatible `Storage` adapter (task H08, decision #145): the same contract as `FilesystemStorage` over a bucket, so web and worker need no
// shared volume. Objects are immutable and `put` never overwrites: the object is written with `If-None-Match: *` (a conditional write), after a
// HEAD as a second line of defence for providers that ignore the header. Large bodies go up as a multipart upload of `PART_BYTES` parts (memory
// stays at one part). Errors carry fixed codes only: never an endpoint, a credential, a bucket name or a provider message.
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListObjectsV2Command, PutObjectCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3'
import { StorageError } from './errors.ts'
import { KEY_ROOTS, validateKey } from './keys.ts'
import type { GetOptions, ListEntry, PutOptions, PutResult, StatResult, Storage } from './types.ts'

/** S3 needs at least 5 MiB for every part but the last. */
export const PART_BYTES = 8 * 1024 * 1024

/** The one method of the SDK client this adapter uses; tests give an in-memory fake. */
export interface S3Like {
  send(command: unknown): Promise<unknown>
}

export type S3StorageOptions = {
  client: S3Like
  bucket: string
  /** Optional key prefix inside the bucket (no leading slash), so one bucket can hold several installations. */
  prefix?: string
}

export type S3Config = {
  bucket: string
  /** Absent for AWS itself; the provider's S3 endpoint otherwise (for example a Railway bucket). */
  endpoint?: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  /** Path-style addressing, needed by some local servers. */
  forcePathStyle?: boolean
  prefix?: string
}

/** Builds the adapter from configuration. The credentials stay inside the SDK client. */
export function createS3Storage(config: S3Config): S3Storage {
  const client = new S3Client({
    region: config.region,
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    forcePathStyle: config.forcePathStyle ?? false,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    // Only compute a checksum when the operation requires one: some S3-compatible servers reject the SDK's newer default checksums.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
  return new S3Storage({ client, bucket: config.bucket, ...(config.prefix ? { prefix: config.prefix } : {}) })
}

/**
 * Reads the S3 settings from the environment (names below; values are never put in an error). `STORAGE_DRIVER=s3` selects this adapter; anything
 * else, or unset, means the filesystem adapter. Throws a message that names the missing variables only.
 */
export function storageDriverIsS3(env: Record<string, string | undefined>): boolean {
  const v = env.STORAGE_DRIVER
  if (v === undefined || v === '' || v === 'filesystem') return false
  if (v === 's3') return true
  throw new Error('STORAGE_DRIVER must be "filesystem" or "s3".')
}

export function readS3Config(env: Record<string, string | undefined>): S3Config {
  const need = (name: string) => {
    const v = env[name]
    if (!v) throw new Error(`${name} is not set (required when STORAGE_DRIVER=s3).`)
    return v
  }
  const endpoint = env.S3_ENDPOINT || undefined
  if (endpoint !== undefined && !/^https?:\/\/[^\s/]+(?::\d+)?\/?$/.test(endpoint)) throw new Error('S3_ENDPOINT must be an http(s) origin.')
  const flag = env.S3_FORCE_PATH_STYLE
  if (flag !== undefined && flag !== '' && flag !== '0' && flag !== '1') throw new Error('S3_FORCE_PATH_STYLE must be 0 or 1.')
  const prefix = env.S3_PREFIX || undefined
  return {
    bucket: need('S3_BUCKET'),
    ...(endpoint ? { endpoint } : {}),
    region: env.S3_REGION || 'us-east-1',
    accessKeyId: need('S3_ACCESS_KEY_ID'),
    secretAccessKey: need('S3_SECRET_ACCESS_KEY'),
    forcePathStyle: flag === '1',
    ...(prefix ? { prefix } : {}),
  }
}

type Meta = { name?: string; $metadata?: { httpStatusCode?: number } }
const statusOf = (e: unknown): number | undefined => (e as Meta | null)?.$metadata?.httpStatusCode
const nameOf = (e: unknown): string | undefined => (e as Meta | null)?.name
const isMissing = (e: unknown): boolean => statusOf(e) === 404 || nameOf(e) === 'NoSuchKey' || nameOf(e) === 'NotFound'
/** 412: the key exists (the conditional write was refused). 409: a concurrent conditional write on the same key won. */
const isExists = (e: unknown): boolean => statusOf(e) === 412 || statusOf(e) === 409 || nameOf(e) === 'PreconditionFailed' || nameOf(e) === 'ConditionalRequestConflict'

export class S3Storage implements Storage {
  readonly #client: S3Like
  readonly #bucket: string
  readonly #prefix: string

  constructor(options: S3StorageOptions) {
    if (!options.bucket) throw new StorageError('io_error', 'bucket is required')
    const prefix = options.prefix ?? ''
    if (prefix.startsWith('/') || prefix.includes('..') || prefix.includes('\0')) throw new StorageError('invalid_key', 'invalid prefix')
    this.#client = options.client
    this.#bucket = options.bucket
    this.#prefix = prefix === '' ? '' : prefix.endsWith('/') ? prefix : `${prefix}/`
  }

  #k(key: string): string {
    validateKey(key)
    return `${this.#prefix}${key}`
  }

  async #send<T>(command: unknown): Promise<T> {
    return (await this.#client.send(command)) as T
  }

  async put(key: string, body: Readable | Uint8Array, options: PutOptions): Promise<PutResult> {
    const objectKey = this.#k(key)
    if (!Number.isInteger(options.maxBytes) || options.maxBytes <= 0) throw new StorageError('too_large', 'maxBytes must be a positive integer')
    if ((await this.stat(key)) !== null) throw new StorageError('already_exists')

    const hash = createHash('sha256')
    let bytes = 0
    let uploadId: string | undefined
    let completed = false
    const parts: { ETag: string; PartNumber: number }[] = []
    let pending: Buffer[] = []
    let pendingBytes = 0

    const sendPart = async (): Promise<void> => {
      const data = Buffer.concat(pending, pendingBytes)
      pending = []
      pendingBytes = 0
      const partNumber = parts.length + 1
      const r = await this.#send<{ ETag?: string }>(new UploadPartCommand({ Bucket: this.#bucket, Key: objectKey, UploadId: uploadId, PartNumber: partNumber, Body: data, ContentLength: data.length }))
      if (!r.ETag) throw new StorageError('io_error')
      parts.push({ ETag: r.ETag, PartNumber: partNumber })
    }

    try {
      const source: AsyncIterable<Uint8Array> = body instanceof Uint8Array ? Readable.from([body], { objectMode: false }) : body
      for await (const chunk of source) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)
        bytes += buf.byteLength
        if (bytes > options.maxBytes) throw new StorageError('too_large')
        hash.update(buf)
        pending.push(buf)
        pendingBytes += buf.byteLength
        if (pendingBytes >= PART_BYTES) {
          // Past one part the body no longer fits a single request: switch to a multipart upload.
          if (uploadId === undefined) uploadId = (await this.#send<{ UploadId?: string }>(new CreateMultipartUploadCommand({ Bucket: this.#bucket, Key: objectKey }))).UploadId
          if (!uploadId) throw new StorageError('io_error')
          await sendPart()
        }
      }
      if (bytes === 0) throw new StorageError('too_large', 'empty body')
      const sha256 = hash.digest('hex')
      if (options.expectedSha256 !== undefined && options.expectedSha256.toLowerCase() !== sha256) throw new StorageError('checksum_mismatch')

      if (uploadId === undefined) {
        const data = Buffer.concat(pending, pendingBytes)
        await this.#send(new PutObjectCommand({ Bucket: this.#bucket, Key: objectKey, Body: data, ContentLength: data.length, IfNoneMatch: '*' }))
      } else {
        if (pendingBytes > 0) await sendPart()
        await this.#send(new CompleteMultipartUploadCommand({ Bucket: this.#bucket, Key: objectKey, UploadId: uploadId, MultipartUpload: { Parts: parts }, IfNoneMatch: '*' }))
      }
      completed = true
      return { key, sha256, bytes }
    } catch (e) {
      if (uploadId !== undefined && !completed) await this.#send(new AbortMultipartUploadCommand({ Bucket: this.#bucket, Key: objectKey, UploadId: uploadId })).catch(() => undefined)
      if (e instanceof StorageError) throw e
      if (isExists(e)) throw new StorageError('already_exists')
      throw new StorageError('io_error')
    }
  }

  async get(key: string, options: GetOptions = {}): Promise<{ stream: Readable; bytes: number }> {
    const objectKey = this.#k(key)
    const head = await this.stat(key)
    if (head === null) throw new StorageError('not_found')
    if (options.range) {
      const { start, end } = options.range
      if (!(Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start && end < head.bytes)) throw new StorageError('io_error', 'range outside the file')
    }
    try {
      if (options.verifySha256 !== undefined) {
        const whole = await this.#send<{ Body?: Readable }>(new GetObjectCommand({ Bucket: this.#bucket, Key: objectKey }))
        if (!whole.Body) throw new StorageError('io_error')
        const hash = createHash('sha256')
        for await (const chunk of whole.Body) hash.update(chunk as Uint8Array)
        if (hash.digest('hex') !== options.verifySha256.toLowerCase()) throw new StorageError('checksum_mismatch')
      }
      const r = await this.#send<{ Body?: Readable }>(
        new GetObjectCommand({ Bucket: this.#bucket, Key: objectKey, ...(options.range ? { Range: `bytes=${options.range.start}-${options.range.end}` } : {}) }),
      )
      if (!r.Body) throw new StorageError('io_error')
      return { stream: r.Body, bytes: head.bytes }
    } catch (e) {
      if (e instanceof StorageError) throw e
      throw new StorageError(isMissing(e) ? 'not_found' : 'io_error')
    }
  }

  async stat(key: string): Promise<StatResult | null> {
    const objectKey = this.#k(key)
    try {
      const r = await this.#send<{ ContentLength?: number; LastModified?: Date }>(new HeadObjectCommand({ Bucket: this.#bucket, Key: objectKey }))
      return { bytes: r.ContentLength ?? 0, mtimeMs: r.LastModified ? r.LastModified.getTime() : 0 }
    } catch (e) {
      if (isMissing(e)) return null
      throw new StorageError('io_error')
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== null
  }

  async delete(key: string): Promise<boolean> {
    const objectKey = this.#k(key)
    // S3 answers a delete of a missing key with success, so look first to report whether it existed.
    if ((await this.stat(key)) === null) return false
    try {
      await this.#send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: objectKey }))
      return true
    } catch (e) {
      if (isMissing(e)) return false
      throw new StorageError('io_error')
    }
  }

  async list(): Promise<ListEntry[]> {
    const out: ListEntry[] = []
    for (const root of KEY_ROOTS) {
      let token: string | undefined
      do {
        let page: { Contents?: { Key?: string; Size?: number; LastModified?: Date }[]; IsTruncated?: boolean; NextContinuationToken?: string }
        try {
          page = await this.#send(new ListObjectsV2Command({ Bucket: this.#bucket, Prefix: `${this.#prefix}${root}/`, ...(token ? { ContinuationToken: token } : {}) }))
        } catch {
          throw new StorageError('io_error')
        }
        for (const o of page.Contents ?? []) {
          if (!o.Key || o.Key.endsWith('/')) continue
          out.push({ key: o.Key.slice(this.#prefix.length), bytes: o.Size ?? 0, mtimeMs: o.LastModified ? o.LastModified.getTime() : 0 })
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined
      } while (token)
    }
    return out.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
  }
}
