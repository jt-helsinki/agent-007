// Report exports, web layer (task RPT03) on real PostgreSQL and a real temp directory: request (validated, queued, audited), list and get, the
// authenticated download (headers, hash check), and every denial: foreign workspace, not ready, failed, expired, missing file.
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { claimReportExport, getDb, markReportExportFailed, markReportExportReady } from '@marketplace/db'
import { exportKey, FilesystemStorage, type Storage } from '@marketplace/storage'
import type { Ctx } from '../src/server/products.core'
import { getReportExportCore, listReportExportsCore, requestReportExportCore, serveExportCore } from '../src/server/report-export.core'
import { getReportExportInput, requestReportExportInput } from '../src/server/report-export-schemas'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
const root = mkdtempSync(join(tmpdir(), 'mm-exports-'))
let storage: Storage
let ctx: Ctx
let n = 0
const MAY = { from: '2026-05-01', to: '2026-05-31' }

beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
  storage = new FilesystemStorage(join(root, `run-${++n}`))
})
afterAll(async () => {
  await restoreSingleWorkspace()
  rmSync(root, { recursive: true, force: true })
})

const request = (over: Record<string, unknown> = {}) => requestReportExportCore(db, ctx, requestReportExportInput.parse({ format: 'csv', scope: MAY, ...over }))
async function readyExport(body = 'a,b\r\n1,2\r\n', format: 'csv' | 'xlsx' | 'pdf' = 'csv') {
  const dto = await request({ format })
  await claimReportExport(db, ctx.workspace.id, dto.id)
  const key = exportKey({ workspaceId: ctx.workspace.id, exportId: dto.id, ext: format })
  const bytes = Buffer.from(body)
  const put = await storage.put(key, bytes, { maxBytes: 1000 })
  await markReportExportReady(db, { workspaceId: ctx.workspace.id, id: dto.id, storageKey: key, bytes: put.bytes, sha256: put.sha256, rowCount: 1, asOf: new Date().toISOString() })
  return { id: dto.id, key, bytes }
}
const read = async (r: Awaited<ReturnType<typeof serveExportCore>>) => {
  if (r.status !== 200) throw new Error('not 200')
  const chunks: Buffer[] = []
  for await (const c of r.stream) chunks.push(c as Buffer)
  return Buffer.concat(chunks)
}

describe('input schemas', () => {
  it('refuses unknown keys, a workspace id, bad format, bad dates and an unknown metric', () => {
    for (const bad of [{ workspaceId: randomUUID() }, { format: 'docx' }, { scope: { from: '1 May', to: '2026-05-31' } }, { scope: { ...MAY, extra: 1 } }, { metricIds: ['nope'] }, { scope: { ...MAY, accountIds: ['x'] } }, { scope: { ...MAY, currency: 'eur' } }]) {
      expect(requestReportExportInput.safeParse({ format: 'csv', scope: MAY, ...bad }).success, JSON.stringify(bad)).toBe(false)
    }
    expect(getReportExportInput.safeParse({ id: 'nope' }).success).toBe(false)
  })
})

describe('request, list, get', () => {
  it('queues a requested export with a job and an audit event, without a download URL', async () => {
    const dto = await request({ metricIds: ['sales.revenue'] })
    expect(dto).toMatchObject({ status: 'requested', format: 'csv', metricIds: ['sales.revenue'], downloadUrl: null, fileName: null, errorCode: null })
    expect(dto.scope.timezone).toBe('Europe/Helsinki')
    expect(JSON.stringify(dto)).not.toMatch(/storage|sha256|exports\//)
    expect((await db.execute(sql`select job_type from job_records`)).rows).toEqual([{ job_type: 'reports.generate_export' }])
    expect((await db.execute(sql`select action from audit_logs where target_type = 'report_export'`)).rows).toEqual([{ action: 'report_export.requested' }])
    expect((await listReportExportsCore(db, ctx, {})).exports.map((e) => e.id)).toEqual([dto.id])
    expect((await getReportExportCore(db, ctx, { id: dto.id })).id).toBe(dto.id)
  })

  it('a scope that fails the report rules is a 422 with its code and writes nothing', async () => {
    await expect(request({ scope: { from: '2026-06-01', to: '2026-05-01' } })).rejects.toMatchObject({ message: 'range_reversed', status: 422 })
    await expect(request({ scope: { ...MAY, timezone: 'Mars/Base' } })).rejects.toMatchObject({ message: 'invalid_timezone', status: 422 })
    expect((await db.execute(sql`select count(*)::int as n from report_exports`)).rows[0]).toEqual({ n: 0 })
  })

  it('too many open exports is a 409', async () => {
    for (let i = 0; i < 5; i++) await request()
    await expect(request()).rejects.toMatchObject({ message: 'too_many_open', status: 409 })
  })

  it('a failed export shows its fixed code and message; an unknown or foreign id is not_found', async () => {
    const dto = await request()
    await markReportExportFailed(db, ctx.workspace.id, dto.id, 'too_large')
    expect(await getReportExportCore(db, ctx, { id: dto.id })).toMatchObject({ status: 'failed', errorCode: 'too_large', errorMessage: expect.stringContaining('larger') })
    await expect(getReportExportCore(db, ctx, { id: randomUUID() })).rejects.toMatchObject({ message: 'not_found', status: 404 })
    const other = { ...ctx, workspace: await secondWorkspace() }
    await expect(getReportExportCore(db, other, { id: dto.id })).rejects.toMatchObject({ message: 'not_found', status: 404 })
    expect((await listReportExportsCore(db, other, {})).exports).toEqual([])
  })
})

describe('download (the only way a file leaves the server)', () => {
  it('streams the stored bytes as a private attachment with safe headers and a name built from the scope', async () => {
    const { id, bytes } = await readyExport()
    const r = await serveExportCore({ db, storage }, ctx, id)
    expect(r.status).toBe(200)
    if (r.status !== 200) return
    expect(r.headers).toMatchObject({
      'Content-Type': 'text/csv; charset=utf-8', 'Content-Length': String(bytes.length), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment; filename="report-2026-05-01-to-2026-05-31.csv"',
    })
    expect(JSON.stringify(r.headers)).not.toContain(id)
    expect(await read(r)).toEqual(bytes)
    expect((await getReportExportCore(db, ctx, { id })).downloadUrl).toBe(`/api/exports/${id}`)
  })

  it('unknown, malformed and FOREIGN ids are 404', async () => {
    const { id } = await readyExport()
    expect(await serveExportCore({ db, storage }, ctx, randomUUID())).toEqual({ status: 404, code: 'not_found' })
    expect(await serveExportCore({ db, storage }, ctx, '../../etc/passwd')).toEqual({ status: 404, code: 'not_found' })
    const other = { ...ctx, workspace: await secondWorkspace() }
    expect(await serveExportCore({ db, storage }, other, id)).toEqual({ status: 404, code: 'not_found' })
  })

  it('not ready is 409, failed is 409, expired is 410 (by status and by time, before any sweep)', async () => {
    const pending = await request()
    expect(await serveExportCore({ db, storage }, ctx, pending.id)).toEqual({ status: 409, code: 'not_ready' })
    const failed = await request()
    await markReportExportFailed(db, ctx.workspace.id, failed.id, 'generation_failed')
    expect(await serveExportCore({ db, storage }, ctx, failed.id)).toEqual({ status: 409, code: 'failed' })

    const { id } = await readyExport()
    expect((await serveExportCore({ db, storage }, ctx, id, new Date(Date.now() + 8 * 86_400_000))).status).toBe(410)
    await db.execute(sql`update report_exports set expires_at = now() - interval '1 second' where id = ${id}`)
    expect(await serveExportCore({ db, storage }, ctx, id)).toEqual({ status: 410, code: 'expired' })
    expect((await getReportExportCore(db, ctx, { id })).status).toBe('expired')
    expect((await getReportExportCore(db, ctx, { id })).downloadUrl).toBeNull()
    await db.execute(sql`update report_exports set status = 'expired', storage_key = null where id = ${id}`)
    expect(await serveExportCore({ db, storage }, ctx, id)).toEqual({ status: 410, code: 'expired' })
  })

  it('a missing or altered file is an error (thrown, not a quiet 404)', async () => {
    const a = await readyExport()
    unlinkSync(join(root, `run-${n}`, a.key))
    await expect(serveExportCore({ db, storage }, ctx, a.id)).rejects.toMatchObject({ code: 'not_found' })
    const b = await readyExport('good')
    await db.execute(sql`update report_exports set sha256 = ${createHash('sha256').update('other').digest('hex')} where id = ${b.id}`)
    await expect(serveExportCore({ db, storage }, ctx, b.id)).rejects.toMatchObject({ code: 'checksum_mismatch' })
  })
})
