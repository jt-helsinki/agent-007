import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cancelSubmission, dbFromPool, finaliseSubmission, getSubmission, listSubmissionFiles, recordIncomingMessage, requestFinalisation, schema as s,
  JobError, NonRetryableError, parsePayload, resetTelegramHooks, setTelegramHooks, SubmissionConflictError, type IncomingMessage, type IntakeResult,
} from '../src/index.ts'
import { updateSubmission } from '../src/telegram-submissions.ts'
import { allowSeveralWorkspaces, expectDbError, PG, newProduct, newWorkspace, openDb, resetTables, restoreSingleWorkspace } from './helpers.ts'
import { truncateGraphileTables } from '../src/testing.ts'

// A seam for the `failed` path: one chosen createProduct call writes everything and THEN throws a ProductError (the real function
// is used otherwise). The code under test wraps the call in a savepoint, so the writes must disappear.
const seam = vi.hoisted(() => ({ failNext: null as string | null }))
vi.mock('../src/products.ts', async (importActual) => {
  const actual = await importActual<typeof import('../src/products.ts')>()
  const { inTransaction } = await import('../src/tx.ts')
  return {
    ...actual,
    createProduct: (async (db: Parameters<typeof actual.createProduct>[0], input: Parameters<typeof actual.createProduct>[1]) => {
      if (!seam.failNext) return actual.createProduct(db, input)
      const code = seam.failNext as never
      seam.failNext = null
      return inTransaction(db, async (tx) => {
        await actual.createProduct(tx, input)
        throw new actual.ProductError(code)
      })
    }) as typeof actual.createProduct,
  }
})

// Real PostgreSQL. Several workspaces are needed for the isolation test: the single-workspace index is dropped and ALWAYS restored.
const { db, pool, close } = openDb(undefined, 20)
beforeAll(() => allowSeveralWorkspaces(pool))
afterAll(async () => {
  await resetTables(pool)
  await truncateGraphileTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
beforeEach(async () => {
  resetTelegramHooks()
  seam.failNext = null
  await resetTables(pool)
  await truncateGraphileTables(pool)
})

const T0 = new Date('2026-03-01T10:00:00.000Z')
const at = (ms: number) => new Date(T0.getTime() + ms)
let nextUpdate = 1000n
const CHAT = 111n

type Over = Partial<Omit<IncomingMessage, 'workspaceId'>>
async function ws() {
  return (await newWorkspace(db)).id
}
function photo(workspaceId: string, messageId: number, over: Over = {}): IncomingMessage {
  return {
    workspaceId, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: BigInt(messageId), receivedAt: at(0),
    files: [{ fileId: `file-${messageId}`, fileUniqueId: `u-${messageId}` }], ...over,
  }
}
const send = (m: IncomingMessage) => recordIncomingMessage(db, m)
const text = (workspaceId: string, messageId: number, body: string, over: Over = {}) => send({ workspaceId, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: BigInt(messageId), text: body, receivedAt: at(0), ...over })
const recorded = (r: IntakeResult) => {
  expect(r.outcome).toBe('recorded')
  return r as Extract<IntakeResult, { outcome: 'recorded' }>
}

const jobs = async () =>
  (await pool.query(`select j.key, j.run_at, j.payload, q.queue_name, j.attempts
    from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id
    left join graphile_worker._private_job_queues q on q.id = j.job_queue_id where t.identifier = 'telegram.finalise_submission' order by j.id`)).rows as {
    key: string; run_at: Date; payload: Record<string, unknown>; queue_name: string; attempts: number
  }[]
const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number
const productsOf = async () => (await pool.query(`select * from products order by created_at`)).rows

describe('intake: albums, duplicates and order', () => {
  it('groups album parts that arrive out of order into ONE submission; the caption comes from the lowest message id, not the arrival order', async () => {
    const w = await ws()
    const m = (id: number, over: Over = {}) => photo(w, id, { mediaGroupId: 'g1', ...over })
    const a = recorded(await send(m(103, { receivedAt: at(0) })))
    expect(a.created).toBe(true)
    const b = recorded(await send(m(101, { caption: 'Brass candle holder\nPrice: 12.50', receivedAt: at(500) })))
    const c = recorded(await send(m(102, { caption: 'ignored later caption', receivedAt: at(300) })))
    expect(new Set([a.submissionId, b.submissionId, c.submissionId]).size).toBe(1)
    expect(b.created).toBe(false)
    const sub = (await getSubmission(db, w, a.submissionId))!
    expect(sub.caption).toBe('Brass candle holder\nPrice: 12.50')
    expect(sub.state).toBe('collecting')
    expect(await count('telegram_messages')).toBe(3)
    const files = await listSubmissionFiles(db, w, sub.id)
    expect(files.map((f) => f.messageId)).toEqual([101n, 102n, 103n])
    expect(files.every((f) => f.downloadState === 'pending')).toBe(true)
    // the timer follows the newest receive time, an older part cannot pull it in: c (300ms) arrived after b (500ms) in message order but earlier in time
    expect(sub.quietUntil!.getTime()).toBe(at(500 + 4000).getTime())
    expect(c.quietUntil!.getTime()).toBe(at(500 + 4000).getTime())
  })

  it('stores a duplicate update (same update_id) and a redelivery under a NEW update id (same chat and message id) once, and enqueues nothing more', async () => {
    const w = await ws()
    const first = photo(w, 5, { mediaGroupId: 'g2', caption: 'Lamp' })
    const r1 = recorded(await send(first))
    const before = (await jobs())[0]!
    const dup = await send({ ...first, receivedAt: at(60_000) })
    expect(dup).toEqual({ outcome: 'duplicate', submissionId: r1.submissionId })
    const dup2 = await send({ ...first, updateId: 999_999n, receivedAt: at(60_000) })
    expect(dup2).toEqual({ outcome: 'duplicate', submissionId: r1.submissionId })
    expect(await count('telegram_messages')).toBe(1)
    expect(await count('telegram_files')).toBe(1)
    expect(await count('telegram_submissions')).toBe(1)
    const after = await jobs()
    expect(after).toHaveLength(1)
    expect(after[0]!.run_at.getTime()).toBe(before.run_at.getTime()) // the duplicate did not move the timer
    expect((await getSubmission(db, w, r1.submissionId))!.version).toBe(2) // created (1) + one part; the duplicates changed nothing
  })

  it('treats a photo without a media group as its own submission each time (no silent merge of separate products)', async () => {
    const w = await ws()
    const a = recorded(await send(photo(w, 1, { caption: 'Vase' })))
    const b = recorded(await send(photo(w, 2, { caption: 'Mug' })))
    expect(a.submissionId).not.toBe(b.submissionId)
    expect(await jobs()).toHaveLength(2)
  })

  it('persists the timer as a job: ids-only payload, jobKey per submission, one pending job however many parts, run_at = last part + quiet window', async () => {
    const w = await ws()
    const a = recorded(await send(photo(w, 1, { mediaGroupId: 'g', caption: 'Vase', receivedAt: at(0) })))
    await send(photo(w, 2, { mediaGroupId: 'g', receivedAt: at(1000) }))
    await send(photo(w, 3, { mediaGroupId: 'g', receivedAt: at(2000) }))
    const [job, ...rest] = await jobs()
    expect(rest).toHaveLength(0)
    expect(job!.key).toBe(`telegram.finalise_submission:${a.submissionId}`)
    expect(job!.payload).toEqual({ workspaceId: w, submissionId: a.submissionId })
    expect(job!.run_at.getTime()).toBe(at(2000 + 4000).getTime())
    expect(job!.queue_name).toMatch(/^tg:[0-9a-f]{16}$/)
    // the chat id is not in the queue: no payload field holds it (compared as values, not as a substring of random UUIDs and timestamps)
    expect(Object.values(job!.payload).map(String)).not.toContain(String(CHAT))
    expect(Object.keys(job!.payload).sort()).toEqual(['submissionId', 'workspaceId'])
    const ledger = (await pool.query(`select status, entity_type from job_records where job_type = 'telegram.finalise_submission'`)).rows
    expect(ledger).toEqual([{ status: 'queued', entity_type: 'telegram_submission' }])
  })

  it('reads the quiet window from settings', async () => {
    const w = await ws()
    await pool.query(`insert into settings (workspace_id, key, value) values ($1, 'telegram.capture', '{"quietMs": 9000}')`, [w])
    const a = recorded(await send(photo(w, 1, { caption: 'Vase', receivedAt: at(0) })))
    expect(a.quietUntil!.getTime()).toBe(at(9000).getTime())
  })

  it('rolls back everything (rows AND job) when the surrounding transaction fails', async () => {
    const w = await ws()
    await expect(
      db.transaction(async (tx) => {
        recorded(await recordIncomingMessage(tx, photo(w, 1, { mediaGroupId: 'g', caption: 'Vase' })))
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await count('telegram_submissions')).toBe(0)
    expect(await count('telegram_messages')).toBe(0)
    expect(await count('telegram_files')).toBe(0)
    expect(await count('job_records')).toBe(0)
    expect(await jobs()).toHaveLength(0)
  })

  it('concurrent redeliveries of the same update store one message (per-chat serialisation + unique keys)', async () => {
    const w = await ws()
    const m = photo(w, 9, { mediaGroupId: 'gc', caption: 'Vase' })
    const results = await Promise.all(Array.from({ length: 8 }, () => send(m)))
    expect(results.filter((r) => r.outcome === 'recorded')).toHaveLength(1)
    expect(results.filter((r) => r.outcome === 'duplicate')).toHaveLength(7)
    expect(await count('telegram_messages')).toBe(1)
    expect(await jobs()).toHaveLength(1)
  })

  it('isolates chats: the same media group id in two chats is two submissions, and a command only touches its own chat', async () => {
    const w = await ws()
    const a = recorded(await send(photo(w, 1, { mediaGroupId: 'same', caption: 'A', chatId: 1n })))
    const b = recorded(await send(photo(w, 1, { mediaGroupId: 'same', caption: 'B', chatId: 2n })))
    expect(a.submissionId).not.toBe(b.submissionId)
    const cancel = await text(w, 2, '/cancel', { chatId: 1n })
    expect(cancel).toMatchObject({ outcome: 'command', result: { kind: 'cancelled', submissionId: a.submissionId } })
    expect((await getSubmission(db, w, a.submissionId))!.state).toBe('discarded')
    expect((await getSubmission(db, w, b.submissionId))!.state).toBe('collecting')
    expect((await jobs()).map((j) => j.payload.submissionId)).toEqual([b.submissionId])
  })

  it('scopes by workspace: another workspace cannot finalise, cancel or read a submission', async () => {
    const w1 = await ws()
    const w2 = await ws()
    const a = recorded(await send(photo(w1, 1, { caption: 'Vase' })))
    expect(await finaliseSubmission(db, { workspaceId: w2, submissionId: a.submissionId, now: at(60_000) })).toEqual({ outcome: 'not_found' })
    expect(await cancelSubmission(db, { workspaceId: w2, submissionId: a.submissionId })).toEqual({ outcome: 'not_found' })
    expect(await requestFinalisation(db, { workspaceId: w2, submissionId: a.submissionId })).toEqual({ outcome: 'not_found' })
    expect(await getSubmission(db, w2, a.submissionId)).toBeNull()
    expect(await productsOf()).toHaveLength(0)
  })

  it('answers a malformed media group id with `rejected` (no throw: a poison update must not block the cursor) and writes nothing', async () => {
    const w = await ws()
    expect(await send(photo(w, 1, { mediaGroupId: 'bad group id!' }))).toEqual({ outcome: 'rejected', reason: 'invalid_media_group' })
    expect(await send(photo(w, 2, { mediaGroupId: 'x'.repeat(65) }))).toEqual({ outcome: 'rejected', reason: 'invalid_media_group' })
    expect(await count('telegram_submissions')).toBe(0)
    expect(await count('telegram_messages')).toBe(0)
  })

  it('ignores a message with neither files nor text, and unrelated plain text', async () => {
    const w = await ws()
    expect(await send({ workspaceId: w, updateId: 1n, chatId: CHAT, senderId: 7n, messageId: 1n })).toEqual({ outcome: 'ignored' })
    expect(await text(w, 2, 'hello there')).toEqual({ outcome: 'ignored' })
    expect(await count('telegram_messages')).toBe(0)
  })
})

describe('finalisation: exactly once', () => {
  const album = async (w: string, caption = 'Brass candle holder\nPrice: 12.50\nCost: 3,20\nCondition: Good\nLocation: Shelf A2\nNotes: small dent\nFrom grandma') => {
    const first = recorded(await send(photo(w, 11, { mediaGroupId: 'ga', caption, receivedAt: at(0) })))
    for (const id of [12, 13, 14]) await send(photo(w, id, { mediaGroupId: 'ga', receivedAt: at(id * 10) }))
    return first.submissionId
  }

  it('creates ONE UNLISTED draft product from the quiet album with parsed fields, stock 1 and a worker/telegram audit event', async () => {
    const w = await ws()
    const id = await album(w)
    const done = await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(60_000) })
    expect(done).toMatchObject({ outcome: 'created', fileCount: 4 })
    const [p] = await productsOf()
    expect(await productsOf()).toHaveLength(1)
    expect(p).toMatchObject({
      original_title: 'Brass candle holder', title: null, status: 'UNLISTED', review_status: 'draft', default_price_minor: '1250', cost_minor: '320', currency: 'EUR',
      condition: 'Good', location: 'Shelf A2', on_hand: 1, attributes: { notes: 'small dent\nFrom grandma' },
    })
    const sub = (await getSubmission(db, w, id))!
    expect(sub).toMatchObject({ state: 'product_created', productId: p.id, quietUntil: null, finalisationKey: `tg:album:${CHAT}:ga` })
    const audit = (await pool.query(`select actor_type, actor_user_id, action, change->>'source' as source from audit_logs where target_id = $1`, [p.id])).rows
    expect(audit).toEqual([{ actor_type: 'worker', actor_user_id: null, action: 'product.create', source: 'telegram' }])
    expect((await listSubmissionFiles(db, w, id)).every((f) => f.downloadState === 'pending' && f.productImageId === null)).toBe(true)
  })

  it('is idempotent: running it again (job re-delivery) changes nothing and creates no second product', async () => {
    const w = await ws()
    const id = await album(w)
    const first = await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(60_000) })
    const version = (await getSubmission(db, w, id))!.version
    for (let i = 0; i < 3; i++) expect(await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(120_000) })).toMatchObject({ outcome: 'already_created', productId: (first as { productId: string }).productId })
    expect(await productsOf()).toHaveLength(1)
    expect((await getSubmission(db, w, id))!.version).toBe(version)
    expect(await count('inventory_movements')).toBe(1)
    expect(await count('audit_logs')).toBe(1)
  })

  it('creates one product when many finalisations race (two workers / duplicate jobs)', async () => {
    const w = await ws()
    const id = await album(w)
    const results = await Promise.all(Array.from({ length: 10 }, () => finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(60_000) })))
    expect(results.filter((r) => r.outcome === 'created')).toHaveLength(1)
    expect(results.filter((r) => r.outcome === 'already_created')).toHaveLength(9)
    expect(await productsOf()).toHaveLength(1)
    expect(await count('inventory_movements')).toBe(1)
  })

  it('does not finalise before the quiet window: it re-arms the persisted timer instead (stale or early run)', async () => {
    const w = await ws()
    const id = await album(w)
    const sub = (await getSubmission(db, w, id))!
    const early = await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(1000) })
    expect(early).toEqual({ outcome: 'rescheduled', runAt: sub.quietUntil })
    expect(await productsOf()).toHaveLength(0)
    expect((await jobs())).toHaveLength(1)
    expect((await jobs())[0]!.run_at.getTime()).toBe(sub.quietUntil!.getTime())
  })

  it('survives a restart: a brand-new connection pool with no in-memory state finalises from the persisted timer alone', async () => {
    const w = await ws()
    const id = await album(w)
    const quiet = (await getSubmission(db, w, id))!.quietUntil!
    const fresh = new Pool({ connectionString: process.env.DATABASE_URL })
    try {
      const restarted = dbFromPool(fresh)
      expect(await finaliseSubmission(restarted, { workspaceId: w, submissionId: id, now: new Date(quiet.getTime() - 1) })).toMatchObject({ outcome: 'rescheduled' })
      expect(await finaliseSubmission(restarted, { workspaceId: w, submissionId: id, now: new Date(quiet.getTime() + 1) })).toMatchObject({ outcome: 'created' })
    } finally {
      await fresh.end()
    }
    expect(await productsOf()).toHaveLength(1)
  })

  it('/done finalises before the timer: the pending job is replaced by one due now, and the product follows', async () => {
    const w = await ws()
    const id = await album(w)
    const result = await text(w, 20, '/done@MyBot', { botUsername: 'mybot', receivedAt: at(1000) })
    expect(result).toMatchObject({ outcome: 'command', command: 'done', result: { kind: 'finalisation_requested', submissionId: id } })
    const list = await jobs()
    expect(list).toHaveLength(1)
    expect(list[0]!.run_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(1001) })).toMatchObject({ outcome: 'created' })
    // a repeated /done is harmless
    expect(await text(w, 21, '/done')).toMatchObject({ result: { kind: 'already_done', submissionId: id } })
    expect(await requestFinalisation(db, { workspaceId: w, submissionId: id })).toMatchObject({ outcome: 'already_done' })
    expect(await productsOf()).toHaveLength(1)
  })

  it('ignores /done@otherbot', async () => {
    const w = await ws()
    await album(w)
    expect(await text(w, 20, '/done@otherbot', { botUsername: 'mybot' })).toEqual({ outcome: 'ignored' })
  })

  it('/cancel after parts discards the submission, removes the timer job, marks the files not-to-download and makes later runs a no-op', async () => {
    const w = await ws()
    const id = await album(w)
    expect(await text(w, 30, '/cancel')).toMatchObject({ outcome: 'command', result: { kind: 'cancelled', submissionId: id } })
    expect((await getSubmission(db, w, id))!).toMatchObject({ state: 'discarded', quietUntil: null })
    expect(await jobs()).toHaveLength(0)
    expect((await pool.query(`select status from job_records`)).rows).toEqual([{ status: 'cancelled' }])
    expect((await listSubmissionFiles(db, w, id)).every((f) => f.downloadState === 'failed' && f.lastError === 'submission_cancelled')).toBe(true)
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(60_000) })).toEqual({ outcome: 'discarded' })
    expect(await cancelSubmission(db, { workspaceId: w, submissionId: id })).toEqual({ outcome: 'already_cancelled' })
    // an album part that arrives after the cancel is recorded for deduplication only: no file, no timer, no product
    const late = await send(photo(w, 15, { mediaGroupId: 'ga' }))
    expect(late).toEqual({ outcome: 'ignored_discarded', submissionId: id })
    expect(await jobs()).toHaveLength(0)
    expect(await productsOf()).toHaveLength(0)
    expect((await listSubmissionFiles(db, w, id)).length).toBe(4)
  })

  it('/cancel after the product exists is too late (the product is not touched)', async () => {
    const w = await ws()
    const id = await album(w)
    await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(60_000) })
    expect(await cancelSubmission(db, { workspaceId: w, submissionId: id })).toMatchObject({ outcome: 'too_late' })
    expect((await getSubmission(db, w, id))!.state).toBe('product_created')
    expect(await productsOf()).toHaveLength(1)
  })

  it('checks the optimistic version on cancel and /done', async () => {
    const w = await ws()
    const id = await album(w)
    const v = (await getSubmission(db, w, id))!.version
    expect(await cancelSubmission(db, { workspaceId: w, submissionId: id, expectedVersion: v + 5 })).toEqual({ outcome: 'conflict' })
    expect(await requestFinalisation(db, { workspaceId: w, submissionId: id, expectedVersion: v + 5 })).toEqual({ outcome: 'conflict' })
    expect((await getSubmission(db, w, id))!.state).toBe('collecting')
    expect(await cancelSubmission(db, { workspaceId: w, submissionId: id, expectedVersion: v })).toEqual({ outcome: 'cancelled' })
  })

  it('a missing title is not a product: it asks for one, a plain text reply supplies it, then the product is created', async () => {
    const w = await ws()
    const first = recorded(await send(photo(w, 1, { receivedAt: at(0) })))
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: first.submissionId, now: at(60_000) })).toEqual({ outcome: 'needs_title', submissionId: first.submissionId })
    expect((await getSubmission(db, w, first.submissionId))!.quietUntil).toBeNull()
    expect(await productsOf()).toHaveLength(0)
    // a command-looking reply is not a title; a real reply is
    const reply = await text(w, 2, 'Blue ceramic vase\nPrice: 40', { receivedAt: at(61_000) })
    expect(reply).toMatchObject({ outcome: 'title_recorded', submissionId: first.submissionId })
    expect(await text(w, 2, 'Blue ceramic vase\nPrice: 40', { updateId: 5n })).toMatchObject({ outcome: 'duplicate' })
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: first.submissionId, now: at(70_000) })).toMatchObject({ outcome: 'created' })
    expect((await productsOf())[0]).toMatchObject({ original_title: 'Blue ceramic vase', default_price_minor: '4000' })
  })

  it('keeps unusable amounts and unsupported currencies in the notes instead of failing or inventing a currency', async () => {
    const w = await ws()
    const first = recorded(await send(photo(w, 1, { caption: 'Vase\nPrice: 5 XYZ\nCost: 1,234', receivedAt: at(0) })))
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: first.submissionId, now: at(60_000) })).toMatchObject({ outcome: 'created' })
    expect((await productsOf())[0]).toMatchObject({ currency: 'EUR', default_price_minor: null, cost_minor: null, attributes: { notes: 'Price: 5 XYZ\nCost: 1.234' } })
  })

  it('applies Quantity as the initial stock and the workspace default currency', async () => {
    const w = await ws()
    await pool.query(`update workspaces set default_currency = 'SEK' where id = $1`, [w])
    const first = recorded(await send(photo(w, 1, { caption: 'Mugs\nQty: 4\nPrice: 9', receivedAt: at(0) })))
    await finaliseSubmission(db, { workspaceId: w, submissionId: first.submissionId, now: at(60_000) })
    expect((await productsOf())[0]).toMatchObject({ on_hand: 4, currency: 'SEK', default_price_minor: '900' })
  })
})

describe('late arrival', () => {
  const finalisedAlbum = async (w: string) => {
    const first = recorded(await send(photo(w, 1, { mediaGroupId: 'gl', caption: 'Vase', receivedAt: at(0) })))
    await send(photo(w, 2, { mediaGroupId: 'gl', receivedAt: at(10) }))
    const done = await finaliseSubmission(db, { workspaceId: w, submissionId: first.submissionId, now: at(60_000) })
    return { id: first.submissionId, productId: (done as { productId: string }).productId }
  }

  it('attaches a late album part to the UNLISTED, unapproved product as a pending file; no second product, no new timer; a duplicate of it is ignored', async () => {
    const w = await ws()
    const { id, productId } = await finalisedAlbum(w)
    const jobsBefore = await jobs() // the timer job the test did not run (finalise was called directly); a late part must not touch it
    const late = photo(w, 3, { mediaGroupId: 'gl', receivedAt: at(90_000) })
    expect(await send(late)).toEqual({ outcome: 'late_attached', submissionId: id, productId, filesRecorded: 1 })
    expect(await send(late)).toMatchObject({ outcome: 'duplicate' })
    const files = await listSubmissionFiles(db, w, id)
    expect(files).toHaveLength(3)
    expect(files.at(-1)).toMatchObject({ messageId: 3n, downloadState: 'pending', productImageId: null })
    expect(await productsOf()).toHaveLength(1)
    expect(await jobs()).toEqual(jobsBefore)
    expect((await getSubmission(db, w, id))!.state).toBe('product_created')
  })

  it('does NOT attach to an approved, listed or archived product: the part is recorded as needing confirmation and its file is held back', async () => {
    for (const [change, code] of [[`review_status = 'approved'`, 'late_needs_confirmation'], [`archived_at = now()`, 'product_closed']] as const) {
      await resetTables(pool)
      const w = await ws()
      const { id, productId } = await finalisedAlbum(w)
      await pool.query(`update products set ${change} where id = $1`, [productId])
      expect(await send(photo(w, 3, { mediaGroupId: 'gl' }))).toEqual({ outcome: 'late_needs_confirmation', submissionId: id, productId, filesRecorded: 1 })
      const held = (await listSubmissionFiles(db, w, id)).at(-1)!
      expect(held).toMatchObject({ downloadState: 'failed', lastError: code })
      expect(await productsOf()).toHaveLength(1)
    }
  })

  it('a part arriving after the title-less submission was cancelled never revives it', async () => {
    const w = await ws()
    const first = recorded(await send(photo(w, 1, { mediaGroupId: 'gx' })))
    await text(w, 2, '/cancel')
    expect(await send(photo(w, 3, { mediaGroupId: 'gx' }))).toEqual({ outcome: 'ignored_discarded', submissionId: first.submissionId })
  })
})

describe('/add <SKU>: add images to an existing product', () => {
  it('starts a session, collects photos (also an album) into it, and closes without creating a product', async () => {
    const w = await ws()
    const product = await newProduct(db, w, { sku: 'P-12' })
    const started = await text(w, 1, '/add P-12')
    expect(started).toMatchObject({ outcome: 'command', result: { kind: 'session_started', productId: product.id } })
    const sessionId = (started as { result: { submissionId: string } }).result.submissionId
    const a = recorded(await send(photo(w, 2, { receivedAt: at(1000) })))
    const b = recorded(await send(photo(w, 3, { mediaGroupId: 'ga', receivedAt: at(2000) })))
    expect([a.submissionId, b.submissionId]).toEqual([sessionId, sessionId])
    const sub = (await getSubmission(db, w, sessionId))!
    expect(sub.quietUntil!.getTime()).toBeGreaterThan(at(2000).getTime() + 100_000) // session window (5 minutes by default), not the 4 s album window
    expect(await text(w, 4, '/done')).toMatchObject({ result: { kind: 'finalisation_requested', submissionId: sessionId } })
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: sessionId, now: at(10_000) })).toMatchObject({ outcome: 'session_closed', productId: product.id, fileCount: 2 })
    expect(await productsOf()).toHaveLength(1)
    expect((await getSubmission(db, w, sessionId))!.state).toBe('product_created')
    // the next photo starts a fresh submission again
    const next = recorded(await send(photo(w, 5, { caption: 'Other' })))
    expect(next.submissionId).not.toBe(sessionId)
  })

  it('refuses an unknown or malformed SKU; an empty session is discarded', async () => {
    const w = await ws()
    expect(await text(w, 1, '/add P-404')).toMatchObject({ result: { kind: 'unknown_sku' } })
    expect(await text(w, 3, '/add')).toMatchObject({ result: { kind: 'add_needs_sku' } })
    expect(await text(w, 4, "/add x'; drop table products;--")).toMatchObject({ result: { kind: 'add_needs_sku' } })
    await newProduct(db, w, { sku: 'P-1' })
    const started = await text(w, 5, '/add P-1')
    const id = (started as { result: { submissionId: string } }).result.submissionId
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(10 * 60_000) })).toEqual({ outcome: 'empty' })
    expect((await getSubmission(db, w, id))!.state).toBe('discarded')
  })

  it('does not look at another workspace for the SKU', async () => {
    const w1 = await ws()
    const w2 = await ws()
    await newProduct(db, w2, { sku: 'P-77' })
    expect(await text(w1, 1, '/add P-77')).toMatchObject({ result: { kind: 'unknown_sku' } })
  })
})

describe('commands', () => {
  it('answers /help and unknown commands without touching the database', async () => {
    const w = await ws()
    expect(await text(w, 1, '/help')).toEqual({ outcome: 'command', command: 'help', result: { kind: 'help' } })
    expect(await text(w, 2, '/search lamp')).toEqual({ outcome: 'command', command: 'unknown', result: { kind: 'unknown_command' } })
    expect(await count('telegram_submissions')).toBe(0)
  })
  it('/done and /cancel with nothing open say so', async () => {
    const w = await ws()
    expect(await text(w, 1, '/done')).toMatchObject({ result: { kind: 'nothing_open' } })
    expect(await text(w, 2, '/cancel')).toMatchObject({ result: { kind: 'nothing_open' } })
  })
})

describe('commands are idempotent on update_id and on chat + message id', () => {
  const both = async (w: string, original: IncomingMessage) => {
    const again = await send({ ...original, receivedAt: at(500_000) })
    const renumbered = await send({ ...original, updateId: nextUpdate++, receivedAt: at(500_000) })
    return [again, renumbered]
  }
  const cmd = (w: string, messageId: number, body: string, over: Over = {}): IncomingMessage =>
    ({ workspaceId: w, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: BigInt(messageId), text: body, receivedAt: at(1000), ...over })

  it('a replayed /cancel does not cancel the NEXT album', async () => {
    const w = await ws()
    const a = recorded(await send(photo(w, 1, { mediaGroupId: 'gA', caption: 'A' })))
    const cancel = cmd(w, 2, '/cancel')
    expect(await send(cancel)).toMatchObject({ result: { kind: 'cancelled', submissionId: a.submissionId } })
    const b = recorded(await send(photo(w, 3, { mediaGroupId: 'gB', caption: 'B', receivedAt: at(2000) })))
    const jobsBefore = await jobs()
    for (const r of await both(w, cancel)) expect(r).toEqual({ outcome: 'duplicate', submissionId: a.submissionId })
    expect((await getSubmission(db, w, b.submissionId))!.state).toBe('collecting')
    expect(await jobs()).toEqual(jobsBefore)
  })

  it('a replayed /done does not finalise the NEXT album early', async () => {
    const w = await ws()
    const a = recorded(await send(photo(w, 1, { mediaGroupId: 'gA', caption: 'A' })))
    const done = cmd(w, 2, '/done')
    expect(await send(done)).toMatchObject({ result: { kind: 'finalisation_requested', submissionId: a.submissionId } })
    await finaliseSubmission(db, { workspaceId: w, submissionId: a.submissionId, now: at(10_000) })
    const b = recorded(await send(photo(w, 3, { mediaGroupId: 'gB', caption: 'B', receivedAt: at(20_000) })))
    const before = (await getSubmission(db, w, b.submissionId))!
    const jobsBefore = await jobs()
    for (const r of await both(w, done)) expect(r).toEqual({ outcome: 'duplicate', submissionId: a.submissionId })
    expect(await getSubmission(db, w, b.submissionId)).toEqual(before)
    expect(await jobs()).toEqual(jobsBefore)
  })

  it('a replayed /add opens no second session and does not move the timer', async () => {
    const w = await ws()
    await newProduct(db, w, { sku: 'P-1' })
    const add = cmd(w, 1, '/add P-1')
    const started = await send(add)
    const sessionId = (started as { result: { submissionId: string } }).result.submissionId
    const before = (await getSubmission(db, w, sessionId))!
    const jobsBefore = await jobs()
    for (const r of await both(w, add)) expect(r).toEqual({ outcome: 'duplicate', submissionId: sessionId })
    expect(await count('telegram_submissions')).toBe(1)
    expect(await getSubmission(db, w, sessionId)).toEqual(before)
    expect(await jobs()).toEqual(jobsBefore)
  })

  it('a replayed /done does not close the next session; a command with nothing to act on stores nothing', async () => {
    const w = await ws()
    await newProduct(db, w, { sku: 'P-1' })
    const first = await send(cmd(w, 1, '/add P-1'))
    const firstId = (first as { result: { submissionId: string } }).result.submissionId
    const close = cmd(w, 2, '/done')
    await send(close)
    await finaliseSubmission(db, { workspaceId: w, submissionId: firstId, now: at(10_000) })
    const second = await send(cmd(w, 3, '/add P-1', { receivedAt: at(20_000) }))
    const secondId = (second as { result: { submissionId: string } }).result.submissionId
    expect(secondId).not.toBe(firstId)
    const before = (await getSubmission(db, w, secondId))!
    for (const r of await both(w, close)) expect(r).toEqual({ outcome: 'duplicate', submissionId: firstId })
    expect(await getSubmission(db, w, secondId)).toEqual(before)
    const other = await ws()
    expect(await text(other, 1, '/cancel')).toMatchObject({ result: { kind: 'nothing_open' } })
    expect((await pool.query('select count(*)::int as n from telegram_messages where workspace_id = $1', [other])).rows[0].n).toBe(0)
  })
})

describe('plain text as a title is bounded', () => {
  it('ignores a text that comes later than titleReplyMs (default 30 minutes) after the title-less submission', async () => {
    const w = await ws()
    const a = recorded(await send(photo(w, 1, { receivedAt: at(0) })))
    expect(await text(w, 2, 'Blue vase', { receivedAt: at(2 * 3_600_000) })).toEqual({ outcome: 'ignored' })
    expect((await getSubmission(db, w, a.submissionId))!.caption).toBeNull()
    expect(await text(w, 3, 'Blue vase', { receivedAt: at(29 * 60_000) })).toMatchObject({ outcome: 'title_recorded' })
  })
  it('honours a configured titleReplyMs', async () => {
    const w = await ws()
    await pool.query(`insert into settings (workspace_id, key, value) values ($1, 'telegram.capture', '{"titleReplyMs": 60000}')`, [w])
    recorded(await send(photo(w, 1, { receivedAt: at(0) })))
    expect(await text(w, 2, 'Blue vase', { receivedAt: at(61_000) })).toEqual({ outcome: 'ignored' })
  })
  it('only the NEWEST collecting submission is a candidate: an older title-less one is not revived when the newest has a title', async () => {
    const w = await ws()
    const a = recorded(await send(photo(w, 1, { receivedAt: at(0) })))
    await send(photo(w, 2, { caption: 'Titled B', receivedAt: at(1000) }))
    expect(await text(w, 3, 'Some other words', { receivedAt: at(2000) })).toEqual({ outcome: 'ignored' })
    expect((await getSubmission(db, w, a.submissionId))!.caption).toBeNull()
    expect(await count('telegram_messages')).toBe(2)
  })
})

describe('/add respects the late-image policy at /add time', () => {
  it.each([
    ['LISTED', { status: 'LISTED' as const }],
    ['SOLD', { status: 'SOLD' as const, onHand: 0 }],
    ['approved', { reviewStatus: 'approved' }],
    ['archived', { archivedAt: new Date() }],
  ])('%s product: needs confirmation, no session, no timer', async (_name, over) => {
    const w = await ws()
    const product = await newProduct(db, w, { sku: 'P-5', ...over })
    expect(await text(w, 1, '/add P-5')).toEqual({ outcome: 'command', command: 'add', result: { kind: 'add_needs_confirmation', productId: product.id } })
    expect(await count('telegram_submissions')).toBe(0)
    expect(await count('telegram_messages')).toBe(0)
    expect(await jobs()).toHaveLength(0)
  })
})

describe('/cancel and /done just after the product exists', () => {
  it('answer cancel_too_late and already_done with the product id, within lateCommandMs; the product is untouched', async () => {
    const w = await ws()
    const first = recorded(await send(photo(w, 1, { mediaGroupId: 'g', caption: 'Vase', receivedAt: at(0) })))
    const done = await finaliseSubmission(db, { workspaceId: w, submissionId: first.submissionId, now: at(10_000) })
    const productId = (done as { productId: string }).productId
    expect(await text(w, 2, '/cancel', { receivedAt: at(60_000) })).toMatchObject({ result: { kind: 'cancel_too_late', submissionId: first.submissionId, productId } })
    expect(await text(w, 3, '/done', { receivedAt: at(60_000) })).toMatchObject({ result: { kind: 'already_done', submissionId: first.submissionId, productId } })
    expect(await productsOf()).toHaveLength(1)
    expect((await getSubmission(db, w, first.submissionId))!.state).toBe('product_created')
    // later than lateCommandMs (10 minutes) after the last message: nothing to talk about
    expect(await text(w, 4, '/cancel', { receivedAt: at(11 * 60_000) })).toMatchObject({ result: { kind: 'nothing_open' } })
  })
})

describe('the failed state', () => {
  const failingAlbum = async (w: string) => {
    const first = recorded(await send(photo(w, 1, { mediaGroupId: 'gf', caption: 'Vase\nPrice: 5', receivedAt: at(0) })))
    seam.failNext = 'stock_rejected'
    const result = await finaliseSubmission(db, { workspaceId: w, submissionId: first.submissionId, now: at(60_000) })
    return { id: first.submissionId, result }
  }
  it('a ProductError leaves state failed, no timer and NOTHING of the half-created product (savepoint rolled back)', async () => {
    const w = await ws()
    const { id, result } = await failingAlbum(w)
    expect(result).toEqual({ outcome: 'failed', submissionId: id, code: 'stock_rejected' })
    expect(await getSubmission(db, w, id)).toMatchObject({ state: 'failed', quietUntil: null, productId: null, finalisationKey: null })
    expect(await count('products')).toBe(0)
    expect(await count('inventory_movements')).toBe(0)
    expect(await count('audit_logs')).toBe(0)
    expect(await count('settings')).toBe(0) // not even the SKU counter moved
  })
  it('an explicit /done retries it and creates the product; a second run is a no-op', async () => {
    const w = await ws()
    const { id } = await failingAlbum(w)
    expect(await text(w, 2, '/done', { receivedAt: at(61_000) })).toMatchObject({ result: { kind: 'finalisation_requested', submissionId: id } })
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(62_000) })).toMatchObject({ outcome: 'created' })
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(63_000) })).toMatchObject({ outcome: 'already_created' })
    expect(await productsOf()).toHaveLength(1)
  })
  it('/cancel discards it', async () => {
    const w = await ws()
    const { id } = await failingAlbum(w)
    expect(await text(w, 2, '/cancel', { receivedAt: at(61_000) })).toMatchObject({ result: { kind: 'cancelled', submissionId: id } })
    expect((await getSubmission(db, w, id))!.state).toBe('discarded')
  })
  it('a late photo on a failed submission is recorded without arming a timer', async () => {
    const w = await ws()
    const { id } = await failingAlbum(w)
    const jobsBefore = await jobs()
    const r = await send(photo(w, 2, { mediaGroupId: 'gf', receivedAt: at(70_000) }))
    expect(r).toMatchObject({ outcome: 'recorded', submissionId: id, state: 'failed', filesRecorded: 1 })
    expect(await jobs()).toEqual(jobsBefore)
    expect((await getSubmission(db, w, id))!.quietUntil).toBeNull()
  })
})

describe('finalisation inside a failing outer transaction', () => {
  it('rolls back the product, the stock movement, the audit event and the state change', async () => {
    const w = await ws()
    const first = recorded(await send(photo(w, 1, { caption: 'Vase', receivedAt: at(0) })))
    await expect(
      db.transaction(async (tx) => {
        expect(await finaliseSubmission(tx, { workspaceId: w, submissionId: first.submissionId, now: at(60_000) })).toMatchObject({ outcome: 'created' })
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await count('products')).toBe(0)
    expect(await count('inventory_movements')).toBe(0)
    expect(await count('audit_logs')).toBe(0)
    expect(await getSubmission(db, w, first.submissionId)).toMatchObject({ state: 'collecting', productId: null })
  })
})

describe('races at the edge', () => {
  it('a photo does not land on an /add session that another transaction closed while it waited for the lock', async () => {
    const w = await ws()
    await newProduct(db, w, { sku: 'P-1' })
    const started = await text(w, 1, '/add P-1')
    const sessionId = (started as { result: { submissionId: string } }).result.submissionId
    const closer = await pool.connect()
    try {
      await closer.query('begin')
      await closer.query('select id from telegram_submissions where id = $1 for update', [sessionId])
      await closer.query(`update telegram_submissions set state = 'product_created' where id = $1`, [sessionId])
      const photoResult = send(photo(w, 2, { receivedAt: at(1000) }))
      for (let i = 0; i < 100; i++) {
        const waiting = (await pool.query(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows[0].n
        if (waiting > 0) break
        await new Promise((r) => setTimeout(r, 50))
      }
      await closer.query('commit')
      const r = recorded(await photoResult)
      expect(r.submissionId).not.toBe(sessionId)
      expect(r.created).toBe(true)
    } finally {
      closer.release()
    }
  })
})

describe('the optimistic version check', () => {
  it('a stale version throws SubmissionConflictError (an ordinary error, so the job retries) and changes nothing', async () => {
    const w = await ws()
    const a = recorded(await send(photo(w, 1, { caption: 'Vase' })))
    const stale = (await getSubmission(db, w, a.submissionId))!
    await pool.query('update telegram_submissions set version = version + 1 where id = $1', [a.submissionId])
    const error = await updateSubmission(db, stale, { caption: 'changed' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SubmissionConflictError)
    expect(error).not.toBeInstanceOf(NonRetryableError)
    expect((await getSubmission(db, w, a.submissionId))!.caption).toBe('Vase')
  })
  it('finalisation_key is the last line of defence: two submissions cannot share one', async () => {
    const w = await ws()
    const row = (chat: bigint) => ({ workspaceId: w, chatId: chat, senderId: 1n, finalisationKey: 'tg:album:1:g', state: 'product_created' })
    await db.insert(s.telegramSubmissions).values(row(1n))
    await expectDbError(db.insert(s.telegramSubmissions).values(row(2n)), { code: PG.unique, constraint: 'telegram_submissions_finalisation_key_unique' })
  })
})

describe('the C03 and C06 seams (hooks called inside the transaction; spies replace the defaults)', () => {
  it('onFilesPending is called with the right file ids at created, session_closed and late_attached; onSubmissionEvent at created, needs_title and late_needs_confirmation', async () => {
    const files = vi.fn(async (_tx: unknown, _event: { fileIds: readonly string[] }) => undefined)
    const events = vi.fn(async (_tx: unknown, _event: unknown) => undefined)
    const restore = setTelegramHooks({ onFilesPending: files, onSubmissionEvent: events })
    try {
      const w = await ws()
      // created
      const a = recorded(await send(photo(w, 1, { mediaGroupId: 'g', caption: 'Vase', receivedAt: at(0) })))
      await send(photo(w, 2, { mediaGroupId: 'g', receivedAt: at(1) }))
      const all = (await listSubmissionFiles(db, w, a.submissionId)).map((f) => f.id)
      const created = await finaliseSubmission(db, { workspaceId: w, submissionId: a.submissionId, now: at(60_000) })
      expect(files).toHaveBeenLastCalledWith(expect.anything(), { workspaceId: w, submissionId: a.submissionId, fileIds: expect.arrayContaining(all), reason: 'created' })
      expect(files.mock.calls.at(-1)![1].fileIds).toHaveLength(2)
      expect(events).toHaveBeenLastCalledWith(expect.anything(), { workspaceId: w, submissionId: a.submissionId, event: 'created', productId: (created as { productId: string }).productId })
      // late_attached: only the NEW file id
      files.mockClear()
      await send(photo(w, 3, { mediaGroupId: 'g', receivedAt: at(90_000) }))
      const third = (await listSubmissionFiles(db, w, a.submissionId)).find((f) => f.messageId === 3n)!
      expect(files).toHaveBeenCalledTimes(1)
      expect(files).toHaveBeenCalledWith(expect.anything(), { workspaceId: w, submissionId: a.submissionId, fileIds: [third.id], reason: 'late_attached' })
      // late_needs_confirmation
      await pool.query(`update products set review_status = 'approved'`)
      files.mockClear()
      await send(photo(w, 4, { mediaGroupId: 'g', receivedAt: at(95_000) }))
      expect(files).not.toHaveBeenCalled()
      expect(events).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ event: 'late_needs_confirmation', submissionId: a.submissionId }))
      // needs_title
      const t = recorded(await send(photo(w, 10, { receivedAt: at(100_000) })))
      await finaliseSubmission(db, { workspaceId: w, submissionId: t.submissionId, now: at(200_000) })
      expect(events).toHaveBeenLastCalledWith(expect.anything(), { workspaceId: w, submissionId: t.submissionId, event: 'needs_title' })
      // session_closed
      await newProduct(db, w, { sku: 'P-9' })
      const started = await text(w, 20, '/add P-9', { receivedAt: at(300_000) })
      const sid = (started as { result: { submissionId: string } }).result.submissionId
      await send(photo(w, 21, { receivedAt: at(301_000) }))
      files.mockClear()
      await finaliseSubmission(db, { workspaceId: w, submissionId: sid, now: at(900_000) })
      const sessionFiles = (await listSubmissionFiles(db, w, sid)).map((f) => f.id)
      expect(files).toHaveBeenCalledWith(expect.anything(), { workspaceId: w, submissionId: sid, fileIds: sessionFiles, reason: 'session_closed' })
    } finally {
      restore()
    }
  })
  it('a hook that throws rolls the whole change back (it runs inside the transaction)', async () => {
    const restore = setTelegramHooks({ onFilesPending: async () => { throw new Error('hook failed') } })
    try {
      const w = await ws()
      const a = recorded(await send(photo(w, 1, { caption: 'Vase', receivedAt: at(0) })))
      await expect(finaliseSubmission(db, { workspaceId: w, submissionId: a.submissionId, now: at(60_000) })).rejects.toThrow('hook failed')
      expect(await count('products')).toBe(0)
      expect((await getSubmission(db, w, a.submissionId))!.state).toBe('collecting')
    } finally {
      restore()
    }
  })
})

describe('the catalogue entry', () => {
  it('has a strict ids-only payload: uuids, no extra key, no caption or chat id', () => {
    const ok = { workspaceId: randomUUID(), submissionId: randomUUID() }
    expect(parsePayload('telegram.finalise_submission', ok)).toEqual(ok)
    for (const bad of [{ ...ok, caption: 'x' }, { ...ok, chatId: 1 }, { submissionId: ok.submissionId }, { ...ok, submissionId: 'nope' }]) {
      expect(() => parsePayload('telegram.finalise_submission', bad)).toThrow(JobError)
    }
  })
})

describe('data hygiene', () => {
  it('never puts a caption or a chat id into a job payload, the ledger or the queue name', async () => {
    const w = await ws()
    recorded(await send(photo(w, 1, { caption: 'Secret title 4242', chatId: 8675309n, mediaGroupId: 'gp' })))
    const dump = JSON.stringify([(await jobs()), (await pool.query('select * from job_records')).rows])
    expect(dump).not.toMatch(/Secret title|8675309/)
    expect(await count('outbox')).toBe(0)
  })
})
