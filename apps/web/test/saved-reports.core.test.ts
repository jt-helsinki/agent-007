// Saved and scheduled reports, web layer (task RPT04) on real PostgreSQL: input schemas, create/list/update/delete/run/history through the cores, the fixed refusal codes with
// their HTTP status, version conflicts, workspace isolation, and that a DTO never carries a path, a key or an error text.
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { beforeEach, afterAll, describe, expect, it } from 'vitest'
import { claimReportExport, getDb, markReportExportFailed, runDueSavedReport } from '@marketplace/db'
import type { Ctx } from '../src/server/products.core'
import {
  createSavedReportCore, deleteSavedReportCore, listSavedReportRunsCore, listSavedReportsCore, runSavedReportCore, SAVED_REPORT_ERROR_STATUS, updateSavedReportCore,
} from '../src/server/saved-reports.core'
import { createSavedReportInput, listSavedReportRunsInput, savedReportIdInput, updateSavedReportInput } from '../src/server/saved-report-schemas'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
const FIXED = { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' }

beforeEach(async () => { await resetAll(); ctx = await seedOwner() })
afterAll(async () => { await restoreSingleWorkspace() })

let n = 0
const create = (over: Record<string, unknown> = {}) => createSavedReportCore(db, ctx, createSavedReportInput.parse({ name: `Report ${++n}`, scope: { period: FIXED }, ...over }))
const update = (over: Record<string, unknown>) => updateSavedReportCore(db, ctx, updateSavedReportInput.parse(over))

describe('input schemas', () => {
  it('refuse unknown keys, a workspace id, bad shapes and unknown enums', () => {
    const ok = { name: 'x', scope: { period: FIXED } }
    expect(createSavedReportInput.safeParse(ok).success).toBe(true)
    for (const bad of [
      { workspaceId: randomUUID() }, { name: '' }, { name: 'x'.repeat(201) }, { format: 'docx' }, { metricIds: ['nope'] }, { scope: { period: { kind: 'fixed', from: '1 May', to: '2026-05-31' } } },
      { scope: { period: { kind: 'relative', preset: 'last1000' } } }, { scope: { period: FIXED, extra: 1 } }, { scope: {} }, { scope: { period: FIXED, accountIds: ['x'] } }, { scope: { period: FIXED, currency: 'eur' } },
      { schedule: { cadence: 'hourly', time: '08:30' } }, { schedule: { cadence: 'daily' } }, { schedule: { cadence: 'weekly', time: '08:30', weekday: 9 } }, { schedule: { cadence: 'daily', time: '08:30', extra: 1 } }, { enabled: 'yes' },
    ]) expect(createSavedReportInput.safeParse({ ...ok, ...bad }).success, JSON.stringify(bad)).toBe(false)
    expect(updateSavedReportInput.safeParse({ id: randomUUID(), version: 0 }).success).toBe(false)
    expect(updateSavedReportInput.safeParse({ id: randomUUID(), version: 1, schedule: null }).success).toBe(true)
    expect(savedReportIdInput.safeParse({ id: 'nope' }).success).toBe(false)
    expect(listSavedReportRunsInput.safeParse({ id: randomUUID(), limit: 51 }).success).toBe(false)
  })
})

describe('create and list', () => {
  it('saves with a schedule and lists it with its state, resolved period and limits', async () => {
    const dto = await create({ name: 'Weekly', scope: { period: { kind: 'relative', preset: 'last7' } }, schedule: { cadence: 'weekly', time: '08:30', weekday: 1 } })
    expect(dto).toMatchObject({ name: 'Weekly', readable: true, scheduleStatus: 'on', scheduleText: 'Every Monday at 08:30 (Europe/Helsinki)', version: 1, format: 'xlsx', problem: null, lastRun: null, disabledReason: null })
    expect(dto.period).toEqual({ kind: 'relative', preset: 'last7' })
    expect(dto.resolved).toMatchObject({ timezone: 'Europe/Helsinki' })
    expect(dto.nextRunAt).toMatch(/Z$/)
    const list = await listSavedReportsCore(db, ctx)
    expect(list.reports.map((r) => r.id)).toEqual([dto.id])
    expect(list.limits).toEqual({ maxReports: 50, maxSchedules: 10, schedulesOn: 1 })
    expect(JSON.stringify(list)).not.toMatch(/storage|sha256|exports\//)
  })

  it('refusals are PublicErrors with the fixed code and the right status', async () => {
    await create({ name: 'Taken' })
    const cases: [Record<string, unknown>, string, number][] = [
      [{ name: 'taken' }, 'name_taken', 409],
      [{ name: '   ' }, 'invalid_name', 422],
      [{ scope: { period: { kind: 'fixed', from: '2026-06-01', to: '2026-05-01' } } }, 'range_reversed', 422],
      [{ scope: { period: FIXED, timezone: 'Mars/Base' } }, 'invalid_timezone', 422],
      [{ scope: { period: FIXED, accountIds: [randomUUID()] } }, 'account_missing', 422],
      [{ schedule: { cadence: 'daily', time: '99:99' } }, 'invalid_time', 422],
      [{ schedule: { cadence: 'weekly', time: '08:30' } }, 'invalid_weekday', 422],
      [{ enabled: true }, 'schedule_required', 422],
    ]
    for (const [over, code, status] of cases) await expect(create(over), code).rejects.toMatchObject({ name: 'PublicError', message: code, status })
    expect(Object.values(SAVED_REPORT_ERROR_STATUS).every((s) => s === 404 || s === 409 || s === 422)).toBe(true)
  })

  it('shows a schedule the scheduler switched off with its reason, and a scope that cannot be read', async () => {
    const dto = await create({ schedule: { cadence: 'daily', time: '08:30' } })
    await db.execute(sql`update saved_reports set scope = jsonb_set(scope, '{period}', '{"kind":"fixed","from":"2026-05-31","to":"2026-05-01"}') where id = ${dto.id}::uuid`)
    await db.execute(sql`update saved_reports set next_run_at = now() - interval '1 minute' where id = ${dto.id}::uuid`)
    expect(await runDueSavedReport(db, dto.id, new Date())).toEqual({ kind: 'disabled', code: 'range_reversed' })
    const [shown] = (await listSavedReportsCore(db, ctx)).reports
    expect(shown).toMatchObject({ scheduleStatus: 'disabled', disabledReason: 'range_reversed', disabledMessage: expect.stringContaining('start date'), problem: 'range_reversed', resolved: null, nextRunAt: null })
    expect(shown!.lastRun).toMatchObject({ outcome: 'refused', errorCode: 'range_reversed', export: null, trigger: 'schedule' })
    await db.execute(sql`update saved_reports set scope = '{}'::jsonb where id = ${dto.id}::uuid`)
    const [broken] = (await listSavedReportsCore(db, ctx)).reports
    expect(broken).toMatchObject({ readable: false, period: null, scope: null, problem: 'scope_unreadable', problemMessage: expect.stringContaining('could not be read') })
  })
})

describe('update', () => {
  it('edits with the version, then a stale edit returns the latest row as a conflict (nothing written)', async () => {
    const dto = await create({ name: 'Before' })
    const first = await update({ id: dto.id, version: 1, name: 'After', schedule: { cadence: 'daily', time: '07:00' } })
    expect(first).toMatchObject({ ok: true, report: { name: 'After', version: 2, scheduleStatus: 'on' } })
    const stale = await update({ id: dto.id, version: 1, name: 'Lost' })
    expect(stale).toMatchObject({ ok: false, code: 'version_conflict', latest: { name: 'After', version: 2 } })
    expect((await listSavedReportsCore(db, ctx)).reports[0]!.name).toBe('After')
  })

  it('refusals: unknown or foreign id is 404, a taken name 409, a broken schedule on a switched-off report 422', async () => {
    const a = await create({ name: 'A' })
    await create({ name: 'B' })
    await expect(update({ id: randomUUID(), version: 1, name: 'X' })).rejects.toMatchObject({ message: 'not_found', status: 404 })
    await expect(update({ id: a.id, version: 1, name: 'b' })).rejects.toMatchObject({ message: 'name_taken', status: 409 })
    await expect(update({ id: a.id, version: 1, enabled: true })).rejects.toMatchObject({ message: 'schedule_required', status: 422 })
    const other = { ...ctx, workspace: await secondWorkspace() }
    await expect(updateSavedReportCore(db, other, updateSavedReportInput.parse({ id: a.id, version: 1, name: 'Z' }))).rejects.toMatchObject({ message: 'not_found', status: 404 })
  })
})

describe('run now and history', () => {
  it('queues an export and shows the run, then the failed export with its fixed code in the history', async () => {
    const dto = await create({ format: 'csv', scope: { period: { kind: 'relative', preset: 'lastMonth' } } })
    const run = await runSavedReportCore(db, ctx, { id: dto.id })
    expect(run).toMatchObject({ trigger: 'manual', outcome: 'queued', scheduledFor: null, errorCode: null, export: { status: 'requested', format: 'csv', downloadUrl: null } })
    expect((await db.execute(sql`select job_type from job_records`)).rows).toEqual([{ job_type: 'reports.generate_export' }])
    await claimReportExport(db, ctx.workspace.id, run.export!.id)
    await markReportExportFailed(db, ctx.workspace.id, run.export!.id, 'storage_write_failed')
    const { runs } = await listSavedReportRunsCore(db, ctx, { id: dto.id })
    expect(runs).toHaveLength(1)
    expect(runs[0]!.export).toMatchObject({ status: 'failed', errorCode: 'storage_write_failed', errorMessage: expect.stringContaining('could not be written') })
    expect((await listSavedReportsCore(db, ctx)).reports[0]!.lastRun!.export!.status).toBe('failed')
  })

  it('refuses a run for an unreadable scope (422) and too many open exports (409); history of an unknown or foreign report is 404', async () => {
    const dto = await create()
    await db.execute(sql`update saved_reports set scope = '{}'::jsonb where id = ${dto.id}::uuid`)
    await expect(runSavedReportCore(db, ctx, { id: dto.id })).rejects.toMatchObject({ message: 'scope_unreadable', status: 422 })
    const ok = await create()
    for (let i = 0; i < 5; i++) await runSavedReportCore(db, ctx, { id: ok.id })
    await expect(runSavedReportCore(db, ctx, { id: ok.id })).rejects.toMatchObject({ message: 'too_many_open', status: 409 })
    await expect(runSavedReportCore(db, ctx, { id: randomUUID() })).rejects.toMatchObject({ message: 'not_found', status: 404 })
    await expect(listSavedReportRunsCore(db, ctx, { id: randomUUID() })).rejects.toMatchObject({ message: 'not_found', status: 404 })
    const other = { ...ctx, workspace: await secondWorkspace() }
    await expect(listSavedReportRunsCore(db, other, { id: ok.id })).rejects.toMatchObject({ message: 'not_found', status: 404 })
    await expect(runSavedReportCore(db, other, { id: ok.id })).rejects.toMatchObject({ message: 'not_found', status: 404 })
  })
})

describe('delete', () => {
  it('deletes, then the id is 404 for everyone; a foreign workspace cannot delete it', async () => {
    const dto = await create()
    const other = { ...ctx, workspace: await secondWorkspace() }
    await expect(deleteSavedReportCore(db, other, { id: dto.id })).rejects.toMatchObject({ message: 'not_found', status: 404 })
    expect(await deleteSavedReportCore(db, ctx, { id: dto.id })).toEqual({ deleted: true })
    await expect(deleteSavedReportCore(db, ctx, { id: dto.id })).rejects.toMatchObject({ message: 'not_found', status: 404 })
    expect((await listSavedReportsCore(db, ctx)).reports).toEqual([])
  })
})
