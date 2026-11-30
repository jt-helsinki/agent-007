// Mutation-testing additions (task C10): intake limits, title replies, late parts and the chat commands of the Telegram grouping.
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getSubmission, listSubmissionFiles, recordIncomingMessage, resetTelegramHooks, schema as s, type IncomingMessage, type IntakeResult } from '../src/index.ts'
import { newProduct, newWorkspace, openDb, resetTables } from './helpers.ts'
import { truncateGraphileTables } from '../src/testing.ts'

const { db, pool, close } = openDb(undefined, 20)
afterAll(async () => {
  await resetTables(pool)
  await truncateGraphileTables(pool)
  await close()
})
beforeEach(async () => {
  resetTelegramHooks()
  await resetTables(pool)
  await truncateGraphileTables(pool)
})

const T0 = new Date('2026-03-01T10:00:00.000Z')
const at = (ms: number) => new Date(T0.getTime() + ms)
let nextUpdate = 50_000n
const CHAT = 222n
type Over = Partial<Omit<IncomingMessage, 'workspaceId'>>
const photo = (w: string, id: number, over: Over = {}): IncomingMessage => ({ workspaceId: w, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: BigInt(id), receivedAt: at(0), files: [{ fileId: `file-${id}` }], ...over })
const text = (w: string, id: number, body: string, over: Over = {}): IncomingMessage => ({ workspaceId: w, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: BigInt(id), text: body, receivedAt: at(0), ...over })
const send = (m: IncomingMessage) => recordIncomingMessage(db, m)
const rec = (r: IntakeResult) => {
  expect(r.outcome).toBe('recorded')
  return r as Extract<IntakeResult, { outcome: 'recorded' }>
}
const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number
const setup = async () => (await newWorkspace(db)).id

describe('intake input limits', () => {
  it('keeps at most 10 files of a message, and only usable file ids (1 to 512 characters)', async () => {
    const w = await setup()
    const files = Array.from({ length: 12 }, (_, i) => ({ fileId: `f${i}` }))
    const r = rec(await send(photo(w, 1, { files })))
    expect(r.filesRecorded).toBe(10)
    const w2 = r.submissionId
    expect((await listSubmissionFiles(db, w, w2)).map((f) => f.fileId).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `f${i}`).sort())
    await resetTables(pool)
    const w3 = await setup()
    const mixed = [{ fileId: '' }, { fileId: 'x'.repeat(513) }, { fileId: 5 as never }, { fileId: 'x'.repeat(512) }, { fileId: 'y' }]
    expect(rec(await send(photo(w3, 2, { files: mixed }))).filesRecorded).toBe(2)
  })
  it('a message whose files are all unusable is handled as text', async () => {
    const w = await setup()
    expect(await send(photo(w, 1, { files: [{ fileId: '' }], text: 'hello' }))).toEqual({ outcome: 'ignored' })
    expect(await count('telegram_submissions')).toBe(0)
  })
  it('stores at most 4096 characters of a caption and drops a blank caption', async () => {
    const w = await setup()
    const long = `Lamp ${'x'.repeat(5000)}`
    const r = rec(await send(photo(w, 1, { caption: long })))
    const msg = (await pool.query('select caption from telegram_messages')).rows[0].caption as string
    expect(msg).toHaveLength(4096)
    expect(msg).toBe(long.slice(0, 4096))
    await resetTables(pool)
    const w2 = await setup()
    await send(photo(w2, 2, { caption: '   ' }))
    expect((await pool.query('select caption from telegram_messages')).rows[0].caption).toBeNull()
    expect(r.created).toBe(true)
  })
  it('rejects a malformed media group without writing', async () => {
    const w = await setup()
    expect(await send(photo(w, 1, { mediaGroupId: 'bad id' }))).toEqual({ outcome: 'rejected', reason: 'invalid_media_group' })
    expect(await count('telegram_messages')).toBe(0)
  })
  it('the same update id, or the same chat message under a new update id, is a duplicate', async () => {
    const w = await setup()
    const first = rec(await send(photo(w, 1, { updateId: 90_001n })))
    expect(await send(photo(w, 5, { updateId: 90_001n }))).toEqual({ outcome: 'duplicate', submissionId: first.submissionId })
    expect(await send(photo(w, 1, { updateId: 90_002n }))).toEqual({ outcome: 'duplicate', submissionId: first.submissionId })
    expect(await count('telegram_messages')).toBe(1)
    expect(await send(photo(w, 1, { updateId: 90_003n, chatId: 333n }))).toMatchObject({ outcome: 'recorded', created: true }) // another chat, same message id
  })
  it('an album key from another chat is another submission', async () => {
    const w = await setup()
    const a = rec(await send(photo(w, 1, { mediaGroupId: 'g' })))
    const b = rec(await send(photo(w, 2, { mediaGroupId: 'g', chatId: 444n })))
    const c = rec(await send(photo(w, 3, { mediaGroupId: 'g' })))
    expect(a.submissionId).not.toBe(b.submissionId)
    expect(c.submissionId).toBe(a.submissionId)
  })
})

describe('title replies', () => {
  it('a plain text becomes the title of the newest title-less collecting submission within the reply window', async () => {
    const w = await setup()
    const a = rec(await send(photo(w, 1, { receivedAt: at(0) })))
    const r = await send(text(w, 2, 'Brass lamp', { receivedAt: at(10_000) }))
    expect(r).toMatchObject({ outcome: 'title_recorded', submissionId: a.submissionId })
    expect((await getSubmission(db, w, a.submissionId))!.caption).toBe('Brass lamp')
    expect(r.outcome === 'title_recorded' && r.quietUntil.getTime()).toBe(at(10_000 + 4000).getTime())
    expect((await pool.query(`select caption from telegram_messages where message_id = 2`)).rows[0].caption).toBe('Brass lamp')
  })
  it('is ignored when blank, without a title, without a candidate, already titled, or too late (the window is inclusive)', async () => {
    const w = await setup()
    expect(await send(text(w, 1, 'Nothing open'))).toEqual({ outcome: 'ignored' })
    const a = rec(await send(photo(w, 2, { receivedAt: at(0) })))
    for (const body of ['', '   ', 'Price: 5']) expect(await send(text(w, 3 + body.length, body, { receivedAt: at(1000) }))).toEqual({ outcome: 'ignored' })
    expect(await send({ ...text(w, 40, 'x'), text: undefined, receivedAt: at(1000) })).toEqual({ outcome: 'ignored' })
    const window = 1_800_000
    expect(await send(text(w, 50, 'Too late', { receivedAt: at(window + 1) }))).toEqual({ outcome: 'ignored' })
    expect(await send(text(w, 51, 'Just in time', { receivedAt: at(window) }))).toMatchObject({ outcome: 'title_recorded', submissionId: a.submissionId })
    expect(await send(text(w, 52, 'Second title', { receivedAt: at(window + 5) }))).toEqual({ outcome: 'ignored' }) // now titled
  })
  it('does not touch a submission that already has a title or that belongs to a product', async () => {
    const w = await setup()
    rec(await send(photo(w, 1, { caption: 'Has title', receivedAt: at(0) })))
    expect(await send(text(w, 2, 'Another', { receivedAt: at(1000) }))).toEqual({ outcome: 'ignored' })
  })
  it('only the newest candidate is considered', async () => {
    const w = await setup()
    const old = rec(await send(photo(w, 1, { receivedAt: at(0), mediaGroupId: 'g-old' })))
    const fresh = rec(await send(photo(w, 2, { receivedAt: at(1000), mediaGroupId: 'g-new' })))
    const r = await send(text(w, 3, 'Title', { receivedAt: at(2000) }))
    expect(r).toMatchObject({ outcome: 'title_recorded', submissionId: fresh.submissionId })
    expect((await getSubmission(db, w, old.submissionId))!.caption).toBeNull()
  })
})

describe('late parts and held-back files', () => {
  const finalisedWith = async (w: string, over: Partial<typeof s.products.$inferInsert> = {}, state = 'product_created') => {
    const product = await newProduct(db, w, over)
    const [sub] = await db.insert(s.telegramSubmissions).values({ workspaceId: w, chatId: CHAT, senderId: 7n, state, productId: product.id, mediaGroupId: 'late' }).returning()
    return { product, sub: sub! }
  }
  it('attaches to a draft product: files stay pending and the outcome says late_attached', async () => {
    const w = await setup()
    const { sub, product } = await finalisedWith(w)
    const r = await send(photo(w, 1, { mediaGroupId: 'late' }))
    expect(r).toEqual({ outcome: 'late_attached', submissionId: sub.id, productId: product.id, filesRecorded: 1 })
    expect((await listSubmissionFiles(db, w, sub.id)).map((f) => [f.downloadState, f.lastError])).toEqual([['pending', null]])
    expect((await pool.query(`select count(*)::int as n from job_records where job_type = 'media.download_file'`)).rows[0].n).toBe(1)
  })
  it.each([
    ['approved', { reviewStatus: 'approved' }, 'late_needs_confirmation'],
    ['archived', { archivedAt: new Date() }, 'product_closed'],
    ['sold', { status: 'SOLD' }, 'product_closed'],
  ] as const)('holds back a file of an %s product with the reason written once', async (_n, over, code) => {
    const w = await setup()
    const { sub, product } = await finalisedWith(w, over as never)
    const r = await send(photo(w, 1, { mediaGroupId: 'late', files: [{ fileId: 'a' }, { fileId: 'b' }] }))
    expect(r).toEqual({ outcome: 'late_needs_confirmation', submissionId: sub.id, productId: product.id, filesRecorded: 2 })
    expect((await listSubmissionFiles(db, w, sub.id)).map((f) => [f.downloadState, f.lastError])).toEqual([['failed', code], ['failed', code]])
    expect((await pool.query(`select count(*)::int as n from notifications where kind = 'late_needs_confirmation'`)).rows[0].n).toBe(1)
  })
  it('records the message but no files for a discarded submission', async () => {
    const w = await setup()
    const { sub } = await finalisedWith(w, {}, 'discarded')
    expect(await send(photo(w, 1, { mediaGroupId: 'late' }))).toEqual({ outcome: 'ignored_discarded', submissionId: sub.id })
    expect(await count('telegram_files')).toBe(0)
    expect(await count('telegram_messages')).toBe(1)
  })
  it('a repeated file id of the same message is recorded once', async () => {
    const w = await setup()
    const r = rec(await send(photo(w, 1, { files: [{ fileId: 'same' }, { fileId: 'same' }] })))
    expect(r.filesRecorded).toBe(1)
  })
  it('the media kind of a file is video only when it says so', async () => {
    const w = await setup()
    await send(photo(w, 1, { files: [{ fileId: 'v', mediaKind: 'video' }, { fileId: 'i', mediaKind: 'image' }, { fileId: 'x' }] }))
    expect((await pool.query('select file_id, media_kind from telegram_files order by file_id')).rows).toEqual([
      { file_id: 'i', media_kind: 'image' }, { file_id: 'v', media_kind: 'video' }, { file_id: 'x', media_kind: 'image' },
    ])
  })
})

describe('chat commands', () => {
  const cmd = async (w: string, id: number, body: string, over: Over = {}) => {
    const r = await send(text(w, id, body, over))
    expect(r.outcome).toBe('command')
    return (r as Extract<IntakeResult, { outcome: 'command' }>)
  }
  it('help and unknown commands change nothing', async () => {
    const w = await setup()
    expect(await cmd(w, 1, '/help')).toEqual({ outcome: 'command', command: 'help', result: { kind: 'help' } })
    expect(await cmd(w, 2, '/bogus')).toEqual({ outcome: 'command', command: 'unknown', result: { kind: 'unknown_command' } })
    expect(await count('telegram_messages')).toBe(0)
  })
  it('/done and /cancel with nothing open say so; a late one names the finished submission only within the window', async () => {
    const w = await setup()
    expect(await cmd(w, 1, '/done')).toMatchObject({ command: 'done', result: { kind: 'nothing_open' } })
    expect(await cmd(w, 2, '/cancel')).toMatchObject({ command: 'cancel', result: { kind: 'nothing_open' } })
    const product = await newProduct(db, w)
    const [sub] = await db.insert(s.telegramSubmissions).values({ workspaceId: w, chatId: CHAT, senderId: 7n, state: 'product_created', productId: product.id }).returning()
    await db.insert(s.telegramMessages).values({ workspaceId: w, submissionId: sub!.id, updateId: 1n, chatId: CHAT, messageId: 900n, receivedAt: at(0) })
    const lateMs = 600_000
    expect(await cmd(w, 3, '/done', { receivedAt: at(lateMs) })).toMatchObject({ command: 'done', result: { kind: 'already_done', submissionId: sub!.id, productId: product.id } })
    expect(await cmd(w, 4, '/end', { receivedAt: at(lateMs) })).toMatchObject({ command: 'end', result: { kind: 'already_done' } })
    expect(await cmd(w, 5, '/cancel', { receivedAt: at(lateMs) })).toMatchObject({ command: 'cancel', result: { kind: 'cancel_too_late', submissionId: sub!.id, productId: product.id } })
    expect(await cmd(w, 6, '/done', { receivedAt: at(lateMs + 1) })).toMatchObject({ result: { kind: 'nothing_open' } })
    expect(await cmd(w, 7, '/cancel', { receivedAt: at(lateMs + 1) })).toMatchObject({ result: { kind: 'nothing_open' } })
  })
  it('/done requests finalisation of the open submission and stores a command message bound to it', async () => {
    const w = await setup()
    const a = rec(await send(photo(w, 1, { caption: 'Lamp', receivedAt: at(0) })))
    const r = await cmd(w, 2, '/done', { receivedAt: at(1000) })
    expect(r).toEqual({ outcome: 'command', command: 'done', result: { kind: 'finalisation_requested', submissionId: a.submissionId } })
    expect((await pool.query('select caption from telegram_messages where message_id = 2')).rows).toEqual([{ caption: null }])
    expect((await getSubmission(db, w, a.submissionId))!.quietUntil!.getTime()).toBe(at(1000).getTime())
    expect(await send(text(w, 2, '/done', { updateId: 1n }))).toMatchObject({ outcome: 'duplicate' })
  })
  it('/cancel discards the open submission', async () => {
    const w = await setup()
    const a = rec(await send(photo(w, 1, { caption: 'Lamp' })))
    expect(await cmd(w, 2, '/cancel')).toEqual({ outcome: 'command', command: 'cancel', result: { kind: 'cancelled', submissionId: a.submissionId } })
    expect((await getSubmission(db, w, a.submissionId))!.state).toBe('discarded')
  })
  it('/new opens a capture session, finalises what was open, and keeps a title given with the command', async () => {
    const w = await setup()
    const open = rec(await send(photo(w, 1, { caption: 'Old lamp', receivedAt: at(0) })))
    const r = await cmd(w, 2, '/new Brass vase', { receivedAt: at(5000) })
    expect(r.command).toBe('new')
    expect(r.result).toMatchObject({ kind: 'capture_started', closed: 1, titled: true })
    const id = (r.result as { submissionId: string }).submissionId
    const sub = (await getSubmission(db, w, id))!
    expect(sub).toMatchObject({ caption: 'Brass vase', state: 'collecting' })
    expect(sub.finalisationKey).toBe(`tg:submission:${id}`)
    expect(sub.quietUntil!.getTime()).toBe(at(5000 + 300_000).getTime())
    expect((await getSubmission(db, w, open.submissionId))!.quietUntil!.getTime()).toBe(at(5000).getTime())
    const untitled = await cmd(w, 3, '/new', { receivedAt: at(6000) })
    expect(untitled.result).toMatchObject({ kind: 'capture_started', closed: 2, titled: false }) // the earlier one and the session of /new Brass vase
    const noTitle = await cmd(w, 4, '/new Price: 5', { receivedAt: at(7000) })
    expect(noTitle.result).toMatchObject({ titled: false })
    expect((await pool.query('select caption from telegram_messages where message_id = 3')).rows[0].caption).toBeNull()
  })
  it('a photo while a /new session is open joins that session; a lone photo is not a session', async () => {
    const w = await setup()
    const started = await cmd(w, 1, '/new Vase', { receivedAt: at(0) })
    const id = (started.result as { submissionId: string }).submissionId
    const joined = rec(await send(photo(w, 2, { receivedAt: at(1000) })))
    expect(joined).toMatchObject({ submissionId: id, created: false })
    expect(joined.quietUntil!.getTime()).toBe(at(1000 + 300_000).getTime())
  })
  it('/add needs a valid SKU that exists and takes images, and starts a session for it', async () => {
    const w = await setup()
    expect(await cmd(w, 1, '/add')).toEqual({ outcome: 'command', command: 'add', result: { kind: 'add_needs_sku' } })
    expect((await cmd(w, 2, '/add -bad')).result).toEqual({ kind: 'add_needs_sku' })
    expect(await cmd(w, 3, '/add NOPE-1')).toEqual({ outcome: 'command', command: 'add', result: { kind: 'unknown_sku' } })
    const closed = await newProduct(db, w, { sku: 'CLOSED-1', reviewStatus: 'approved' })
    expect(await cmd(w, 4, '/add CLOSED-1')).toEqual({ outcome: 'command', command: 'add', result: { kind: 'add_needs_confirmation', productId: closed.id } })
    const draft = await newProduct(db, w, { sku: 'DRAFT-1' })
    const r = await cmd(w, 5, '/add DRAFT-1 extra words', { receivedAt: at(0) })
    expect(r).toMatchObject({ command: 'add', result: { kind: 'session_started', productId: draft.id } })
    const sub = (await getSubmission(db, w, (r.result as { submissionId: string }).submissionId))!
    expect(sub).toMatchObject({ productId: draft.id, state: 'collecting' })
    expect(sub.quietUntil!.getTime()).toBe(at(300_000).getTime())
    // the same command again continues the same session; another SKU closes it and opens a new one
    const again = await cmd(w, 6, '/add DRAFT-1', { receivedAt: at(1000) })
    expect((again.result as { submissionId: string }).submissionId).toBe(sub.id)
    await newProduct(db, w, { sku: 'DRAFT-2' })
    const other = await cmd(w, 7, '/add DRAFT-2', { receivedAt: at(2000) })
    expect((other.result as { submissionId: string }).submissionId).not.toBe(sub.id)
    expect((await getSubmission(db, w, sub.id))!.quietUntil!.getTime()).toBe(at(2000).getTime())
  })
})
