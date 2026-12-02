// Report exports (task RPT03) on real PostgreSQL and a real temp directory: the generated files carry the SERVER figures (compared with `runReport`),
// formulas are neutralised, and every failure ends in an explicit failed state with a fixed code and no stray file.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import {
  claimReportExport, createReportExport, customerOrders, financialEntries, getReportExport, marketplaceAccounts, NonRetryableError, orderLines, products, runReport, type Db,
} from '@marketplace/db'
import { EXPORT_MAX_BYTES, formatMoney } from '@marketplace/domain'
import { FilesystemStorage, StorageError, type Storage } from '@marketplace/storage'
import { buildExportDocument } from '../src/exports/document.ts'
import { renderCsv } from '../src/exports/csv.ts'
import { renderXlsx } from '../src/exports/xlsx.ts'
import { renderPdf } from '../src/exports/pdf.ts'
import { classifyExportFailure, generateExport } from '../src/exports/generate.ts'
import { reportsSweepExports } from '../src/tasks/exports.ts'
import type { WorkerServices } from '../src/media/services.ts'
import { FakeTelegramFileClient } from '../src/telegram/fake-file-client.ts'
import { makeContext } from '../test-support/media.ts'
import { openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'

let h: Handles
let db: Db
let workspaceId: string
let userId: string
let dir: string
let storage: FilesystemStorage
const MAY = { from: '2026-05-01', to: '2026-05-31' }
const HOSTILE = '=HYPERLINK("http://evil.example","x")'

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
  db = h.appDb
})
after(async () => {
  await h?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  await h.owner.query('create unique index if not exists workspaces_single on workspaces ((true))')
  workspaceId = (await h.owner.query(`insert into workspaces (name) values ('export test') returning id`)).rows[0].id as string
  userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'o-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = mkdtempSync(join(tmpdir(), 'export-test-'))
  storage = new FilesystemStorage(dir)
})

/** A Storage that delegates to the real one except for the given methods (the real adapter has private fields, so no prototype trick). */
const wrapStorage = (over: Partial<Storage>): Storage => ({
  put: (...a) => storage.put(...a), get: (...a) => storage.get(...a), stat: (k) => storage.stat(k), exists: (k) => storage.exists(k), delete: (k) => storage.delete(k), list: () => storage.list(), ...over,
})
const services = (over: Partial<WorkerServices> = {}): WorkerServices => ({ storage, sweepTmp: null, telegramFiles: new FakeTelegramFileClient(), derive: async () => { throw new Error('not used') }, ...over })

async function fixture() {
  const [a] = await db.insert(marketplaceAccounts).values({ workspaceId, providerKey: 'mock', displayName: HOSTILE, externalAccountId: 'a', enabled: true }).returning()
  const [b] = await db.insert(marketplaceAccounts).values({ workspaceId, providerKey: 'mock_ledger', displayName: 'Shop B', externalAccountId: 'b', enabled: true }).returning()
  const order = async (acct: string, at: string, unit: bigint, over: { pay?: string; currency?: string; cost?: bigint | null; qty?: number } = {}) => {
    const currency = over.currency ?? 'EUR'
    const [o] = await db.insert(customerOrders).values({ workspaceId, accountId: acct, externalOrderId: `o-${randomUUID()}`, orderedAt: new Date(at), paidAt: new Date(at), paymentState: over.pay ?? 'paid', currency }).returning()
    await db.insert(orderLines).values({ workspaceId, orderId: o!.id, externalLineId: `l-${randomUUID()}`, quantity: over.qty ?? 1, unitPriceMinor: unit, currency, ...(over.cost ? { costSnapshotMinor: over.cost, costSnapshotCurrency: currency } : {}) })
    return o!.id
  }
  const entry = (accountId: string, orderId: string, entryType: string, amountMinor: bigint, over: Partial<typeof financialEntries.$inferInsert> = {}) =>
    db.insert(financialEntries).values({ workspaceId, accountId, orderId, entryType, currency: 'EUR', amountMinor, effectiveAt: new Date('2026-05-15T00:00:00Z'), source: 'orders.poll', completeness: 'complete', ...over })
  const o1 = await order(a!.id, '2026-05-10T10:00:00Z', 10000n, { cost: 4000n })
  await entry(a!.id, o1, 'fee', -1000n)
  await entry(a!.id, o1, 'shipping', 500n)
  const o2 = await order(a!.id, '2026-05-11T10:00:00Z', 5000n, { qty: 2, pay: 'partially_refunded', cost: 1500n })
  await entry(a!.id, o2, 'fee', -800n)
  await entry(a!.id, o2, 'refund', 0n, { completeness: 'incomplete', sourceRef: 'r:o2' })
  const o3 = await order(a!.id, '2026-05-12T10:00:00Z', 3000n, { pay: 'refunded' }) // no cost
  await entry(a!.id, o3, 'fee', -300n, { completeness: 'estimated' })
  await entry(a!.id, o3, 'refund', -3000n)
  const o4 = await order(b!.id, '2026-05-13T10:00:00Z', 8000n, { currency: 'USD', cost: 2000n })
  await entry(b!.id, o4, 'fee', -500n, { currency: 'USD' })
  await db.insert(products).values({ workspaceId, sku: '+SKU-1', originalTitle: HOSTILE, title: HOSTILE, currency: 'EUR', onHand: 3, costMinor: 1200n, category: '@cat' })
  await db.insert(products).values({ workspaceId, sku: '-SKU-2', originalTitle: 'No cost', title: '-2+3', currency: 'EUR', onHand: 2 })
}

async function request(format: 'csv' | 'xlsx' | 'pdf', over: Partial<Parameters<typeof createReportExport>[1]> = {}) {
  return createReportExport(db, { workspaceId, actorUserId: userId, format, scope: MAY, ...over })
}
const fileOf = async (id: string) => {
  const row = (await getReportExport(db, workspaceId, id))!
  const { stream } = await storage.get(row.storageKey!)
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(c as Buffer)
  return { row, bytes: Buffer.concat(chunks) }
}
const generate = (id: string, over: Parameters<typeof makeContext>[2] = {}, svc: WorkerServices = services()) => generateExport({ workspaceId, exportId: id }, makeContext(db, svc, over))

/** Minimal CSV parser (quoted fields). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (quoted) { if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else quoted = false } else field += c }
    else if (c === '"') quoted = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\r') { /* skip */ }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = '' }
    else field += c
  }
  return rows
}
/** The unzipped parts of an XLSX. */
function unzip(buf: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const count = buf.readUInt16LE(end + 10)
  let p = buf.readUInt32LE(end + 16)
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10); const csize = buf.readUInt32LE(p + 20)
    const nlen = buf.readUInt16LE(p + 28); const xlen = buf.readUInt16LE(p + 30); const clen = buf.readUInt16LE(p + 32); const off = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('ascii')
    const dataStart = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28)
    const raw = buf.subarray(dataStart, dataStart + csize)
    out.set(name, (method === 8 ? inflateRawSync(raw) : raw).toString('utf8'))
    p += 46 + nlen + xlen + clen
  }
  return out
}

describe('report export generation', { skip: skipDb }, () => {
  test('CSV: every amount equals the runReport figure; unknown stays a word, never 0; metadata present', async () => {
    await fixture()
    const row = await request('csv')
    await generate(row.id)
    const { row: done, bytes } = await fileOf(row.id)
    assert.equal(done.status, 'ready')
    assert.equal(done.bytes, bytes.length)
    const text = bytes.toString('utf8').replace(/^﻿/, '')
    const rows = parseCsv(text)
    const metaValue = (label: string) => rows.find((r) => r[0] === label)?.[1]
    assert.equal(metaValue('Notice'), 'Management information, not tax accounting.')
    assert.match(metaValue('Metrics')!, /sales\.revenue v1/)
    assert.equal(metaValue('Time zone'), 'Europe/Helsinki')
    assert.equal(metaValue('Export id'), row.id)

    const report = await runReport(db, workspaceId, row.scope, row.metricIds)
    const section = (title: string) => {
      const at = rows.findIndex((r) => r[0] === title)
      assert.ok(at >= 0, `section ${title}`)
      const header = rows[at + 1]!
      const body: Record<string, string>[] = []
      for (let i = at + 2; rows[i] && rows[i]![0] !== '' ; i++) body.push(Object.fromEntries(header.map((k, c) => [k, rows[i]![c]!])))
      return body
    }
    const rev = section('Sales and net item revenue')
    for (const r of report.metrics['sales.revenue']!.rows) {
      const line = rev.find((x) => x.Currency === r.currency)!
      assert.equal(line['Gross item revenue'], formatMoney({ minor: r.gross.minor, currency: r.currency as 'EUR' }))
      assert.equal(line.Refunds, r.refunds.amountMinor === null ? 'Unknown' : formatMoney({ minor: r.refunds.amountMinor, currency: r.currency as 'EUR' }))
      assert.equal(line['Refunds status'], r.refunds.status)
      assert.equal(line['Net item revenue'], formatMoney({ minor: r.netItem.amountMinor!, currency: r.currency as 'EUR' }))
      assert.equal(line['Net item revenue status'], r.netItem.status)
    }
    const eur = rev.find((x) => x.Currency === 'EUR')!
    assert.equal(eur['Refunds status'], 'incomplete')
    const contrib = section('Contribution profit')
    for (const r of report.metrics['sales.contribution']!.rows) {
      const line = contrib.find((x) => x.Currency === r.currency)!
      assert.equal(line.Contribution, formatMoney({ minor: r.contribution.amount.minor, currency: r.currency as 'EUR' }))
      assert.equal(line['Contribution status'], r.contribution.status)
      assert.equal(line['Fees status'], r.components.fees.status)
      assert.equal(line['Cost of goods sold (lines)'], formatMoney({ minor: r.components.costOfGoodsSold.amountMinor!, currency: r.currency as 'EUR' }))
    }
    assert.equal(contrib.find((x) => x.Currency === 'EUR')!['Contribution status'], 'incomplete') // missing cost: never read as zero
    const valuation = section('Inventory valuation (as of the report instant)')
    const val = report.metrics['inventory.valuation']!.rows[0]!
    assert.equal(valuation[0]!.Value, formatMoney({ minor: val.value.amountMinor!, currency: 'EUR' }))
    assert.equal(valuation[0]!['Value status'], 'incomplete')
    assert.equal(valuation[0]!['Units without a recorded cost'], '2')
    // The ledger and the two currencies are separate rows, never added.
    assert.deepEqual(rev.map((x) => x.Currency).sort(), ['EUR', 'USD'])
  })

  test('formula injection: hostile account name, category and metadata are neutralised in CSV and XLSX; amounts stay numbers', async () => {
    await fixture()
    const csvRow = await request('csv', { scope: { ...MAY, category: '=cmd|calc' } })
    const xlsxRow = await request('xlsx', { scope: { ...MAY, category: '=cmd|calc' } })
    await generate(csvRow.id)
    await generate(xlsxRow.id)
    const csv = (await fileOf(csvRow.id)).bytes.toString('utf8')
    assert.ok(csv.includes(`"'${HOSTILE.replaceAll('"', '""')}"`), 'hostile account name is prefixed with an apostrophe')
    assert.ok(!/(^|,|\r\n)"?=HYPERLINK/.test(csv), 'no field starts with the formula')
    assert.ok(csv.includes("Category filter,'=cmd|calc"))
    const rows = parseCsv(csv)
    for (const r of rows) for (const cell of r) if (/^[=+@\t\r]/.test(cell)) assert.fail(`unneutralised cell: ${cell.slice(0, 20)}`)
    const refunds = rows.find((r) => r.includes('-5000.00') || r.includes('-30.00'))
    assert.ok(refunds, 'a negative amount is written as a plain number, not prefixed')
    const parts = unzip((await fileOf(xlsxRow.id)).bytes)
    const sheets = [...parts.entries()].filter(([n]) => n.startsWith('xl/worksheets/')).map(([, x]) => x).join('\n')
    assert.ok(!/<f[ >]/.test(sheets), 'no formula element anywhere')
    assert.ok(!/<t[^>]*>[=+@-]/.test(sheets.replace(/<t[^>]*>-\d/g, '')), 'no text cell starts with a formula sign')
    assert.ok(sheets.includes("&apos;") === false && sheets.includes(`'=HYPERLINK`), 'hostile name neutralised in the sheet')
  })

  test('XLSX and PDF are valid containers with the metadata and the same document rows', async () => {
    await fixture()
    const x = await request('xlsx')
    const p = await request('pdf')
    await generate(x.id)
    await generate(p.id)
    const parts = unzip((await fileOf(x.id)).bytes)
    assert.ok(parts.has('[Content_Types].xml') && parts.has('xl/workbook.xml') && parts.has('xl/worksheets/sheet1.xml'))
    assert.match(parts.get('xl/workbook.xml')!, /name="About"/)
    assert.match(parts.get('xl/worksheets/sheet1.xml')!, /Management information, not tax accounting\./)
    const pdf = (await fileOf(p.id)).bytes
    const text = pdf.toString('latin1')
    assert.ok(text.startsWith('%PDF-1.4') && text.trimEnd().endsWith('%%EOF'))
    assert.match(text, /Management information, not tax accounting\./)
    assert.match(text, /sales\.revenue v1/)
    const startxref = Number(/startxref\n(\d+)/.exec(text)![1])
    assert.ok(text.slice(startxref).startsWith('xref'), 'the xref offset is exact')
  })

  test('a redelivered job after success is a no-op: one file, one ready row; a retry after a crash replaces the half-written file', async () => {
    await fixture()
    const row = await request('csv')
    await generate(row.id)
    const first = (await getReportExport(db, workspaceId, row.id))!
    const ctx = makeContext(db, services())
    await generateExport({ workspaceId, exportId: row.id }, ctx)
    assert.ok(ctx.lines.some((l) => l.includes('already ready')))
    const again = (await getReportExport(db, workspaceId, row.id))!
    assert.equal(again.version, first.version)
    assert.equal((await storage.list()).filter((e) => e.key.startsWith('exports/')).length, 1)

    const row2 = await request('csv')
    assert.equal((await claimReportExport(db, workspaceId, row2.id)).kind, 'claimed') // generating, as after a crash
    const key = `exports/${workspaceId}/${row2.id}.csv`
    await storage.put(key, Buffer.from('half written'), { maxBytes: 100 })
    await generate(row2.id)
    const done = await fileOf(row2.id)
    assert.equal(done.row.status, 'ready')
    assert.notEqual(done.bytes.toString(), 'half written')
  })

  test('failure: storage write failure retries (released), then ends failed storage_write_failed on the last attempt, no file left', async () => {
    await fixture()
    const row = await request('csv')
    const failing: Storage = wrapStorage({ put: async () => { throw new StorageError('io_error') } })
    const svc = services({ storage: failing })
    await assert.rejects(generate(row.id, { attempt: 1, maxAttempts: 3 }, svc), (e: Error) => !(e instanceof NonRetryableError))
    assert.equal((await getReportExport(db, workspaceId, row.id))!.status, 'requested')
    const ctx = makeContext(db, svc, { attempt: 3, maxAttempts: 3 })
    await assert.rejects(generateExport({ workspaceId, exportId: row.id }, ctx), NonRetryableError)
    const failed = (await getReportExport(db, workspaceId, row.id))!
    assert.equal(failed.status, 'failed')
    assert.equal(failed.errorCode, 'storage_write_failed')
    assert.ok(ctx.lines.some((l) => l.includes('storage_write_failed') && l.includes('StorageError code=io_error')), 'the cause is logged')
    assert.equal((await storage.list()).length, 0)
    const audit = await h.owner.query(`select action from audit_logs where target_id = $1 order by occurred_at`, [row.id])
    assert.deepEqual(audit.rows.map((r) => r.action), ['report_export.requested', 'report_export.failed'])
  })

  test('failure: storage not configured, report refusal and too large each give their fixed code', async () => {
    await fixture()
    const none = await request('csv')
    await assert.rejects(generate(none.id, { attempt: 2, maxAttempts: 2 }, services({ storage: null })), NonRetryableError)
    assert.equal((await getReportExport(db, workspaceId, none.id))!.errorCode, 'storage_not_configured')

    // A report that was valid when requested and is refused when it runs (the stored scope is corrupted behind the API).
    const refused = await request('csv')
    await h.owner.query(`update report_exports set scope = jsonb_set(scope, '{timezone}', '"Mars/Base"') where id = $1`, [refused.id])
    const ctx = makeContext(db, services(), { attempt: 1, maxAttempts: 4 })
    await assert.rejects(generateExport({ workspaceId, exportId: refused.id }, ctx), NonRetryableError) // not retried: attempt 1 of 4 is already final
    assert.equal((await getReportExport(db, workspaceId, refused.id))!.errorCode, 'report_refused')

    const big = await request('csv')
    const huge: Storage = wrapStorage({ put: async () => { throw new StorageError('too_large') } })
    await assert.rejects(generate(big.id, { attempt: 1, maxAttempts: 4 }, services({ storage: huge })), NonRetryableError)
    assert.equal((await getReportExport(db, workspaceId, big.id))!.errorCode, 'too_large')
    assert.deepEqual(classifyExportFailure(new Error('x')), { code: 'generation_failed', retryable: true })
    assert.ok(EXPORT_MAX_BYTES > 1_000_000)
  })

  test('a missing export row is not retried; a foreign workspace id finds nothing', async () => {
    await assert.rejects(generateExport({ workspaceId, exportId: randomUUID() }, makeContext(db, services())), NonRetryableError)
    await fixture()
    const row = await request('csv')
    assert.equal(await getReportExport(db, randomUUID(), row.id), null)
    assert.deepEqual(await claimReportExport(db, randomUUID(), row.id), { kind: 'missing' })
  })

  test('sweep: deletes the file of an expired export and marks the row expired; a file that cannot be deleted fails the run and keeps the row ready', async () => {
    await fixture()
    const a = await request('csv')
    const b = await request('csv')
    await generate(a.id)
    await generate(b.id)
    await h.owner.query(`update report_exports set expires_at = now() - interval '1 minute' where id in ($1, $2)`, [a.id, b.id])
    const failingDelete: Storage = wrapStorage({ delete: async (key: string) => { if (key.includes(b.id)) throw new StorageError('io_error'); return storage.delete(key) } })
    const ctx = makeContext(db, services({ storage: failingDelete }))
    await assert.rejects(reportsSweepExports({}, ctx), /could not be removed/)
    assert.equal((await getReportExport(db, workspaceId, a.id))!.status, 'expired')
    assert.equal(await storage.exists(`exports/${workspaceId}/${a.id}.csv`), false)
    assert.equal((await getReportExport(db, workspaceId, b.id))!.status, 'ready')
    assert.ok(ctx.lines.some((l) => l.includes('StorageError code=io_error')))
    await reportsSweepExports({}, makeContext(db, services()))
    assert.equal((await getReportExport(db, workspaceId, b.id))!.status, 'expired')
    const next = await h.owner.query(`select count(*)::int as n from job_records where job_type = 'reports.sweep_exports'`)
    assert.ok(next.rows[0].n >= 1, 'the chain reschedules itself')
  })

  test('renderers are deterministic for one document', async () => {
    await fixture()
    const run = await runReport(db, workspaceId, MAY)
    const doc = buildExportDocument({ exportId: randomUUID(), format: 'csv', generatedAt: '2026-06-01T00:00:00.000Z', workspaceName: 'W', run, metricIds: ['sales.revenue'] })
    assert.deepEqual(renderCsv(doc), renderCsv(doc))
    assert.deepEqual(renderXlsx(doc, '2026-06-01T00:00:00.000Z'), renderXlsx(doc, '2026-06-01T00:00:00.000Z'))
    assert.deepEqual(renderPdf(doc, '2026-06-01T00:00:00.000Z'), renderPdf(doc, '2026-06-01T00:00:00.000Z'))
  })
})
