// Fixtures and builders for the media pipeline tests (task C03): images, a seeded workspace/product/submission/file chain, a handler
// context. Everything uses the owner pool for SEEDING (plain SQL) and the app role for the code under test.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import type pg from 'pg'
import type { Db } from '@marketplace/db'
import { FilesystemStorage } from '@marketplace/storage'
import { createThreadDeriver } from '../src/media/derive-pool.ts'
import type { WorkerServices } from '../src/media/services.ts'
import type { TaskContext } from '../src/tasks/types.ts'
import { FakeTelegramFileClient } from '../src/telegram/fake-file-client.ts'
export { makeVideo, ebml, isoBmff } from '../../../packages/storage/test/video-fixtures.ts'

const fixtures = join(import.meta.dirname, '../../../packages/storage/test/fixtures')
export const fixture = (name: string): Buffer => readFileSync(join(fixtures, name))

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc = (b: Buffer) => {
  let r = 0xffffffff
  for (const x of b) r = crcTable[(r ^ x) & 255]! ^ (r >>> 8)
  return (r ^ 0xffffffff) >>> 0
}
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const sum = Buffer.alloc(4)
  sum.writeUInt32BE(crc(body))
  return Buffer.concat([len, body, sum])
}

/** A valid RGB PNG of the given size with a smooth gradient (compresses well, so a 12 MP image is a few MB). Unique per `seed`. */
export function makePng(width: number, height: number, seed = 0): Buffer {
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const row = y * stride
    for (let x = 0; x < width; x++) {
      const o = row + 1 + x * 3
      raw[o] = (x + seed) & 255
      raw[o + 1] = (y >> 2) & 255
      raw[o + 2] = ((x + y) >> 3) & 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))])
}

export type Seeded = { workspaceId: string; productId: string; submissionId: string; messageId: string }

/** One workspace-owned product (UNLISTED draft by default) with a collecting submission that points at it, and one message. */
export async function seedProduct(
  owner: pg.Pool,
  workspaceId: string,
  options: { status?: string; reviewStatus?: string; archived?: boolean; withProduct?: boolean } = {},
): Promise<Seeded> {
  const productId = randomUUID()
  const withProduct = options.withProduct ?? true
  if (withProduct) {
    await owner.query(
      `insert into products (id, workspace_id, sku, original_title, currency, status, review_status, archived_at) values ($1, $2, $3, 'Test item', 'EUR', $4, $5, $6)`,
      [productId, workspaceId, `SKU-${productId.slice(0, 8)}`, options.status ?? 'UNLISTED', options.reviewStatus ?? 'draft', options.archived ? new Date() : null],
    )
  }
  const submissionId = randomUUID()
  await owner.query(`insert into telegram_submissions (id, workspace_id, chat_id, sender_id, state, product_id) values ($1, $2, 1001, 2002, 'collecting', $3)`, [
    submissionId, workspaceId, withProduct ? productId : null,
  ])
  const messageId = randomUUID()
  await owner.query(`insert into telegram_messages (id, workspace_id, submission_id, update_id, chat_id, message_id) values ($1, $2, $3, $4, 1001, $5)`, [
    messageId, workspaceId, submissionId, Math.floor(Math.random() * 1e12), Math.floor(Math.random() * 1e9),
  ])
  return { workspaceId, productId, submissionId, messageId }
}

/** A telegram_files row; `fileId` is the (fake) Telegram file id and must never appear in logs, errors or the ledger. */
export async function seedFile(owner: pg.Pool, seeded: Seeded, fileId: string, mediaKind: 'image' | 'video' = 'image'): Promise<string> {
  const id = randomUUID()
  await owner.query(`insert into telegram_files (id, workspace_id, message_id, file_id, media_kind) values ($1, $2, $3, $4, $5)`, [id, seeded.workspaceId, seeded.messageId, fileId, mediaKind])
  return id
}

export const fileRow = async (owner: pg.Pool, id: string) =>
  (await owner.query('select download_state, product_image_id, attempts, last_error, version from telegram_files where id = $1', [id])).rows[0] as
    | { download_state: string; product_image_id: string | null; attempts: number; last_error: string | null; version: number }
    | undefined
export const imageRows = async (owner: pg.Pool, productId: string) =>
  (await owner.query('select id, storage_key, sha256, mime, bytes, position, is_primary, upload_state, variants, media_kind from product_images where product_id = $1 order by position', [productId])).rows as Array<{
    id: string; storage_key: string; sha256: string; mime: string; bytes: number; position: number; is_primary: boolean; upload_state: string; variants: Array<{ variant: string; key: string }>; media_kind: string
  }>
export const jobsOf = async (owner: pg.Pool, task: string) =>
  (await owner.query('select status, queue_name, entity_id, queue_job_id from job_records where job_type = $1', [task])).rows as Array<{ status: string; queue_name: string | null; entity_id: string | null; queue_job_id: string }>

export type Harness = { services: WorkerServices; fake: FakeTelegramFileClient; storage: FilesystemStorage; root: string }
export function makeServices(root: string, over: Partial<WorkerServices> = {}): Harness {
  const storage = new FilesystemStorage(root)
  const fake = new FakeTelegramFileClient()
  const services: WorkerServices = {
    storage,
    sweepTmp: (age) => storage.sweepTmp(age),
    telegramFiles: fake,
    derive: createThreadDeriver({ timeoutMs: 60_000 }),
    ...over,
  }
  return { services, fake, storage, root }
}

export function makeContext(db: Db, services: WorkerServices, over: Partial<TaskContext> = {}): TaskContext & { lines: string[] } {
  const lines: string[] = []
  return { db, services, jobId: '1', attempt: 1, maxAttempts: 8, correlationId: null, abortSignal: new AbortController().signal, log: (m) => lines.push(m), ...over, lines }
}
