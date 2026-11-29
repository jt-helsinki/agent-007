// The C02 seams are wired BY DEFAULT: no setTelegramHooks call anywhere in the happy paths below. Real PostgreSQL.
import { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  attachRefusal, finaliseSubmission, listSubmissionFiles, NotificationStoreError, recordIncomingMessage, resetTelegramHooks, setTelegramHooks, telegramHooksAreDefault, type IncomingMessage, type IntakeResult,
} from '../src/index.ts'
import { allowSeveralWorkspaces, newProduct, newWorkspace, openDb, resetTables, restoreSingleWorkspace } from './helpers.ts'
import { truncateGraphileTables } from '../src/testing.ts'
import { latePartPolicy, PRODUCT_STATUSES, REVIEW_STATUSES, SUBMISSION_STATES } from '@marketplace/domain'

const { db, pool, close } = openDb(undefined, 20)
beforeAll(() => allowSeveralWorkspaces(pool))
afterAll(async () => {
  await resetTables(pool)
  await truncateGraphileTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
afterEach(() => {
  // a test that forgot to restore its hooks would silently change every later test: fail loudly, then repair
  const leaked = !telegramHooksAreDefault()
  resetTelegramHooks()
  expect(leaked, 'a test left non-default Telegram hooks installed').toBe(false)
})
beforeEach(async () => {
  await resetTables(pool)
  await truncateGraphileTables(pool)
})

const T0 = new Date('2026-03-01T10:00:00.000Z')
const at = (ms: number) => new Date(T0.getTime() + ms)
let nextUpdate = 5000n
const CHAT = 222n
const ws = async () => (await newWorkspace(db)).id
const photo = (workspaceId: string, messageId: number, over: Partial<Omit<IncomingMessage, 'workspaceId'>> = {}): IncomingMessage => ({
  workspaceId, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: BigInt(messageId), receivedAt: at(0), files: [{ fileId: `file-${messageId}`, fileUniqueId: `u-${messageId}` }], ...over,
})
const send = (m: IncomingMessage) => recordIncomingMessage(db, m)
const submissionOf = (r: IntakeResult) => (r as { submissionId: string }).submissionId
const downloadJobs = async () => (await pool.query(`select entity_id, queue_name from job_records where job_type = 'media.download_file' order by entity_id`)).rows as Array<{ entity_id: string; queue_name: string }>
const notificationRows = async (kind?: string) =>
  (await pool.query(`select kind, dedup_key, params, entity_type, severity from notifications ${kind ? `where kind = '${kind}'` : ''} order by created_at, id`)).rows as Array<{ kind: string; dedup_key: string; params: Record<string, unknown>; entity_type: string; severity: string }>
const count = async (table: string) => Number((await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n)

const created = async (w: string, parts = 2) => {
  const first = await send(photo(w, 1, { mediaGroupId: 'g', caption: 'Vase', receivedAt: at(0) }))
  for (let i = 2; i <= parts; i++) await send(photo(w, i, { mediaGroupId: 'g', receivedAt: at(i) }))
  const id = submissionOf(first)
  const done = await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(60_000) })
  return { id, productId: (done as { productId: string }).productId }
}

describe('downloads and notifications are wired by default (no setTelegramHooks call)', () => {
  it('created: ONE media.download_file job per pending file, and one product_received notification with the photo count', async () => {
    const w = await ws()
    const { id, productId } = await created(w, 3)
    const files = (await listSubmissionFiles(db, w, id)).map((f) => f.id).sort()
    expect(files).toHaveLength(3)
    const jobs = await downloadJobs()
    expect(jobs.map((j) => j.entity_id).sort()).toEqual(files)
    expect(jobs.every((j) => j.queue_name === 'media:download')).toBe(true)
    expect((await pool.query('select status, review_status from products where id = $1', [productId])).rows).toEqual([{ status: 'UNLISTED', review_status: 'draft' }]) // the e2e tests assume it
    const rows = await notificationRows()
    expect(rows).toEqual([{ kind: 'product_received', dedup_key: `product_received:${productId}`, params: { productId, photoCount: 3 }, entity_type: 'product', severity: 'info' }])
    expect(await count('job_records where job_type = \'notifications.send\'')).toBe(1)
  })

  it('a rollback leaves no download job and no notification (the hooks run inside the transaction)', async () => {
    const w = await ws()
    const first = await send(photo(w, 1, { caption: 'Vase' }))
    const restore = setTelegramHooks({ onSubmissionEvent: async () => { throw new Error('boom') } }) // the files hook stays the default
    try {
      await expect(finaliseSubmission(db, { workspaceId: w, submissionId: submissionOf(first), now: at(60_000) })).rejects.toThrow('boom')
    } finally {
      restore()
    }
    expect(await downloadJobs()).toEqual([])
    expect(await notificationRows()).toEqual([])
    expect(await count('products')).toBe(0)
  })

  it('late_attached enqueues ONLY the new file id; a duplicate delivery and a repeated finalise add nothing', async () => {
    const w = await ws()
    const { id } = await created(w, 2)
    expect(await downloadJobs()).toHaveLength(2)
    const late = photo(w, 3, { mediaGroupId: 'g', receivedAt: at(90_000) })
    expect(await send(late)).toMatchObject({ outcome: 'late_attached' })
    const third = (await listSubmissionFiles(db, w, id)).find((f) => f.messageId === 3n)!
    const jobs = await downloadJobs()
    expect(jobs).toHaveLength(3)
    expect(jobs.filter((j) => j.entity_id === third.id)).toHaveLength(1)
    expect(await send(late)).toMatchObject({ outcome: 'duplicate' })
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(120_000) })).toMatchObject({ outcome: 'already_created' })
    expect(await downloadJobs()).toHaveLength(3)
    expect(await notificationRows('product_received')).toHaveLength(1) // a late photo never sends a second "received"
  })

  it('session_closed enqueues the session files', async () => {
    const w = await ws()
    await newProduct(db, w, { sku: 'P-9' })
    const started = await send({ workspaceId: w, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: 20n, text: '/add P-9', receivedAt: at(0) })
    const sid = (started as unknown as { result: { submissionId: string } }).result.submissionId
    await send(photo(w, 21, { receivedAt: at(1000) }))
    await send(photo(w, 22, { receivedAt: at(2000) }))
    expect(await downloadJobs()).toEqual([])
    await finaliseSubmission(db, { workspaceId: w, submissionId: sid, now: at(900_000) })
    const files = (await listSubmissionFiles(db, w, sid)).map((f) => f.id).sort()
    expect((await downloadJobs()).map((j) => j.entity_id).sort()).toEqual(files)
    expect(files).toHaveLength(2)
    expect(await notificationRows()).toEqual([]) // an /add session creates no product, so no "received"
  })

  it('needs_title: ONE notification however often it fires, ids only (no caption text anywhere in the row)', async () => {
    const w = await ws()
    const first = await send(photo(w, 1, { caption: 'Price: 12 EUR\nNotes: SECRETCAPTIONWORD', receivedAt: at(0) }))
    const id = submissionOf(first)
    for (let i = 1; i <= 3; i++) expect(await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(60_000 * i) })).toMatchObject({ outcome: 'needs_title' })
    const rows = await notificationRows()
    expect(rows).toEqual([{ kind: 'needs_title', dedup_key: `needs_title:${id}`, params: { submissionId: id }, entity_type: 'telegram_submission', severity: 'warning' }])
    const raw = JSON.stringify((await pool.query('select * from notifications')).rows)
    expect(raw).not.toContain('SECRETCAPTIONWORD')
    expect(raw).not.toContain('12 EUR')
    expect(await count('job_records where job_type = \'notifications.send\'')).toBe(1)
  })

  it('late_needs_confirmation: ONE notification per submission for every late part (a late album of 3 messages), keyed by the submission id, ids only', async () => {
    const w = await ws()
    const { id, productId } = await created(w, 2)
    await pool.query(`update products set review_status = 'approved' where id = $1`, [productId])
    const jobsBefore = await downloadJobs()
    const late = photo(w, 3, { mediaGroupId: 'g', receivedAt: at(90_000) })
    expect(await send(late)).toMatchObject({ outcome: 'late_needs_confirmation' })
    expect(await send(late)).toMatchObject({ outcome: 'duplicate' })
    await send(photo(w, 4, { mediaGroupId: 'g', receivedAt: at(91_000) }))
    await send(photo(w, 5, { mediaGroupId: 'g', receivedAt: at(92_000) }))
    const held = (await listSubmissionFiles(db, w, id)).filter((f) => f.messageId >= 3n)
    expect(held.map((f) => ({ s: f.downloadState, e: f.lastError }))).toEqual([1, 2, 3].map(() => ({ s: 'failed', e: 'late_needs_confirmation' })))
    expect(await downloadJobs()).toEqual(jobsBefore)
    expect(await notificationRows('late_needs_confirmation')).toEqual([
      { kind: 'late_needs_confirmation', dedup_key: `late_needs_confirmation:${id}`, params: { productId, submissionId: id }, entity_type: 'product', severity: 'warning' },
    ])
  })

  it('product_closed (archived product) notifies through the same function and key', async () => {
    const w = await ws()
    const { id, productId } = await created(w, 1)
    await pool.query(`update products set archived_at = now() where id = $1`, [productId])
    await send(photo(w, 3, { mediaGroupId: 'g', receivedAt: at(90_000) }))
    expect((await listSubmissionFiles(db, w, id)).find((f) => f.messageId === 3n)).toMatchObject({ downloadState: 'failed', lastError: 'product_closed' })
    expect((await notificationRows('late_needs_confirmation')).map((r) => r.dedup_key)).toEqual([`late_needs_confirmation:${id}`])
  })
})

describe('hook failure isolation (decision: notifications are best effort, file downloads are fatal)', () => {
  const failEvent = (error: Error) => setTelegramHooks({ onSubmissionEvent: async () => { throw error } })

  it('a NotificationStoreError cannot block product creation: product, files and download jobs commit, no notification', async () => {
    const w = await ws()
    const first = await send(photo(w, 1, { mediaGroupId: 'g', caption: 'Vase' }))
    await send(photo(w, 2, { mediaGroupId: 'g' }))
    const restore = failEvent(new NotificationStoreError('product_not_found', 'x'))
    try {
      expect(await finaliseSubmission(db, { workspaceId: w, submissionId: submissionOf(first), now: at(60_000) })).toMatchObject({ outcome: 'created' })
    } finally {
      restore()
    }
    expect(await count('products')).toBe(1)
    expect(await downloadJobs()).toHaveLength(2)
    expect(await notificationRows()).toEqual([])
  })

  it('a plain Error (outage, bug) still rolls EVERYTHING back', async () => {
    const w = await ws()
    const first = await send(photo(w, 1, { caption: 'Vase' }))
    const restore = failEvent(new Error('database is down'))
    try {
      await expect(finaliseSubmission(db, { workspaceId: w, submissionId: submissionOf(first), now: at(60_000) })).rejects.toThrow('database is down')
    } finally {
      restore()
    }
    expect(await count('products')).toBe(0)
    expect(await downloadJobs()).toEqual([])
  })

  it('a deterministic notification failure in the intake does not poison the update: the late message is recorded', async () => {
    const w = await ws()
    const { id, productId } = await created(w, 1)
    await pool.query(`update products set review_status = 'approved' where id = $1`, [productId])
    const restore = failEvent(new NotificationStoreError('submission_not_found', 'x'))
    try {
      expect(await send(photo(w, 3, { mediaGroupId: 'g', receivedAt: at(90_000) }))).toMatchObject({ outcome: 'late_needs_confirmation' })
    } finally {
      restore()
    }
    expect((await listSubmissionFiles(db, w, id)).find((f) => f.messageId === 3n)).toMatchObject({ lastError: 'late_needs_confirmation' })
  })

  it('onFilesPending is FATAL: a throwing hook leaves no product at finalise and no message rows at intake, so redelivery works', async () => {
    const w = await ws()
    const first = await send(photo(w, 1, { caption: 'Vase' }))
    const restore = setTelegramHooks({ onFilesPending: async () => { throw new Error('queue down') } })
    try {
      await expect(finaliseSubmission(db, { workspaceId: w, submissionId: submissionOf(first), now: at(60_000) })).rejects.toThrow('queue down')
      expect(await count('products')).toBe(0)
    } finally {
      restore()
    }
  })

  it('onFilesPending is FATAL at intake too: no telegram_messages or telegram_files row stays, and the same update can be redelivered', async () => {
    const w = await ws()
    const { id } = await created(w, 2)
    const msgs = await count('telegram_messages')
    const filesBefore = await count('telegram_files')
    const late = photo(w, 9, { mediaGroupId: 'g', receivedAt: at(90_000) })
    const restore2 = setTelegramHooks({ onFilesPending: async () => { throw new Error('queue down') } })
    try {
      await expect(send(late)).rejects.toThrow('queue down')
    } finally {
      restore2()
    }
    expect(await count('telegram_messages')).toBe(msgs)
    expect(await count('telegram_files')).toBe(filesBefore)
    expect(await send(late)).toMatchObject({ outcome: 'late_attached', submissionId: id }) // the same update, redelivered
    expect(await count('telegram_files')).toBe(filesBefore + 1)
  })
})

describe('late arrival has ONE source of truth: attachRefusal agrees with latePartPolicy and with what the intake does', () => {
  const products = PRODUCT_STATUSES.flatMap((status) =>
    REVIEW_STATUSES.flatMap((reviewStatus) => [false, true].map((archived) => ({ status, reviewStatus, archived }))),
  )
  const cases = SUBMISSION_STATES.flatMap((state) => products.map((p) => ({ state, ...p })))

  it.each(cases.map((c) => [`${c.state} / ${c.status} / ${c.reviewStatus} / ${c.archived ? 'archived' : 'live'}`, c] as const))('%s', (_name, c) => {
    const product = { status: c.status, reviewStatus: c.reviewStatus, archivedAt: c.archived ? new Date() : null }
    const refusal = attachRefusal(product, c.state)
    const policy = latePartPolicy(c.state, { status: c.status, reviewStatus: c.reviewStatus, archived: c.archived })
    if (c.state === 'failed') return expect(refusal).toBe('product_closed') // decision L6: a failed submission never receives files
    if (c.state === 'discarded') return expect(refusal).toBe('submission_cancelled') // policy 'ignore'
    // collecting / finalised (an /add session whose product exists): the product rules of `product_created` apply
    const effective = latePartPolicy('product_created', { status: c.status, reviewStatus: c.reviewStatus, archived: c.archived })
    if (c.state === 'product_created') expect(effective).toBe(policy)
    if (effective === 'attach_pending') expect(refusal).toBeNull()
    else expect(refusal).toBe(c.archived || c.status === 'SOLD' ? 'product_closed' : 'late_needs_confirmation')
  })

  it('the intake (C02) and the attach step (C03) decide alike for every product state', async () => {
    for (const p of products) {
      await resetTables(pool)
      await truncateGraphileTables(pool)
      const w = await ws()
      const { id, productId } = await created(w, 1)
      await pool.query(`update products set status = $2, review_status = $3, archived_at = ${p.archived ? 'now()' : 'null'} where id = $1`, [productId, p.status, p.reviewStatus])
      const outcome = await send(photo(w, 9, { mediaGroupId: 'g', receivedAt: at(90_000) }))
      const file = (await listSubmissionFiles(db, w, id)).find((f) => f.messageId === 9n)!
      const refusal = attachRefusal({ status: p.status, reviewStatus: p.reviewStatus, archivedAt: p.archived ? new Date() : null }, 'product_created')
      if (refusal === null) {
        expect(outcome, JSON.stringify(p)).toMatchObject({ outcome: 'late_attached' })
        expect(file.downloadState).toBe('pending')
      } else {
        expect(outcome, JSON.stringify(p)).toMatchObject({ outcome: 'late_needs_confirmation' })
        expect(file.downloadState).toBe('failed')
        // the intake and the attach step write the SAME word for the same product state
        expect(file.lastError, JSON.stringify(p)).toBe(refusal)
      }
    }
  })
})
