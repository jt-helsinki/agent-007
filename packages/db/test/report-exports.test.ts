// Report exports repository (task RPT03) on real PostgreSQL: the request is ONE transaction (row + job + audit), every transition is conditional and
// audited, the CHECK constraints refuse impossible rows, expiry and stuck handling, workspace isolation.
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { EXPORT_MAX_OPEN } from '@marketplace/domain'
import {
  claimReportExport, createReportExport, failStuckReportExports, getReportExport, knownExportKeys, knownImageKeys, listExpiredExports, listReportExports, markReportExportExpired, markReportExportFailed,
  markReportExportReady, readRetentionDays, releaseReportExport, ReportExportError,
} from '../src/index.ts'
import { auditLogs, jobRecords, reportExports, settings, workspaces } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { expectDbError, newUser, newWorkspace, openDb, PG, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb(undefined, 10)
let ws: Awaited<ReturnType<typeof newWorkspace>>
let userId: string
const MAY = { from: '2026-05-01', to: '2026-05-31' }
const SHA = 'a'.repeat(64)

beforeAll(async () => { await restoreSingleWorkspace(pool) })
afterAll(async () => {
  await truncateAllPublicTables(pool)
  await restoreSingleWorkspace(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  await restoreSingleWorkspace(pool)
  ws = await newWorkspace(db)
  userId = (await newUser(db)).id
})

const create = (over: Partial<Parameters<typeof createReportExport>[1]> = {}) => createReportExport(db, { workspaceId: ws.id, actorUserId: userId, format: 'csv', scope: MAY, ...over })
const audits = async () => (await db.select().from(auditLogs).where(eq(auditLogs.workspaceId, ws.id))).filter((a) => a.targetType === 'report_export').map((a) => a.action)
const generating = async () => {
  const row = await create()
  const claim = await claimReportExport(db, ws.id, row.id)
  expect(claim.kind).toBe('claimed')
  return row
}
const ready = async (id: string, key = `exports/${ws.id}/${id}.csv`) => markReportExportReady(db, { workspaceId: ws.id, id, storageKey: key, bytes: 10, sha256: SHA, rowCount: 3, asOf: '2026-06-01T00:00:00.000Z' })

describe('createReportExport', () => {
  it('stores the RESOLVED scope, all metrics in catalogue order, the retention, the job and one audit event in one transaction', async () => {
    const row = await create({ metricIds: ['listings.coverage', 'sales.revenue', 'sales.revenue'] })
    expect(row).toMatchObject({ status: 'requested', format: 'csv', metricIds: ['sales.revenue', 'listings.coverage'], retentionDays: 7, errorCode: null, storageKey: null, version: 1 })
    expect(row.scope).toMatchObject({ from: '2026-05-01', to: '2026-05-31', timezone: 'Europe/Helsinki', dateBasis: 'ordered', groupBy: 'none' })
    const jobs = await pool.query(`select job_type, queue_name, entity_type, entity_id, status from job_records where workspace_id = $1`, [ws.id])
    expect(jobs.rows).toEqual([{ job_type: 'reports.generate_export', queue_name: 'reports:export', entity_type: 'report_export', entity_id: row.id, status: 'queued' }])
    const queued = await pool.query(`select count(*)::int as n from graphile_worker._private_jobs`)
    expect(queued.rows[0].n).toBe(1)
    expect(await audits()).toEqual(['report_export.requested'])
  })

  it('uses the workspace time zone and the retention setting', async () => {
    await db.update(workspaces).set({ timezone: 'America/New_York' }).where(eq(workspaces.id, ws.id))
    await db.insert(settings).values({ workspaceId: ws.id, key: 'reports.exports', value: { retentionDays: 30 } })
    const row = await create({ metricIds: [] })
    expect(row.scope.timezone).toBe('America/New_York')
    expect(row.retentionDays).toBe(30)
    expect(row.metricIds).toHaveLength(8)
    expect(await readRetentionDays(db, ws.id)).toBe(30)
  })

  it.each([
    [{ from: '2026-5-1', to: '2026-05-31' }, 'invalid_date'],
    [{ from: '2026-06-01', to: '2026-05-01' }, 'range_reversed'],
    [{ ...MAY, timezone: 'Mars/Base' }, 'invalid_timezone'],
    [{ ...MAY, currency: 'eur' }, 'invalid_currency'],
    [{ ...MAY, groupBy: 'week' }, 'invalid_group'],
  ])('refuses scope %j with %s and writes nothing (no row, no job, no audit)', async (scope, code) => {
    await expect(create({ scope })).rejects.toMatchObject({ name: 'ReportExportError', code })
    expect(await db.select().from(reportExports)).toHaveLength(0)
    expect(await db.select().from(jobRecords)).toHaveLength(0)
    expect(await audits()).toEqual([])
  })

  it('refuses an unknown metric id and an unknown workspace', async () => {
    await expect(create({ metricIds: ['nope'] })).rejects.toMatchObject({ code: 'invalid_metrics' })
    await expect(create({ workspaceId: '00000000-0000-4000-8000-000000000000' })).rejects.toBeInstanceOf(ReportExportError)
  })

  it('limits the exports in flight', async () => {
    for (let i = 0; i < EXPORT_MAX_OPEN; i++) await create()
    await expect(create()).rejects.toMatchObject({ code: 'too_many_open' })
    expect(await db.select().from(reportExports)).toHaveLength(EXPORT_MAX_OPEN)
  })

  it('is scoped by workspace on every read', async () => {
    const row = await create()
    const other = await newWorkspace(db).catch(() => null) // the single-workspace index may refuse a second one: then use a made-up id
    const foreign = other?.id ?? '00000000-0000-4000-8000-000000000000'
    expect(await getReportExport(db, foreign, row.id)).toBeNull()
    expect(await listReportExports(db, foreign)).toEqual([])
    expect(await claimReportExport(db, foreign, row.id)).toEqual({ kind: 'missing' })
  })
})

describe('state machine', () => {
  it('claim, then ready sets the expiry from the retention and audits', async () => {
    const row = await generating()
    const r = await ready(row.id)
    expect(r).toMatchObject({ status: 'ready', bytes: 10, sha256: SHA, rowCount: 3, errorCode: null })
    expect(r!.expiresAt!.getTime() - r!.readyAt!.getTime()).toBe(7 * 86_400_000)
    expect(r!.asOf!.toISOString()).toBe('2026-06-01T00:00:00.000Z')
    expect(await audits()).toEqual(['report_export.requested', 'report_export.ready'])
    expect(await knownExportKeys(db)).toEqual(new Set([`exports/${ws.id}/${row.id}.csv`]))
    expect((await knownImageKeys(db)).has(`exports/${ws.id}/${row.id}.csv`)).toBe(true)
  })

  it('a redelivered claim of a finished export is `done` and changes nothing', async () => {
    const row = await generating()
    await ready(row.id)
    expect(await claimReportExport(db, ws.id, row.id)).toEqual({ kind: 'done', status: 'ready' })
    expect(await ready(row.id)).toBeNull() // not generating any more: a second ready write is refused
    expect((await getReportExport(db, ws.id, row.id))!.version).toBe(3)
  })

  it('a claim after a crash (still generating) is allowed again; release returns to requested', async () => {
    const row = await generating()
    expect((await claimReportExport(db, ws.id, row.id)).kind).toBe('claimed')
    expect(await releaseReportExport(db, ws.id, row.id)).toBe(true)
    expect((await getReportExport(db, ws.id, row.id))!.status).toBe('requested')
    expect(await releaseReportExport(db, ws.id, row.id)).toBe(false)
  })

  it('failed carries ONE fixed code, clears the key and audits; a second failure or a late ready is a no-op', async () => {
    const row = await generating()
    expect(await markReportExportFailed(db, ws.id, row.id, 'storage_write_failed')).toBe(true)
    expect(await markReportExportFailed(db, ws.id, row.id, 'generation_failed')).toBe(false)
    expect(await ready(row.id)).toBeNull()
    expect(await getReportExport(db, ws.id, row.id)).toMatchObject({ status: 'failed', errorCode: 'storage_write_failed', storageKey: null })
    expect(await audits()).toEqual(['report_export.requested', 'report_export.failed'])
  })

  it('expiry: only a ready export past its expiry is listed and expired; the key is cleared and the event audited', async () => {
    const a = await generating()
    await ready(a.id)
    expect(await listExpiredExports(db)).toEqual([])
    expect(await markReportExportExpired(db, ws.id, a.id)).toBe(false) // not past expiry yet
    await pool.query(`update report_exports set expires_at = now() - interval '1 minute' where id = $1`, [a.id])
    expect(await listExpiredExports(db)).toEqual([{ id: a.id, workspaceId: ws.id, storageKey: `exports/${ws.id}/${a.id}.csv` }])
    expect(await markReportExportExpired(db, ws.id, a.id)).toBe(true)
    expect(await markReportExportExpired(db, ws.id, a.id)).toBe(false)
    expect(await getReportExport(db, ws.id, a.id)).toMatchObject({ status: 'expired', storageKey: null })
    expect(await listExpiredExports(db)).toEqual([])
    expect(await audits()).toContain('report_export.expired')
  })

  it('stuck open exports become failed timed_out; recent ones are left alone', async () => {
    const old = await create()
    const fresh = await create()
    await pool.query('alter table report_exports disable trigger report_exports_set_updated_at') // the trigger would reset updated_at
    await pool.query(`update report_exports set updated_at = now() - interval '3 hours' where id = $1`, [old.id])
    await pool.query('alter table report_exports enable trigger report_exports_set_updated_at')
    expect(await failStuckReportExports(db, 2 * 60 * 60 * 1000)).toBe(1)
    expect(await getReportExport(db, ws.id, old.id)).toMatchObject({ status: 'failed', errorCode: 'timed_out' })
    expect((await getReportExport(db, ws.id, fresh.id))!.status).toBe('requested')
  })
})

describe('constraints (the database refuses impossible rows)', () => {
  const insert = (over: Record<string, unknown>) => db.insert(reportExports).values({ workspaceId: ws.id, requestedByUserId: userId, format: 'csv', scope: {}, metricIds: [], retentionDays: 7, ...over } as never)
  it('refuses an unknown format, status, error code and out-of-range retention', async () => {
    await expectDbError(insert({ format: 'docx' }), { code: PG.check, constraint: 'report_exports_format_valid' })
    await expectDbError(insert({ status: 'done' }), { code: PG.check, constraint: 'report_exports_status_valid' })
    await expectDbError(insert({ status: 'failed', errorCode: 'because' }), { code: PG.check, constraint: 'report_exports_error_code_valid' })
    await expectDbError(insert({ retentionDays: 0 }), { code: PG.check, constraint: 'report_exports_retention_valid' })
  })
  it('scope must be an object, metric ids an array, bytes not negative', async () => {
    await expectDbError(insert({ scope: [] }), { code: PG.check, constraint: 'report_exports_scope_is_object' })
    await expectDbError(insert({ metricIds: {} }), { code: PG.check, constraint: 'report_exports_metric_ids_is_array' })
    await expectDbError(insert({ bytes: -1 }), { code: PG.check, constraint: 'report_exports_bytes_nonnegative' })
  })
  it('an error code exists exactly when the status is failed', async () => {
    await expectDbError(insert({ status: 'failed' }), { code: PG.check, constraint: 'report_exports_error_iff_failed' })
    await expectDbError(insert({ errorCode: 'timed_out' }), { code: PG.check, constraint: 'report_exports_error_iff_failed' })
  })
  it('ready needs a file, a size, a 64 hex hash and an expiry; a file is only allowed when ready or expired', async () => {
    await expectDbError(insert({ status: 'ready' }), { code: PG.check, constraint: 'report_exports_ready_has_file' })
    await expectDbError(insert({ storageKey: 'exports/x/y.csv' }), { code: PG.check, constraint: 'report_exports_file_only_when_ready' })
  })
})
