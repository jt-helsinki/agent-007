// Run by scripts/storage-s3-smoke.sh against a local S3-compatible server. Made-up credentials only; prints no endpoint or key.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { PART_BYTES, createS3Storage } from '../src/s3.ts'
import { StorageError } from '../src/errors.ts'

const s = createS3Storage({
  bucket: process.env.S3_SMOKE_BUCKET!, endpoint: process.env.S3_SMOKE_ENDPOINT!, region: 'us-east-1',
  accessKeyId: process.env.S3_SMOKE_KEY!, secretAccessKey: process.env.S3_SMOKE_SECRET!, forcePathStyle: true,
})
const ws = randomUUID()
const key = (n: number) => `originals/${ws}/${randomUUID()}/${randomUUID()}.bin`
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
let fails = 0
const ok = (m: string) => console.log(`ok   ${m}`)
const bad = (m: string) => { fails++; console.log(`FAIL ${m}`) }
const check = (c: boolean, m: string) => (c ? ok(m) : bad(m))
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof StorageError ? e.code : `other:${(e as Error).name}`))
const read = async (r: { stream: Readable }) => Buffer.concat(await Array.fromAsync(r.stream))

const small = randomBytes(1024)
const k1 = key(1)
check((await s.put(k1, small, { maxBytes: 4096 })).sha256 === sha(small), 'put stores the bytes and returns the sha256')
check((await read(await s.get(k1, { verifySha256: sha(small) }))).equals(small), 'get returns the same bytes, checksum verified')
check((await s.stat(k1))?.bytes === 1024, 'stat reports the size')
check(await code(s.put(k1, randomBytes(10), { maxBytes: 4096 })) === 'already_exists', 'a second put to the same key is already_exists')
check((await read(await s.get(k1))).equals(small), 'the original bytes survived the refused overwrite')

const big = randomBytes(PART_BYTES * 2 + 12345)
const k2 = key(2)
const r = await s.put(k2, Readable.from([big.subarray(0, PART_BYTES + 1), big.subarray(PART_BYTES + 1)]), { maxBytes: big.length })
check(r.sha256 === sha(big) && r.bytes === big.length, 'a multipart upload stores the whole body')
check((await read(await s.get(k2))).equals(big), 'the multipart object reads back identically')
check(await code(s.put(k2, randomBytes(PART_BYTES + 5), { maxBytes: PART_BYTES + 10 })) === 'already_exists', 'a multipart put to an existing key is already_exists')
check((await read(await s.get(k2))).equals(big), 'the multipart original was not overwritten')
check((await read(await s.get(k1, { range: { start: 10, end: 19 } }))).equals(small.subarray(10, 20)), 'a range read returns exactly those bytes')
check(await code(s.get(k1, { verifySha256: 'f'.repeat(64) })) === 'checksum_mismatch', 'a wrong checksum is refused on read')
check(await code(s.get(key(3))) === 'not_found', 'a missing key is not_found')
check((await s.list()).some((e) => e.key === k1) && (await s.list()).some((e) => e.key === k2), 'list shows both objects')
check(await s.delete(k1) === true && await s.delete(k1) === false && (await s.stat(k1)) === null, 'delete removes the object and reports a second delete as absent')

// Does the SERVER enforce If-None-Match: * itself? (The adapter also HEADs first, so this only measures the race-free guarantee.)
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
const raw = new S3Client({
  region: 'us-east-1', endpoint: process.env.S3_SMOKE_ENDPOINT!, forcePathStyle: true,
  credentials: { accessKeyId: process.env.S3_SMOKE_KEY!, secretAccessKey: process.env.S3_SMOKE_SECRET! },
  requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
})
const probe = key(9)
await raw.send(new PutObjectCommand({ Bucket: process.env.S3_SMOKE_BUCKET!, Key: probe, Body: Buffer.from('first'), ContentLength: 5 }))
let enforced = false
try {
  await raw.send(new PutObjectCommand({ Bucket: process.env.S3_SMOKE_BUCKET!, Key: probe, Body: Buffer.from('second'), ContentLength: 6, IfNoneMatch: '*' }))
} catch (e) {
  enforced = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 412
}
console.log(enforced ? 'note  this server ENFORCES If-None-Match: * (conditional create)' : 'note  this server IGNORES If-None-Match: * (the adapter\'s HEAD check is the only guard; two simultaneous writers to one key could overwrite)')
await s.delete(k2)
if (fails === 0) console.log('s3 smoke: all passed')
else { console.log(`s3 smoke: ${fails} FAILED`); process.exit(1) }
