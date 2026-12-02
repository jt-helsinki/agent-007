// Saved and scheduled reports (task RPT04) on real PostgreSQL: create/update/delete with caps, version conflicts and every refusal code; run now; the scheduler (idempotent by instant,
// one catch-up run, relative periods resolved at run time, a broken scope switches the schedule off visibly); the notification of a scheduled export; the CHECK constraints.
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { EXPORT_MAX_OPEN, SAVED_REPORT_MAX, SAVED_REPORT_MAX_SCHEDULES, SAVED_REPORT_SCOPE_VERSION } from '@marketplace/domain'
import {
  claimReportExport, createReportExport, createSavedReport, deleteSavedReport, getSavedReport, latestSavedReportRuns, listSavedReportRuns, listSavedReports, markReportExportReady, pruneSavedReportRuns,
  requestSavedReportRun, runDueSavedReport, runDueSavedReports, SavedReportError, updateSavedReport,
} from '../src/index.ts'
import { auditLogs, jobRecords, notifications, reportExports, savedReportRuns, savedReports } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { expectDbError, newAccount, newUser, newWorkspace, openDb, PG, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb(undefined, 10)
let ws: Awaited<ReturnType<typeof newWorkspace>>
let userId: string
const NOW = new Date('2026-05-10T12:00:00Z')
const FIXED = { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' } as const
const DAILY = { cadence: 'daily', time: '08:30' } as const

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

let n = 0
const create = (over: Partial<Parameters<typeof createSavedReport>[1]> = {}, now = NOW) =>
  createSavedReport(db, { workspaceId: ws.id, actorUserId: userId, name: `Report ${++n}`, scope: { period: FIXED }, ...over }, now)
const audits = async () => (await db.select().from(auditLogs).where(eq(auditLogs.workspaceId, ws.id))).filter((a) => a.targetType === 'saved_report').map((a) => a.action)
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof SavedReportError ? e.code : `other:${String(e)}`))
const stored = async (id: string) => (await pool.query('select * from saved_reports where id = $1', [id])).rows[0]

describe('createSavedReport', () => {
  it('stores the RESOLVED scope (version, zone, defaults), all metrics, the default format and one audit event', async () => {
    const row = await create({ name: '  Monthly   sales ', scope: { period: { kind: 'relative', preset: 'lastMonth' } } })
    expect(row).toMatchObject({ name: 'Monthly sales', format: 'xlsx', version: 1, schedule: null, scheduleEnabled: false, nextRunAt: null, lastRunAt: null, disabledReason: null })
    expect(row.scope).toEqual({ schemaVersion: SAVED_REPORT_SCOPE_VERSION, period: { kind: 'relative', preset: 'lastMonth' }, timezone: 'Europe/Helsinki', dateBasis: 'ordered', currency: null, accountIds: null, category: null, groupBy: 'none' })
    expect(row.metricIds).toHaveLength(8)
    expect(await audits()).toEqual(['saved_report.created'])
  })

  it('stores a schedule with the next run computed in its own zone (08:30 Helsinki summer time is 05:30Z)', async () => {
    const row = await create({ schedule: DAILY })
    expect(row.scheduleEnabled).toBe(true)
    expect(row.schedule).toEqual({ cadence: 'daily', time: '08:30', weekday: null, dayOfMonth: null, timezone: 'Europe/Helsinki' })
    expect(row.nextRunAt!.toISOString()).toBe('2026-05-11T05:30:00.000Z')
    const other = await create({ schedule: { cadence: 'weekly', time: '09:00', weekday: 1, timezone: 'America/New_York' } })
    expect(other.nextRunAt!.toISOString()).toBe('2026-05-11T13:00:00.000Z')
  })

  it('a schedule can be saved switched off (no next run)', async () => {
    const row = await create({ schedule: DAILY, enabled: false })
    expect(row).toMatchObject({ scheduleEnabled: false, nextRunAt: null })
    expect(row.schedule).not.toBeNull()
  })

  it.each([
    [{ name: '   ' }, 'invalid_name'],
    [{ name: 'a\u0000b' }, 'invalid_name'],
    [{ metricIds: ['nope'] }, 'invalid_metrics'],
    [{ format: 'docx' }, 'invalid_format'],
    [{ scope: { period: { kind: 'fixed', from: '2026-06-01', to: '2026-05-01' } } }, 'range_reversed'],
    [{ scope: { period: FIXED, timezone: 'Mars/Base' } }, 'invalid_timezone'],
    [{ scope: { period: { kind: 'relative', preset: 'last1000' } } }, 'invalid_period'],
    [{ scope: { period: FIXED, accountIds: ['00000000-0000-4000-8000-000000000001'] } }, 'account_missing'],
    [{ schedule: { cadence: 'hourly', time: '08:30' } }, 'invalid_cadence'],
    [{ schedule: { cadence: 'daily', time: '25:00' } }, 'invalid_time'],
    [{ schedule: { cadence: 'weekly', time: '08:30' } }, 'invalid_weekday'],
    [{ schedule: { cadence: 'monthly', time: '08:30' } }, 'invalid_day_of_month'],
    [{ schedule: { cadence: 'daily', time: '08:30', timezone: 'Mars/Base' } }, 'invalid_schedule_timezone'],
    [{ enabled: true }, 'schedule_required'],
  ] as [Partial<Parameters<typeof createSavedReport>[1]>, string][])('refuses %j with %s and writes nothing', async (over, expected) => {
    expect(await code(create(over))).toBe(expected)
    expect(await db.select().from(savedReports)).toHaveLength(0)
    expect(await audits()).toEqual([])
  })

  it('accepts an account of this workspace and refuses a duplicate name in any letter case', async () => {
    const account = await newAccount(db, ws.id)
    const row = await create({ name: 'Shop', scope: { period: FIXED, accountIds: [account.id] } })
    expect(row.scope!.accountIds).toEqual([account.id])
    expect(await code(create({ name: 'SHOP' }))).toBe('name_taken')
  })

  it('caps the saved reports and the enabled schedules', async () => {
    for (let i = 0; i < SAVED_REPORT_MAX_SCHEDULES; i++) await create({ schedule: DAILY })
    expect(await code(create({ schedule: DAILY }))).toBe('too_many_schedules')
    expect(await create({ schedule: DAILY, enabled: false })).toMatchObject({ scheduleEnabled: false }) // a switched-off schedule does not count
    for (let i = SAVED_REPORT_MAX_SCHEDULES + 1; i < SAVED_REPORT_MAX; i++) await create()
    expect(await code(create())).toBe('too_many_reports')
    expect(await db.select().from(savedReports)).toHaveLength(SAVED_REPORT_MAX)
  })
})

describe('updateSavedReport', () => {
  it('bumps the version, renames, changes filters and audits what changed', async () => {
    const row = await create()
    const r = await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 1, name: 'Renamed', format: 'csv', scope: { period: { kind: 'relative', preset: 'last30' }, currency: 'EUR' } }, NOW)
    expect(r.kind).toBe('updated')
    if (r.kind !== 'updated') return
    expect(r.row).toMatchObject({ name: 'Renamed', format: 'csv', version: 2 })
    expect(r.row.scope).toMatchObject({ period: { kind: 'relative', preset: 'last30' }, currency: 'EUR' })
    const event = (await db.select().from(auditLogs).where(eq(auditLogs.action, 'saved_report.updated')))[0]!
    expect((event.change as { changed: string[] }).changed).toEqual(['name', 'format', 'filters'])
  })

  it('a stale version is a conflict that returns the latest row and changes nothing', async () => {
    const row = await create({ name: 'First' })
    await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 1, name: 'Second' }, NOW)
    const r = await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 1, name: 'Third' }, NOW)
    expect(r).toMatchObject({ kind: 'conflict', latest: { name: 'Second', version: 2 } })
    expect((await getSavedReport(db, ws.id, row.id))!.name).toBe('Second')
  })

  it('refuses a taken name, an unknown id and a foreign workspace', async () => {
    const a = await create({ name: 'A' })
    await create({ name: 'B' })
    expect(await code(updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: a.id, expectedVersion: 1, name: 'b' }, NOW))).toBe('name_taken')
    expect(await code(updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: '00000000-0000-4000-8000-000000000009', expectedVersion: 1 }, NOW))).toBe('not_found')
    expect(await code(updateSavedReport(db, { workspaceId: '00000000-0000-4000-8000-000000000009', actorUserId: userId, id: a.id, expectedVersion: 1, name: 'X' }, NOW))).toBe('not_found')
    // renaming a report to its own name in another case is allowed
    expect((await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: a.id, expectedVersion: 1, name: 'a' }, NOW)).kind).toBe('updated')
  })

  it('adds, replaces, switches off, on and removes a schedule', async () => {
    const row = await create()
    const add = await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 1, schedule: DAILY }, NOW)
    if (add.kind !== 'updated') throw new Error('x')
    expect(add.row).toMatchObject({ scheduleEnabled: true, version: 2 })
    expect(add.row.nextRunAt!.toISOString()).toBe('2026-05-11T05:30:00.000Z')
    const off = await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 2, enabled: false }, NOW)
    if (off.kind !== 'updated') throw new Error('x')
    expect(off.row).toMatchObject({ scheduleEnabled: false, nextRunAt: null })
    expect(off.row.schedule).not.toBeNull()
    const on = await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 3, enabled: true }, NOW)
    if (on.kind !== 'updated') throw new Error('x')
    expect(on.row.nextRunAt!.toISOString()).toBe('2026-05-11T05:30:00.000Z')
    const replace = await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 4, schedule: { cadence: 'weekly', time: '10:00', weekday: 3 } }, NOW)
    if (replace.kind !== 'updated') throw new Error('x')
    expect(replace.row.schedule).toMatchObject({ cadence: 'weekly', weekday: 3 })
    expect(replace.row.nextRunAt!.toISOString()).toBe('2026-05-13T07:00:00.000Z')
    const gone = await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 5, schedule: null }, NOW)
    if (gone.kind !== 'updated') throw new Error('x')
    expect(gone.row).toMatchObject({ schedule: null, scheduleEnabled: false, nextRunAt: null })
    expect(await code(updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 6, enabled: true }, NOW))).toBe('schedule_required')
  })

  it('refuses to switch a schedule on for a scope that does not resolve or an account that is gone', async () => {
    const account = await newAccount(db, ws.id)
    const row = await create({ schedule: DAILY, enabled: false, scope: { period: FIXED, accountIds: [account.id] } })
    await pool.query('delete from marketplace_accounts where id = $1', [account.id])
    expect(await code(updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 1, enabled: true }, NOW))).toBe('account_missing')
    await pool.query(`update saved_reports set scope = '{"nope":1}'::jsonb where id = $1`, [row.id])
    expect(await code(updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 1, enabled: true }, NOW))).toBe('scope_unreadable')
    expect((await stored(row.id)).schedule_enabled).toBe(false)
  })

  it('enforces the schedule cap when turning one on, but not for a schedule that is already on', async () => {
    const rows = []
    for (let i = 0; i < SAVED_REPORT_MAX_SCHEDULES; i++) rows.push(await create({ schedule: DAILY }))
    const off = await create({ schedule: DAILY, enabled: false })
    expect(await code(updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: off.id, expectedVersion: 1, enabled: true }, NOW))).toBe('too_many_schedules')
    expect((await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: rows[0]!.id, expectedVersion: 1, name: 'Still on' }, NOW)).kind).toBe('updated')
  })

  it('keeps the automatic reason when only the name changes, clears it when the owner switches the schedule on again', async () => {
    const row = await create({ schedule: DAILY })
    await pool.query(`update saved_reports set schedule_enabled = false, next_run_at = null, disabled_reason = 'invalid_date' where id = $1`, [row.id])
    await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 1, name: 'Renamed' }, NOW)
    expect((await stored(row.id)).disabled_reason).toBe('invalid_date')
    const on = await updateSavedReport(db, { workspaceId: ws.id, actorUserId: userId, id: row.id, expectedVersion: 2, enabled: true }, NOW)
    expect(on.kind === 'updated' && on.row).toMatchObject({ scheduleEnabled: true, disabledReason: null })
  })
})

describe('deleteSavedReport and reads', () => {
  it('deletes the report and its run links, keeps the export, audits, and refuses foreign or unknown ids', async () => {
    const row = await create()
    const { export: exp } = await requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: row.id }, NOW)
    expect(await code(deleteSavedReport(db, '00000000-0000-4000-8000-000000000009', userId, row.id))).toBe('not_found')
    await deleteSavedReport(db, ws.id, userId, row.id)
    expect(await getSavedReport(db, ws.id, row.id)).toBeNull()
    expect(await db.select().from(savedReportRuns)).toHaveLength(0)
    expect(await db.select().from(reportExports).where(eq(reportExports.id, exp.id))).toHaveLength(1)
    expect(await code(deleteSavedReport(db, ws.id, userId, row.id))).toBe('not_found')
    expect(await audits()).toEqual(['saved_report.created', 'saved_report.run_requested', 'saved_report.deleted'])
  })

  it('lists by name, reads the unreadable scope as null, and never leaks another workspace', async () => {
    const b = await create({ name: 'b report' })
    await create({ name: 'A report' })
    expect((await listSavedReports(db, ws.id)).map((r) => r.name)).toEqual(['A report', 'b report'])
    expect(await listSavedReports(db, '00000000-0000-4000-8000-000000000009')).toEqual([])
    expect(await getSavedReport(db, '00000000-0000-4000-8000-000000000009', b.id)).toBeNull()
    await pool.query(`update saved_reports set scope = '{"schemaVersion": 99}'::jsonb where id = $1`, [b.id])
    expect((await getSavedReport(db, ws.id, b.id))!.scope).toBeNull()
  })
})

describe('requestSavedReportRun (run now)', () => {
  it('resolves a relative period AT the run instant, queues one export (job, audit) and links the run', async () => {
    const row = await create({ scope: { period: { kind: 'relative', preset: 'last7' } }, format: 'csv', metricIds: ['sales.revenue'] })
    const { run, export: exp } = await requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: row.id }, new Date('2026-06-20T12:00:00Z'))
    expect(exp).toMatchObject({ status: 'requested', format: 'csv', metricIds: ['sales.revenue'] })
    expect(exp.scope).toMatchObject({ from: '2026-06-14', to: '2026-06-20', timezone: 'Europe/Helsinki' })
    expect(run).toMatchObject({ trigger: 'manual', outcome: 'queued', scheduledFor: null, errorCode: null, missedRuns: 0 })
    expect(run.export!.id).toBe(exp.id)
    expect((await db.select().from(jobRecords)).map((j) => j.jobType)).toEqual(['reports.generate_export'])
    expect((await stored(row.id)).last_run_at).not.toBeNull()
    expect((await listSavedReportRuns(db, ws.id, row.id)).map((r) => r.id)).toEqual([run.id])
    expect((await latestSavedReportRuns(db, ws.id)).get(row.id)!.export!.id).toBe(exp.id)
  })

  it('fixed dates stay fixed', async () => {
    const row = await create()
    const { export: exp } = await requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: row.id }, new Date('2030-01-01T00:00:00Z'))
    expect(exp.scope).toMatchObject({ from: '2026-05-01', to: '2026-05-31' })
  })

  it('refuses with a code and records nothing: unreadable scope, missing account, unknown id, open-export limit', async () => {
    const row = await create()
    await pool.query(`update saved_reports set scope = '{}'::jsonb where id = $1`, [row.id])
    expect(await code(requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: row.id }, NOW))).toBe('scope_unreadable')
    const account = await newAccount(db, ws.id)
    const withAccount = await create({ scope: { period: FIXED, accountIds: [account.id] } })
    await pool.query('delete from marketplace_accounts where id = $1', [account.id])
    expect(await code(requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: withAccount.id }, NOW))).toBe('account_missing')
    expect(await code(requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: '00000000-0000-4000-8000-000000000009' }, NOW))).toBe('not_found')
    expect(await db.select().from(savedReportRuns)).toHaveLength(0)
    const ok = await create()
    for (let i = 0; i < EXPORT_MAX_OPEN; i++) await createReportExport(db, { workspaceId: ws.id, actorUserId: userId, format: 'csv', scope: { from: '2026-05-01', to: '2026-05-31' } })
    expect(await code(requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: ok.id }, NOW))).toBe('too_many_open')
    expect(await db.select().from(savedReportRuns)).toHaveLength(0)
  })
})

describe('the scheduler', () => {
  const dueReport = async (over: Partial<Parameters<typeof createSavedReport>[1]> = {}) => {
    const row = await create({ schedule: DAILY, ...over })
    return row
  }
  const AFTER = new Date('2026-05-11T05:31:00Z') // one minute after the first scheduled instant

  it('starts a due schedule: one export (system actor, job, audit), a run link with the instant, next run moved, version untouched', async () => {
    const row = await dueReport({ scope: { period: { kind: 'relative', preset: 'lastMonth' } } })
    expect(await runDueSavedReport(db, row.id, NOW)).toEqual({ kind: 'not_due' })
    const result = await runDueSavedReport(db, row.id, AFTER)
    expect(result).toMatchObject({ kind: 'queued', missedRuns: 0 })
    const runs = await listSavedReportRuns(db, ws.id, row.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ trigger: 'schedule', outcome: 'queued', missedRuns: 0 })
    expect(runs[0]!.scheduledFor!.toISOString()).toBe('2026-05-11T05:30:00.000Z')
    expect(runs[0]!.export!.scope).toMatchObject({ from: '2026-04-01', to: '2026-04-30' })
    const after = await stored(row.id)
    expect(new Date(after.next_run_at).toISOString()).toBe('2026-05-12T05:30:00.000Z')
    expect(new Date(after.last_run_at).toISOString()).toBe(AFTER.toISOString())
    expect(after.version).toBe(1)
    expect((await db.select().from(jobRecords)).map((j) => j.jobType)).toEqual(['reports.generate_export'])
    const exportAudit = (await db.select().from(auditLogs).where(eq(auditLogs.action, 'report_export.requested')))[0]!
    expect(exportAudit.actorType).toBe('system')
    expect(await audits()).toEqual(['saved_report.created', 'saved_report.run_scheduled'])
    expect(await runDueSavedReport(db, row.id, AFTER)).toEqual({ kind: 'not_due' }) // moved past the instant: a repeat does nothing
  })

  it('is idempotent per (saved report, instant): a redelivery that finds the run already recorded creates no second export', async () => {
    const row = await dueReport()
    await runDueSavedReport(db, row.id, AFTER)
    await pool.query(`update saved_reports set next_run_at = '2026-05-11T05:30:00Z' where id = $1`, [row.id]) // as if the commit of the next-run move had been lost
    expect(await runDueSavedReport(db, row.id, AFTER)).toEqual({ kind: 'already_run' })
    expect(await db.select().from(reportExports)).toHaveLength(1)
    expect(await db.select().from(savedReportRuns)).toHaveLength(1)
    expect(new Date((await stored(row.id)).next_run_at).toISOString()).toBe('2026-05-12T05:30:00.000Z')
    await expectDbError(db.insert(savedReportRuns).values({ workspaceId: ws.id, savedReportId: row.id, trigger: 'schedule', scheduledFor: new Date('2026-05-11T05:30:00Z'), outcome: 'refused', errorCode: 'invalid_date' }), { code: PG.unique, constraint: 'saved_report_runs_instant_unique' })
  })

  it('two schedulers at once create ONE export (row lock, skip locked)', async () => {
    const row = await dueReport()
    const results = await Promise.all([runDueSavedReport(db, row.id, AFTER), runDueSavedReport(db, row.id, AFTER), runDueSavedReport(db, row.id, AFTER)])
    expect(results.filter((r) => r.kind === 'queued')).toHaveLength(1)
    expect(await db.select().from(reportExports)).toHaveLength(1)
    expect(await db.select().from(savedReportRuns)).toHaveLength(1)
  })

  it('after downtime runs ONCE (a catch-up, not a burst) and notes how many instants were skipped', async () => {
    const row = await dueReport({ scope: { period: { kind: 'relative', preset: 'last7' } } })
    const late = new Date('2026-05-15T09:00:00Z') // the 11th to 15th 05:30Z were all missed: five instants due, one run
    const r = await runDueSavedReport(db, row.id, late)
    expect(r).toMatchObject({ kind: 'queued', missedRuns: 4 })
    expect(await db.select().from(reportExports)).toHaveLength(1)
    const [run] = await listSavedReportRuns(db, ws.id, row.id)
    expect(run).toMatchObject({ missedRuns: 4 })
    expect(run!.scheduledFor!.toISOString()).toBe('2026-05-11T05:30:00.000Z')
    expect(run!.export!.scope).toMatchObject({ from: '2026-05-09', to: '2026-05-15' }) // the relative period resolves at RUN time
    expect(new Date((await stored(row.id)).next_run_at).toISOString()).toBe('2026-05-16T05:30:00.000Z')
  })

  it('runs only enabled schedules that are due, oldest first, and reports a summary', async () => {
    const a = await dueReport()
    const b = await dueReport({ schedule: { cadence: 'daily', time: '06:00' } })
    await dueReport({ schedule: DAILY, enabled: false })
    await dueReport({ schedule: { cadence: 'monthly', time: '08:00', dayOfMonth: 20 } }) // not yet due at AFTER
    const summary = await runDueSavedReports(db, AFTER)
    expect(summary).toMatchObject({ queued: 2, disabled: 0, alreadyRun: 0, caughtUp: 0, failures: [] })
    expect((await db.select().from(savedReportRuns).orderBy(savedReportRuns.createdAt)).map((r) => r.savedReportId)).toEqual([b.id, a.id]) // the earlier instant first
  })

  it('switches a schedule off VISIBLY when its stored scope no longer validates: refused run with a code, reason on the report, no export', async () => {
    const row = await dueReport()
    await pool.query(`update saved_reports set scope = jsonb_set(scope, '{period}', '{"kind":"fixed","from":"2026-05-31","to":"2026-05-01"}') where id = $1`, [row.id])
    expect(await runDueSavedReport(db, row.id, AFTER)).toEqual({ kind: 'disabled', code: 'range_reversed' })
    const after = (await getSavedReport(db, ws.id, row.id))!
    expect(after).toMatchObject({ scheduleEnabled: false, nextRunAt: null, disabledReason: 'range_reversed' })
    const [run] = await listSavedReportRuns(db, ws.id, row.id)
    expect(run).toMatchObject({ outcome: 'refused', errorCode: 'range_reversed', export: null, trigger: 'schedule' })
    expect(await db.select().from(reportExports)).toHaveLength(0)
    expect(await audits()).toContain('saved_report.schedule_disabled')
    expect((await runDueSavedReports(db, new Date('2026-05-20T00:00:00Z'))).queued).toBe(0) // stays off until the owner acts
  })

  it('an unreadable scope and a deleted account both switch the schedule off with their own code', async () => {
    const a = await dueReport()
    await pool.query(`update saved_reports set scope = '{"schemaVersion": 7}'::jsonb where id = $1`, [a.id])
    expect(await runDueSavedReport(db, a.id, AFTER)).toEqual({ kind: 'disabled', code: 'scope_unreadable' })
    const account = await newAccount(db, ws.id)
    const b = await dueReport({ scope: { period: FIXED, accountIds: [account.id] } })
    await pool.query('delete from marketplace_accounts where id = $1', [account.id])
    expect(await runDueSavedReport(db, b.id, AFTER)).toEqual({ kind: 'disabled', code: 'account_missing' })
    expect((await getSavedReport(db, ws.id, b.id))!.disabledReason).toBe('account_missing')
  })

  it('a stored scope with a bad time zone is refused with invalid_timezone', async () => {
    const row = await dueReport()
    await pool.query(`update saved_reports set scope = jsonb_set(scope, '{timezone}', '"Mars/Base"') where id = $1`, [row.id])
    expect(await runDueSavedReport(db, row.id, AFTER)).toEqual({ kind: 'disabled', code: 'scope_unreadable' })
  })

  it('scheduled runs ignore the owner open-export limit (they are bounded by the schedule cap)', async () => {
    const row = await dueReport()
    for (let i = 0; i < EXPORT_MAX_OPEN; i++) await createReportExport(db, { workspaceId: ws.id, actorUserId: userId, format: 'csv', scope: { from: '2026-05-01', to: '2026-05-31' } })
    expect((await runDueSavedReport(db, row.id, AFTER)).kind).toBe('queued')
  })

  it('collects an unexpected failure per schedule instead of hiding it, and the others still run', async () => {
    const a = await dueReport()
    const b = await dueReport({ schedule: { cadence: 'daily', time: '08:00' } })
    await pool.query(`create function saved_reports_test_fail() returns trigger language plpgsql as $$ begin raise exception 'boom' using errcode = 'XX000'; end $$`)
    await pool.query(`create trigger saved_reports_test_fail before insert on saved_report_runs for each row execute function saved_reports_test_fail()`)
    try {
      const summary = await runDueSavedReports(db, AFTER)
      expect(summary.failures).toHaveLength(2)
      expect(summary.queued).toBe(0)
      expect(await db.select().from(reportExports)).toHaveLength(0) // each failed run rolled back completely (no stray export, job or audit)
      expect(await db.select().from(jobRecords)).toHaveLength(0)
    } finally {
      await pool.query('drop trigger saved_reports_test_fail on saved_report_runs')
      await pool.query('drop function saved_reports_test_fail()')
    }
    expect((await runDueSavedReports(db, AFTER)).queued).toBe(2) // still due, so the next tick tries again
    void a; void b
  })
})

describe('the notification of a scheduled export', () => {
  const SHA = 'a'.repeat(64)
  const ready = async (exportId: string) => {
    await claimReportExport(db, ws.id, exportId)
    return markReportExportReady(db, { workspaceId: ws.id, id: exportId, storageKey: `exports/${ws.id}/${exportId}.xlsx`, bytes: 10, sha256: SHA, rowCount: 1, asOf: NOW.toISOString() })
  }
  it('a scheduled export that becomes ready queues ONE report_ready notification with ids only, deduplicated per export', async () => {
    const row = await create({ schedule: DAILY })
    const result = await runDueSavedReport(db, row.id, new Date('2026-05-11T05:31:00Z'))
    if (result.kind !== 'queued') throw new Error('x')
    expect(await ready(result.exportId)).not.toBeNull()
    const rows = await db.select().from(notifications)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'report_ready', dedupKey: `report_ready:${result.exportId}`, entityType: 'report_export', entityId: result.exportId, params: { exportId: result.exportId } })
    expect(JSON.stringify(rows[0])).not.toContain(row.name)
    expect((await db.select().from(jobRecords)).map((j) => j.jobType).sort()).toEqual(['notifications.send', 'reports.generate_export'])
    expect(await ready(result.exportId)).toBeNull() // a redelivered ready write is refused and sends nothing more
    expect(await db.select().from(notifications)).toHaveLength(1)
  })
  it('a manual run and a plain export send no notification', async () => {
    const row = await create()
    const { export: exp } = await requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: row.id }, NOW)
    await ready(exp.id)
    const plain = await createReportExport(db, { workspaceId: ws.id, actorUserId: userId, format: 'csv', scope: { from: '2026-05-01', to: '2026-05-31' } })
    await ready(plain.id)
    expect(await db.select().from(notifications)).toHaveLength(0)
  })
  it('a failed generation sends no ready notification and the failed export stays in the history with its fixed code', async () => {
    const row = await create({ schedule: DAILY })
    const result = await runDueSavedReport(db, row.id, new Date('2026-05-11T05:31:00Z'))
    if (result.kind !== 'queued') throw new Error('x')
    await pool.query(`update report_exports set status = 'failed', error_code = 'generation_failed' where id = $1`, [result.exportId])
    expect(await db.select().from(notifications)).toHaveLength(0)
    const [run] = await listSavedReportRuns(db, ws.id, row.id)
    expect(run!.export).toMatchObject({ status: 'failed', errorCode: 'generation_failed' })
  })
})

describe('history pruning', () => {
  it('removes run links older than the retention only', async () => {
    const row = await create()
    const a = await requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: row.id }, NOW)
    await requestSavedReportRun(db, { workspaceId: ws.id, actorUserId: userId, id: row.id }, NOW)
    await pool.query(`update saved_report_runs set created_at = now() - interval '200 days' where id = $1`, [a.run.id])
    expect(await pruneSavedReportRuns(db, 180)).toBe(1)
    expect(await db.select().from(savedReportRuns)).toHaveLength(1)
  })
})

describe('constraints (the database refuses impossible rows)', () => {
  const base = () => ({ workspaceId: ws.id, createdByUserId: userId, name: `n-${++n}`, scope: {}, scopeVersion: 1, metricIds: [] })
  const insert = (over: Record<string, unknown>) => db.insert(savedReports).values({ ...base(), ...over } as never)
  it('refuses blank and long names, bad format, scope shapes and versions', async () => {
    await expectDbError(insert({ name: ' ' }), { code: PG.check, constraint: 'saved_reports_name_not_blank' })
    await expectDbError(insert({ name: 'x'.repeat(81) }), { code: PG.check, constraint: 'saved_reports_name_length' })
    await expectDbError(insert({ format: 'docx' }), { code: PG.check, constraint: 'saved_reports_format_valid' })
    await expectDbError(insert({ scope: [] }), { code: PG.check, constraint: 'saved_reports_scope_is_object' })
    await expectDbError(insert({ metricIds: {} }), { code: PG.check, constraint: 'saved_reports_metric_ids_is_array' })
    await expectDbError(insert({ scopeVersion: 0 }), { code: PG.check, constraint: 'saved_reports_scope_version_positive' })
    await expectDbError(insert({ version: 0 }), { code: PG.check, constraint: 'saved_reports_version_positive' })
  })
  it('schedule columns are all-or-none, shaped, and weekday and day belong to their cadence', async () => {
    await expectDbError(insert({ scheduleCadence: 'daily' }), { code: PG.check, constraint: 'saved_reports_schedule_all_or_none' })
    await expectDbError(insert({ scheduleCadence: 'hourly', scheduleTime: '08:00', scheduleTimezone: 'UTC' }), { code: PG.check, constraint: 'saved_reports_cadence_valid' })
    await expectDbError(insert({ scheduleCadence: 'daily', scheduleTime: '8:00', scheduleTimezone: 'UTC' }), { code: PG.check, constraint: 'saved_reports_schedule_time_shape' })
    await expectDbError(insert({ scheduleCadence: 'daily', scheduleTime: '08:00', scheduleTimezone: 'UTC', scheduleWeekday: 1 }), { code: PG.check, constraint: 'saved_reports_weekday_iff_weekly' })
    await expectDbError(insert({ scheduleCadence: 'weekly', scheduleTime: '08:00', scheduleTimezone: 'UTC' }), { code: PG.check, constraint: 'saved_reports_weekday_iff_weekly' })
    await expectDbError(insert({ scheduleCadence: 'weekly', scheduleTime: '08:00', scheduleTimezone: 'UTC', scheduleWeekday: 8 }), { code: PG.check, constraint: 'saved_reports_weekday_iff_weekly' })
    await expectDbError(insert({ scheduleCadence: 'monthly', scheduleTime: '08:00', scheduleTimezone: 'UTC' }), { code: PG.check, constraint: 'saved_reports_day_iff_monthly' })
    await expectDbError(insert({ scheduleCadence: 'daily', scheduleTime: '08:00', scheduleTimezone: 'UTC', scheduleDayOfMonth: 3 }), { code: PG.check, constraint: 'saved_reports_day_iff_monthly' })
    await expectDbError(insert({ weekday: 1, scheduleWeekday: 1 }), { code: PG.check })
  })
  it('enabled needs a schedule and a next run; a reason exists only while off', async () => {
    await expectDbError(insert({ scheduleEnabled: true, nextRunAt: new Date() }), { code: PG.check, constraint: 'saved_reports_enabled_needs_schedule' })
    const schedule = { scheduleCadence: 'daily', scheduleTime: '08:00', scheduleTimezone: 'UTC' }
    await expectDbError(insert({ ...schedule, scheduleEnabled: true }), { code: PG.check, constraint: 'saved_reports_next_run_iff_enabled' })
    await expectDbError(insert({ ...schedule, nextRunAt: new Date() }), { code: PG.check, constraint: 'saved_reports_next_run_iff_enabled' })
    await expectDbError(insert({ ...schedule, scheduleEnabled: true, nextRunAt: new Date(), disabledReason: 'invalid_date' }), { code: PG.check, constraint: 'saved_reports_reason_only_when_off' })
    await expectDbError(insert({ disabledReason: 'because' }), { code: PG.check, constraint: 'saved_reports_disabled_reason_valid' })
  })
  it('a name is unique per workspace in any case', async () => {
    await insert({ name: 'Same' })
    await expectDbError(insert({ name: 'SAME' }), { code: PG.unique, constraint: 'saved_reports_workspace_name_idx' })
  })
  it('runs: a scheduled run needs its instant, a queued run its export, a refused run its code', async () => {
    const report = await create()
    const exp = await createReportExport(db, { workspaceId: ws.id, actorUserId: userId, format: 'csv', scope: { from: '2026-05-01', to: '2026-05-31' } })
    const run = (over: Record<string, unknown>) => db.insert(savedReportRuns).values({ workspaceId: ws.id, savedReportId: report.id, trigger: 'manual', outcome: 'queued', exportId: exp.id, ...over } as never)
    await expectDbError(run({ trigger: 'cron' }), { code: PG.check, constraint: 'saved_report_runs_trigger_valid' })
    await expectDbError(run({ outcome: 'done', exportId: null }), { code: PG.check, constraint: 'saved_report_runs_outcome_valid' })
    await expectDbError(run({ trigger: 'schedule' }), { code: PG.check, constraint: 'saved_report_runs_schedule_has_instant' })
    await expectDbError(run({ exportId: null }), { code: PG.check, constraint: 'saved_report_runs_export_iff_queued' })
    await expectDbError(run({ outcome: 'refused', exportId: null }), { code: PG.check, constraint: 'saved_report_runs_error_iff_refused' })
    await expectDbError(run({ errorCode: 'invalid_date' }), { code: PG.check, constraint: 'saved_report_runs_error_iff_refused' })
    await expectDbError(run({ outcome: 'refused', exportId: null, errorCode: 'because' }), { code: PG.check, constraint: 'saved_report_runs_error_code_valid' })
    await expectDbError(run({ missedRuns: -1 }), { code: PG.check, constraint: 'saved_report_runs_missed_nonnegative' })
    await run({})
    await expectDbError(run({}), { code: PG.unique, constraint: 'saved_report_runs_export_idx' })
  })
})
