// Saved and scheduled reports (task RPT04): pure rules. DST gaps and overlaps, month end, Europe/Helsinki, relative periods, scope and schedule validation.
import { describe, expect, it } from 'vitest'
import {
  describeSchedule, localDateIn, nextScheduledRun, normaliseReportName, normaliseSavedScope, parseSavedScope, relativePeriodRange, resolveSavedScope, scheduledRunsBetween, validateSchedule, zonedInstant,
  type ReportSchedule,
} from '../src/index.ts'

const HEL = 'Europe/Helsinki'
const sched = (over: Partial<ReportSchedule> = {}): ReportSchedule => ({ cadence: 'daily', time: '08:30', weekday: null, dayOfMonth: null, timezone: HEL, ...over })
const iso = (d: Date | null) => d?.toISOString() ?? null

describe('normaliseReportName', () => {
  it('trims, collapses spaces and bounds the length', () => {
    expect(normaliseReportName('  Monthly   sales ')).toBe('Monthly sales')
    expect(normaliseReportName('x'.repeat(80))).toHaveLength(80)
    expect(normaliseReportName('x'.repeat(81))).toBeNull()
  })
  it('refuses empty, non-text and control characters', () => {
    for (const bad of ['', '   ', 'a\u0000b', 'a‮b'.replace('‮', '\u0085'), 5, null, undefined]) expect(normaliseReportName(bad)).toBeNull()
  })
})

describe('relativePeriodRange', () => {
  it('resolves every preset from a local today', () => {
    expect(relativePeriodRange('last7', '2026-05-10')).toEqual({ from: '2026-05-04', to: '2026-05-10' })
    expect(relativePeriodRange('last30', '2026-05-10')).toEqual({ from: '2026-04-11', to: '2026-05-10' })
    expect(relativePeriodRange('last90', '2026-05-10')).toEqual({ from: '2026-02-10', to: '2026-05-10' })
    expect(relativePeriodRange('thisMonth', '2026-05-10')).toEqual({ from: '2026-05-01', to: '2026-05-10' })
    expect(relativePeriodRange('lastMonth', '2026-05-10')).toEqual({ from: '2026-04-01', to: '2026-04-30' })
    expect(relativePeriodRange('thisYear', '2026-05-10')).toEqual({ from: '2026-01-01', to: '2026-05-10' })
    expect(relativePeriodRange('lastYear', '2026-05-10')).toEqual({ from: '2025-01-01', to: '2025-12-31' })
  })
  it('handles January (last month is December of the year before) and leap days', () => {
    expect(relativePeriodRange('lastMonth', '2026-01-15')).toEqual({ from: '2025-12-01', to: '2025-12-31' })
    expect(relativePeriodRange('lastMonth', '2024-03-01')).toEqual({ from: '2024-02-01', to: '2024-02-29' })
  })
})

describe('localDateIn', () => {
  it('uses the zone, not UTC', () => {
    expect(localDateIn(HEL, new Date('2026-05-01T21:30:00Z'))).toBe('2026-05-02')
    expect(localDateIn('UTC', new Date('2026-05-01T21:30:00Z'))).toBe('2026-05-01')
    expect(localDateIn('America/Los_Angeles', new Date('2026-05-01T05:00:00Z'))).toBe('2026-04-30')
  })
})

describe('normaliseSavedScope and resolveSavedScope', () => {
  const now = new Date('2026-05-10T12:00:00Z')
  it('stores the RESOLVED form: version, zone, explicit defaults, sorted ids', () => {
    const a = '00000000-0000-4000-8000-00000000000b'
    const b = '00000000-0000-4000-8000-00000000000a'
    const r = normaliseSavedScope({ period: { kind: 'relative', preset: 'lastMonth' }, accountIds: [a, b, a] }, { timezone: 'America/New_York' }, now)
    expect(r).toEqual({ ok: true, scope: { schemaVersion: 1, period: { kind: 'relative', preset: 'lastMonth' }, timezone: 'America/New_York', dateBasis: 'ordered', currency: null, accountIds: [b, a], category: null, groupBy: 'none' } })
  })
  it('falls back to Europe/Helsinki without a default', () => {
    const r = normaliseSavedScope({ period: { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' } }, {}, now)
    expect(r.ok && r.scope.timezone).toBe(HEL)
  })
  it('refuses with the first scope code', () => {
    const code = (input: Parameters<typeof normaliseSavedScope>[0]) => { const r = normaliseSavedScope(input, {}, now); return r.ok ? 'ok' : r.code }
    expect(code({ period: { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' }, timezone: 'Mars/Base' })).toBe('invalid_timezone')
    expect(code({ period: { kind: 'fixed', from: '2026-02-30', to: '2026-05-31' } })).toBe('invalid_date')
    expect(code({ period: { kind: 'fixed', from: '2026-05-31', to: '2026-05-01' } })).toBe('range_reversed')
    expect(code({ period: { kind: 'fixed', from: '2000-01-01', to: '2026-05-01' } })).toBe('range_too_long')
    expect(code({ period: { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' }, dateBasis: 'shipped' })).toBe('invalid_date_basis')
    expect(code({ period: { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' }, currency: 'eur' })).toBe('invalid_currency')
    expect(code({ period: { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' }, accountIds: ['nope'] })).toBe('invalid_account')
    expect(code({ period: { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' }, groupBy: 'week' })).toBe('invalid_group')
    expect(code({ period: { kind: 'relative', preset: 'last1000' } })).toBe('invalid_period')
    expect(code({ period: { kind: 'forever' } })).toBe('invalid_period')
    expect(code({ period: { kind: 'fixed', from: '2026-05-01' } })).toBe('invalid_date')
  })
  it('resolves a relative period at the run instant in the saved zone; fixed dates never move', () => {
    const rel = normaliseSavedScope({ period: { kind: 'relative', preset: 'last7' } }, { timezone: HEL }, now)
    if (!rel.ok) throw new Error('x')
    const at = (iso: string) => { const r = resolveSavedScope(rel.scope, new Date(iso)); return r.ok ? [r.scope.from, r.scope.to] : r.code }
    expect(at('2026-05-10T12:00:00Z')).toEqual(['2026-05-04', '2026-05-10'])
    expect(at('2026-05-10T22:30:00Z')).toEqual(['2026-05-05', '2026-05-11']) // already the 11th in Helsinki
    expect(at('2026-06-10T12:00:00Z')).toEqual(['2026-06-04', '2026-06-10'])
    const fixed = normaliseSavedScope({ period: { kind: 'fixed', from: '2026-03-01', to: '2026-03-31' } }, { timezone: HEL }, now)
    if (!fixed.ok) throw new Error('x')
    const r = resolveSavedScope(fixed.scope, new Date('2030-01-01T00:00:00Z'))
    expect(r.ok && [r.scope.from, r.scope.to]).toEqual(['2026-03-01', '2026-03-31'])
  })
  it('a stored scope that stops validating gives a code, not a partial scope', () => {
    const r = resolveSavedScope({ schemaVersion: 1, period: { kind: 'fixed', from: '2026-05-31', to: '2026-05-01' }, timezone: HEL, dateBasis: 'ordered', currency: null, accountIds: null, category: null, groupBy: 'none' }, new Date('2026-06-01T00:00:00Z'))
    expect(r).toEqual({ ok: false, code: 'range_reversed' })
  })
})

describe('parseSavedScope (untrusted stored JSON)', () => {
  const good = { schemaVersion: 1, period: { kind: 'relative', preset: 'last30' }, timezone: HEL, dateBasis: 'paid', currency: 'EUR', accountIds: null, category: null, groupBy: 'month' }
  it('accepts exactly what normalise stores', () => expect(parseSavedScope(good)).toEqual(good))
  it('refuses anything else', () => {
    for (const bad of [null, [], 'x', { ...good, schemaVersion: 2 }, { ...good, period: { kind: 'relative', preset: 'x' } }, { ...good, period: { kind: 'fixed', from: '2026-02-30', to: '2026-03-01' } }, { ...good, timezone: 'Nope/Zone' }, { ...good, dateBasis: 'x' }, { ...good, groupBy: 'x' }, { ...good, currency: 'eur' }, { ...good, category: 5 }, { ...good, accountIds: [1] }, { ...good, period: null }]) expect(parseSavedScope(bad)).toBeNull()
  })
})

describe('validateSchedule', () => {
  const ok = (i: Parameters<typeof validateSchedule>[0]) => { const r = validateSchedule(i, { timezone: HEL }); return r.ok ? r.schedule : r.code }
  it('accepts the three cadences and fills the zone', () => {
    expect(ok({ cadence: 'daily', time: '08:30' })).toEqual(sched())
    expect(ok({ cadence: 'weekly', time: '00:00', weekday: 1 })).toEqual(sched({ cadence: 'weekly', time: '00:00', weekday: 1 }))
    expect(ok({ cadence: 'monthly', time: '23:59', dayOfMonth: 31, timezone: 'UTC' })).toEqual(sched({ cadence: 'monthly', time: '23:59', dayOfMonth: 31, timezone: 'UTC' }))
  })
  it('refuses each bad part with its own code', () => {
    expect(ok({ cadence: 'hourly', time: '08:30' })).toBe('invalid_cadence')
    expect(ok({ time: '08:30' })).toBe('invalid_cadence')
    for (const t of ['8:30', '24:00', '08:60', '0830', '', undefined]) expect(ok({ cadence: 'daily', time: t })).toBe('invalid_time')
    expect(ok({ cadence: 'daily', time: '08:30', timezone: 'Mars/Base' })).toBe('invalid_schedule_timezone')
    for (const w of [0, 8, 1.5, null, undefined]) expect(ok({ cadence: 'weekly', time: '08:30', weekday: w as number })).toBe('invalid_weekday')
    expect(ok({ cadence: 'daily', time: '08:30', weekday: 2 })).toBe('invalid_weekday')
    for (const d of [0, 32, 2.5, null]) expect(ok({ cadence: 'monthly', time: '08:30', dayOfMonth: d as number })).toBe('invalid_day_of_month')
    expect(ok({ cadence: 'weekly', time: '08:30', weekday: 2, dayOfMonth: 3 })).toBe('invalid_day_of_month')
  })
  it('describes a schedule in one sentence', () => {
    expect(describeSchedule(sched({ cadence: 'weekly', weekday: 1 }))).toBe('Every Monday at 08:30 (Europe/Helsinki)')
    expect(describeSchedule(sched())).toBe('Every day at 08:30 (Europe/Helsinki)')
    expect(describeSchedule(sched({ cadence: 'monthly', dayOfMonth: 31 }))).toBe('Every month on day 31 (the last day in shorter months) at 08:30 (Europe/Helsinki)')
    expect(describeSchedule(sched({ cadence: 'monthly', dayOfMonth: 1 }))).toBe('Every month on day 1 at 08:30 (Europe/Helsinki)')
  })
})

describe('zonedInstant (DST)', () => {
  it('a normal day', () => expect(iso(zonedInstant(HEL, 2026, 5, 1, 8, 30))).toBe('2026-05-01T05:30:00.000Z'))
  it('winter time (UTC+2) and summer time (UTC+3)', () => {
    expect(iso(zonedInstant(HEL, 2026, 1, 15, 8, 0))).toBe('2026-01-15T06:00:00.000Z')
    expect(iso(zonedInstant(HEL, 2026, 7, 15, 8, 0))).toBe('2026-07-15T05:00:00.000Z')
  })
  it('a time inside the spring-forward gap runs once, the gap length later (Helsinki skips 03:00-04:00 on 2026-03-29)', () => {
    expect(iso(zonedInstant(HEL, 2026, 3, 29, 3, 30))).toBe('2026-03-29T01:30:00.000Z') // 04:30 EEST
    expect(iso(zonedInstant(HEL, 2026, 3, 29, 2, 59))).toBe('2026-03-29T00:59:00.000Z') // before the gap
    expect(iso(zonedInstant(HEL, 2026, 3, 29, 4, 0))).toBe('2026-03-29T01:00:00.000Z') // the first instant after the gap
  })
  it('an ambiguous time in the fall-back overlap is the FIRST occurrence (Helsinki repeats 03:00-04:00 on 2026-10-25)', () => {
    expect(iso(zonedInstant(HEL, 2026, 10, 25, 3, 30))).toBe('2026-10-25T00:30:00.000Z') // 03:30 EEST, not 03:30 EET (01:30Z)
    expect(iso(zonedInstant(HEL, 2026, 10, 25, 4, 0))).toBe('2026-10-25T02:00:00.000Z')
  })
  it('works in another hemisphere and for a half-hour zone', () => {
    expect(iso(zonedInstant('Australia/Sydney', 2026, 10, 4, 2, 30))).toBe('2026-10-03T16:30:00.000Z') // gap 02:00 -> 03:00: lands at 03:30 AEDT = 16:30Z
    expect(iso(zonedInstant('Asia/Kolkata', 2026, 5, 1, 8, 0))).toBe('2026-05-01T02:30:00.000Z')
  })
})

describe('nextScheduledRun', () => {
  it('daily: the next occurrence strictly after the instant', () => {
    expect(iso(nextScheduledRun(sched(), new Date('2026-05-01T00:00:00Z')))).toBe('2026-05-01T05:30:00.000Z')
    expect(iso(nextScheduledRun(sched(), new Date('2026-05-01T05:30:00Z')))).toBe('2026-05-02T05:30:00.000Z') // strictly after
    expect(iso(nextScheduledRun(sched(), new Date('2026-05-01T05:29:59Z')))).toBe('2026-05-01T05:30:00.000Z')
  })
  it('daily across the spring change keeps the LOCAL time (08:30 stays 08:30)', () => {
    expect(iso(nextScheduledRun(sched(), new Date('2026-03-28T10:00:00Z')))).toBe('2026-03-29T05:30:00.000Z') // 08:30 EEST
    expect(iso(nextScheduledRun(sched(), new Date('2026-03-27T10:00:00Z')))).toBe('2026-03-28T06:30:00.000Z') // 08:30 EET
  })
  it('daily on the skipped hour runs once on the gap day and the day after is normal', () => {
    const s = sched({ time: '03:30' })
    expect(iso(nextScheduledRun(s, new Date('2026-03-28T20:00:00Z')))).toBe('2026-03-29T01:30:00.000Z')
    expect(iso(nextScheduledRun(s, new Date('2026-03-29T01:30:00Z')))).toBe('2026-03-30T00:30:00.000Z') // 03:30 EEST
  })
  it('daily on the repeated hour runs ONCE on the overlap day (never twice)', () => {
    const s = sched({ time: '03:30' })
    const first = nextScheduledRun(s, new Date('2026-10-24T20:00:00Z'))
    expect(iso(first)).toBe('2026-10-25T00:30:00.000Z')
    expect(iso(nextScheduledRun(s, first!))).toBe('2026-10-26T01:30:00.000Z') // the next day, 03:30 EET; the second 03:30 of the 25th is not a run
  })
  it('weekly: Monday 08:30 Helsinki', () => {
    const s = sched({ cadence: 'weekly', weekday: 1 })
    expect(iso(nextScheduledRun(s, new Date('2026-05-01T00:00:00Z')))).toBe('2026-05-04T05:30:00.000Z') // 2026-05-04 is a Monday
    expect(iso(nextScheduledRun(s, new Date('2026-05-04T05:30:00Z')))).toBe('2026-05-11T05:30:00.000Z')
    expect(iso(nextScheduledRun(sched({ cadence: 'weekly', weekday: 7 }), new Date('2026-05-04T05:30:00Z')))).toBe('2026-05-10T05:30:00.000Z') // Sunday
  })
  it('monthly: a day the month lacks runs on its last day (31 -> 30 April, 28 or 29 February)', () => {
    const s = sched({ cadence: 'monthly', dayOfMonth: 31, time: '09:00' })
    expect(iso(nextScheduledRun(s, new Date('2026-03-31T10:00:00Z')))).toBe('2026-04-30T06:00:00.000Z')
    expect(iso(nextScheduledRun(s, new Date('2026-01-31T10:00:00Z')))).toBe('2026-02-28T07:00:00.000Z')
    expect(iso(nextScheduledRun(s, new Date('2028-01-31T10:00:00Z')))).toBe('2028-02-29T07:00:00.000Z')
    const t = sched({ cadence: 'monthly', dayOfMonth: 15, time: '09:00' })
    expect(iso(nextScheduledRun(t, new Date('2026-05-15T06:00:00Z')))).toBe('2026-06-15T06:00:00.000Z')
    expect(iso(nextScheduledRun(t, new Date('2026-12-20T00:00:00Z')))).toBe('2027-01-15T07:00:00.000Z') // year end
  })
  it('uses the SCHEDULE zone for the day, not UTC (Sydney is a day ahead)', () => {
    const s = sched({ timezone: 'Australia/Sydney', time: '06:00' })
    expect(iso(nextScheduledRun(s, new Date('2026-05-01T18:00:00Z')))).toBe('2026-05-01T20:00:00.000Z') // 06:00 on 2 May AEST
  })
})

describe('scheduledRunsBetween', () => {
  it('counts the runs a downtime skipped, exclusive of the start, inclusive of the end', () => {
    const s = sched()
    expect(scheduledRunsBetween(s, new Date('2026-05-01T05:30:00Z'), new Date('2026-05-04T05:30:00Z'))).toBe(3)
    expect(scheduledRunsBetween(s, new Date('2026-05-01T05:30:00Z'), new Date('2026-05-01T05:30:00Z'))).toBe(0)
  })
  it('is capped', () => expect(scheduledRunsBetween(sched(), new Date('2020-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'), 50)).toBe(50))
})

import { buildReportsLink, notificationDedupKey, NotificationError, parseNotificationParams, renderNotification } from '../src/index.ts'

describe('report_ready notification (task RPT04)', () => {
  const exportId = '11111111-2222-4333-8444-555555555555'
  it('takes an export id only, drops everything else, and has one dedup key per export', () => {
    expect(parseNotificationParams('report_ready', { exportId, title: 'Secret report', chatId: '123' })).toEqual({ exportId })
    expect(notificationDedupKey('report_ready', { exportId })).toBe(`report_ready:${exportId}`)
    expect(() => parseNotificationParams('report_ready', { exportId: 'nope' })).toThrow(NotificationError)
    expect(() => parseNotificationParams('report_ready', {})).toThrow(NotificationError)
  })
  it('links to the reports page and says nothing about the content', () => {
    expect(buildReportsLink('https://app.example.test')).toBe('https://app.example.test/reports')
    expect(buildReportsLink('https://app.example.test/mm/')).toBe('https://app.example.test/mm/reports')
    expect(buildReportsLink(undefined)).toBeNull()
    expect(() => buildReportsLink('ftp://x')).toThrow(NotificationError)
    const text = renderNotification('report_ready', { exportId }, { title: 'Sales of the lamp', sku: 'P-1', baseUrl: 'https://app.example.test' }).text
    expect(text).toContain('A scheduled report is ready')
    expect(text).toContain('Open: https://app.example.test/reports')
    expect(text).not.toContain('lamp')
    expect(renderNotification('report_ready', { exportId }, { title: '', sku: '' }).text).not.toContain('Open:')
  })
  it('an invalid base URL still renders, without a link', () => {
    expect(renderNotification('report_ready', { exportId }, { title: '', sku: '', baseUrl: 'not a url' }).text).not.toContain('Open:')
  })
})
