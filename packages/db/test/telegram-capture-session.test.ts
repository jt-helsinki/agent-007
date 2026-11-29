import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { finaliseSubmission, getSubmission, listSubmissionFiles, recordIncomingMessage, resetTelegramHooks, type IncomingMessage, type IntakeResult } from '../src/index.ts'
import { newProduct, newWorkspace, openDb, resetTables } from './helpers.ts'
import { truncateGraphileTables } from '../src/testing.ts'

// Task C07: /new capture sessions on real PostgreSQL (one workspace, as in production).
const { db, pool, close } = openDb()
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
let nextUpdate = 5000n
const CHAT = 222n
type Over = Partial<Omit<IncomingMessage, 'workspaceId'>>
const ws = async () => (await newWorkspace(db)).id
const photo = (w: string, id: number, over: Over = {}): IncomingMessage => ({
  workspaceId: w, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: BigInt(id), receivedAt: at(0), files: [{ fileId: `f-${id}`, fileUniqueId: `u-${id}` }], ...over,
})
const text = (w: string, id: number, body: string, over: Over = {}) => recordIncomingMessage(db, { workspaceId: w, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: BigInt(id), text: body, receivedAt: at(0), ...over })
const send = (m: IncomingMessage) => recordIncomingMessage(db, m)
const started = (r: IntakeResult) => {
  expect(r).toMatchObject({ outcome: 'command', result: { kind: 'capture_started' } })
  return (r as { result: { submissionId: string; closed: number; titled: boolean } }).result
}
const recorded = (r: IntakeResult) => {
  expect(r.outcome).toBe('recorded')
  return r as Extract<IntakeResult, { outcome: 'recorded' }>
}
const productRows = async () => (await pool.query('select id, original_title, status, review_status from products order by created_at')).rows
const jobCount = async () => (await pool.query(`select count(*)::int n from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'telegram.finalise_submission'`)).rows[0].n as number

describe('/new capture session', () => {
  it('several single photos and an album after /new Title join ONE submission; /done gives one UNLISTED product with every image', async () => {
    const w = await ws()
    const s = started(await text(w, 1, '/new Brass candle holder\nPrice: 12'))
    expect(s).toMatchObject({ closed: 0, titled: true })
    const ids = [
      recorded(await send(photo(w, 2, { receivedAt: at(1000) }))),
      recorded(await send(photo(w, 3, { receivedAt: at(60_000) }))),
      recorded(await send(photo(w, 4, { mediaGroupId: 'ga', receivedAt: at(70_000) }))),
      recorded(await send(photo(w, 5, { mediaGroupId: 'ga', receivedAt: at(70_100) }))),
    ].map((r) => r.submissionId)
    expect(new Set(ids)).toEqual(new Set([s.submissionId]))
    expect(await productRows()).toHaveLength(0) // a lone photo during a session must not create a product
    const sub = (await getSubmission(db, w, s.submissionId))!
    expect(sub.quietUntil!.getTime()).toBe(at(70_100 + 300_000).getTime()) // session window, refreshed by the newest photo; no 4 s timer
    expect((await text(w, 6, '/done', { receivedAt: at(80_000) })).outcome).toBe('command')
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: s.submissionId, now: at(80_000) })).toMatchObject({ outcome: 'created', fileCount: 4 })
    const rows = await productRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ original_title: 'Brass candle holder', status: 'UNLISTED', review_status: 'draft' })
    expect(await listSubmissionFiles(db, w, s.submissionId)).toHaveLength(4)
    expect((await getSubmission(db, w, s.submissionId))!.state).toBe('product_created')
    // after close, a new photo starts a normal lone submission
    const next = recorded(await send(photo(w, 9, { caption: 'Other', receivedAt: at(90_000) })))
    expect(next.submissionId).not.toBe(s.submissionId)
  })

  it('the window lapsing FINALISES (never discards); without a title it waits as needs_title', async () => {
    const w = await ws()
    const s = started(await text(w, 1, '/new Lamp'))
    recorded(await send(photo(w, 2, { receivedAt: at(1000) })))
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: s.submissionId, now: at(10_000) })).toMatchObject({ outcome: 'rescheduled' }) // too early
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: s.submissionId, now: at(1000 + 300_000) })).toMatchObject({ outcome: 'created', fileCount: 1 })
    expect((await getSubmission(db, w, s.submissionId))!.state).toBe('product_created')
    expect(await productRows()).toHaveLength(1)

    const t = started(await text(w, 10, '/new', { receivedAt: at(400_000) }))
    expect(t.titled).toBe(false)
    recorded(await send(photo(w, 11, { receivedAt: at(401_000) })))
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: t.submissionId, now: at(401_000 + 300_000) })).toMatchObject({ outcome: 'needs_title' })
    const sub = (await getSubmission(db, w, t.submissionId))!
    expect(sub.state).toBe('collecting') // kept, not discarded
    // a plain-text reply supplies the title and re-arms the SESSION window
    expect(await text(w, 12, 'Blue vase', { receivedAt: at(710_000) })).toMatchObject({ outcome: 'title_recorded' })
    expect((await getSubmission(db, w, t.submissionId))!.quietUntil!.getTime()).toBe(at(710_000 + 300_000).getTime())
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: t.submissionId, now: at(1_010_000) })).toMatchObject({ outcome: 'created' })
    expect((await productRows()).map((r) => r.original_title)).toEqual(['Lamp', 'Blue vase'])
  })

  it('the title can come from the first captioned photo', async () => {
    const w = await ws()
    const s = started(await text(w, 1, '/new'))
    recorded(await send(photo(w, 2, { receivedAt: at(1000) })))
    recorded(await send(photo(w, 3, { caption: 'Red coat', receivedAt: at(2000) })))
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: s.submissionId, now: at(400_000) })).toMatchObject({ outcome: 'created', fileCount: 2 })
    expect((await productRows())[0]).toMatchObject({ original_title: 'Red coat' })
  })

  it('/cancel discards the session and fails its pending files as submission_cancelled', async () => {
    const w = await ws()
    const s = started(await text(w, 1, '/new Lamp'))
    recorded(await send(photo(w, 2, { receivedAt: at(1000) })))
    expect(await text(w, 3, '/cancel', { receivedAt: at(2000) })).toMatchObject({ result: { kind: 'cancelled' } })
    expect((await getSubmission(db, w, s.submissionId))!.state).toBe('discarded')
    expect((await listSubmissionFiles(db, w, s.submissionId)).map((f) => [f.downloadState, f.lastError])).toEqual([['failed', 'submission_cancelled']])
    expect(await jobCount()).toBe(0)
    expect(await productRows()).toHaveLength(0)
  })

  it('an empty session (no photo) is discarded by /done or lapse and never creates a product', async () => {
    const w = await ws()
    const s = started(await text(w, 1, '/new Lamp'))
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: s.submissionId, now: at(400_000) })).toEqual({ outcome: 'empty' })
    expect((await getSubmission(db, w, s.submissionId))!.state).toBe('discarded')
    expect(await productRows()).toHaveLength(0)
  })

  it('/new finalises what is open first; /new twice gives two products', async () => {
    const w = await ws()
    const lone = recorded(await send(photo(w, 1, { caption: 'Lone', receivedAt: at(0) }))) // 4 s window still open
    const a = started(await text(w, 2, '/new First', { receivedAt: at(1000) }))
    expect(a.closed).toBe(1)
    recorded(await send(photo(w, 3, { receivedAt: at(2000) })))
    const b = started(await text(w, 4, '/new Second', { receivedAt: at(3000) }))
    expect(b.closed).toBe(2) // the lone photo and the first session are still collecting until their due jobs run
    recorded(await send(photo(w, 5, { receivedAt: at(4000) })))
    expect(new Set([lone.submissionId, a.submissionId, b.submissionId]).size).toBe(3)
    for (const id of [lone.submissionId, a.submissionId]) expect(await finaliseSubmission(db, { workspaceId: w, submissionId: id, now: at(5000) })).toMatchObject({ outcome: 'created' })
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: b.submissionId, now: at(500_000) })).toMatchObject({ outcome: 'created' })
    expect((await productRows()).map((r) => r.original_title).sort()).toEqual(['First', 'Lone', 'Second'])
  })

  it('/new does NOT end an /add session: it only finalises it, and /end (like /done) ends either kind', async () => {
    const w = await ws()
    const product = await newProduct(db, w, { sku: 'P-77' })
    const add = await text(w, 1, '/add P-77')
    const addId = (add as { result: { submissionId: string } }).result.submissionId
    recorded(await send(photo(w, 2, { receivedAt: at(1000) })))
    // a photo after /add goes to the add session, never a new submission
    expect(recorded(await send(photo(w, 3, { receivedAt: at(2000) }))).submissionId).toBe(addId)
    // /end ends the add session
    expect(await text(w, 4, '/end', { receivedAt: at(3000) })).toMatchObject({ result: { kind: 'finalisation_requested', submissionId: addId } })
    expect(await finaliseSubmission(db, { workspaceId: w, submissionId: addId, now: at(3000) })).toMatchObject({ outcome: 'session_closed', productId: product.id, fileCount: 2 })
    // /new during an /add session finalises it (as /done would) and opens a capture session that takes the next photos
    const add2 = (await text(w, 5, '/add P-77', { receivedAt: at(10_000) })) as { result: { submissionId: string } }
    const n = started(await text(w, 6, '/new Fresh', { receivedAt: at(11_000) }))
    expect(n.closed).toBe(1)
    expect(recorded(await send(photo(w, 7, { receivedAt: at(12_000) }))).submissionId).toBe(n.submissionId)
    expect((await getSubmission(db, w, add2.result.submissionId))!.quietUntil!.getTime()).toBe(at(11_000).getTime()) // finalise requested now
    // and /end ends a capture session
    expect(await text(w, 8, '/end', { receivedAt: at(13_000) })).toMatchObject({ result: { kind: 'finalisation_requested', submissionId: n.submissionId } })
  })

  it('commands are idempotent: a replayed /new opens nothing and finalises nothing again; duplicates and out-of-order photos are safe', async () => {
    const w = await ws()
    const open = { workspaceId: w, updateId: nextUpdate++, chatId: CHAT, senderId: 7n, messageId: 1n, text: '/new Lamp', receivedAt: at(0) }
    const s = started(await send(open))
    const p2 = photo(w, 2, { receivedAt: at(1000) })
    recorded(await send(p2))
    expect(await send(p2)).toEqual({ outcome: 'duplicate', submissionId: s.submissionId })
    expect(await send({ ...open, updateId: nextUpdate++ })).toEqual({ outcome: 'duplicate', submissionId: s.submissionId })
    // out of order: a lower message id arrives after a higher one
    recorded(await send(photo(w, 5, { receivedAt: at(3000) })))
    recorded(await send(photo(w, 4, { receivedAt: at(2000) })))
    expect((await getSubmission(db, w, s.submissionId))!.quietUntil!.getTime()).toBe(at(3000 + 300_000).getTime())
    expect((await pool.query('select count(*)::int n from telegram_submissions')).rows[0].n).toBe(1)
    expect(await jobCount()).toBe(1)
    expect(await listSubmissionFiles(db, w, s.submissionId)).toHaveLength(3)
  })

  it('a lone photo with no open session keeps today\'s behaviour (own submission, 4 s window)', async () => {
    const w = await ws()
    const a = recorded(await send(photo(w, 1, { caption: 'One', receivedAt: at(0) })))
    const b = recorded(await send(photo(w, 2, { caption: 'Two', receivedAt: at(500) })))
    expect(a.submissionId).not.toBe(b.submissionId)
    expect(a.quietUntil!.getTime()).toBe(at(4000).getTime())
  })

  it('restart safety: the session and its timer are in PostgreSQL (nothing in memory)', async () => {
    const w = await ws()
    const s = started(await text(w, 1, '/new Lamp'))
    recorded(await send(photo(w, 2, { receivedAt: at(1000) })))
    const job = (await pool.query(`select run_at from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'telegram.finalise_submission' and j.key = $1`, [`telegram.finalise_submission:${s.submissionId}`])).rows
    expect(job).toHaveLength(1)
    expect(new Date(job[0].run_at).getTime()).toBe(at(1000 + 300_000).getTime())
  })
})
