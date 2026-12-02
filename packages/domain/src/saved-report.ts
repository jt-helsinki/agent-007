// Saved and scheduled reports (task RPT04). PURE: vocabulary, validation of a saved scope and of a schedule, relative periods and the DST-correct computation of the
// next run. No clock (callers pass `now`), no I/O. The numbers of a report still come from `runReport` (RPT01); nothing here computes a figure.
//
// A saved report keeps a SCOPE in the shape of `SavedScope`: the same filters as a report scope, a stored time zone (resolved when it was saved, never left to the
// workspace default of the day a schedule fires) and a PERIOD that is either fixed dates or a relative preset ("last 30 days", "last month") that is resolved at RUN time in
// that time zone. A schedule is a cadence (daily, weekly, monthly), a local time, a day and an IANA time zone.
import { isCurrency } from './money.ts'
import {
  isValidTimeZone, localDateNumber, REPORT_DATE_BASES, REPORT_GROUPS, resolveScope, type ReportDateBasis, type ReportGroup, type ReportScope, type ScopeRefusal,
} from './metrics.ts'

export const SAVED_REPORT_SCOPE_VERSION = 1
/** Caps (a flood guard, not a quota): saved reports per workspace, and how many of them may carry an enabled schedule. */
export const SAVED_REPORT_MAX = 50
export const SAVED_REPORT_MAX_SCHEDULES = 10
export const SAVED_REPORT_NAME_MAX = 80
export const SAVED_REPORT_RUN_HISTORY_LIMIT = 30

// ---------------------------------------------------------------------------------------------------------------------------------
// Names

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/

/** A report name: trimmed, whitespace collapsed, 1 to 80 characters, no control characters. Null when it does not qualify. */
export function normaliseReportName(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const name = input.replace(/\s+/g, ' ').trim()
  if (name.length === 0 || [...name].length > SAVED_REPORT_NAME_MAX || CONTROL.test(name)) return null
  return name
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Periods

export const RELATIVE_PERIODS = ['last7', 'last30', 'last90', 'thisMonth', 'lastMonth', 'thisYear', 'lastYear'] as const
export type RelativePeriod = (typeof RELATIVE_PERIODS)[number]
export const RELATIVE_PERIOD_LABEL: Readonly<Record<RelativePeriod, string>> = {
  last7: 'Last 7 days (today included)',
  last30: 'Last 30 days (today included)',
  last90: 'Last 90 days (today included)',
  thisMonth: 'This month so far',
  lastMonth: 'Last month',
  thisYear: 'This year so far',
  lastYear: 'Last year',
}
export const isRelativePeriod = (value: unknown): value is RelativePeriod => typeof value === 'string' && (RELATIVE_PERIODS as readonly string[]).includes(value)

export type SavedPeriod = { readonly kind: 'fixed'; readonly from: string; readonly to: string } | { readonly kind: 'relative'; readonly preset: RelativePeriod }

const DAY_MS = 86_400_000
const dayNumber = (text: string): number => Math.round(Date.UTC(Number(text.slice(0, 4)), Number(text.slice(5, 7)) - 1, Number(text.slice(8, 10))) / DAY_MS)
const dayText = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10)
const addDays = (date: string, days: number): string => dayText(dayNumber(date) + days)
const firstOf = (year: number, month: number): string => `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`

/** The local calendar date (`YYYY-MM-DD`) of an instant in a time zone. The zone must be valid (`isValidTimeZone`). */
export function localDateIn(timezone: string, instant: Date): string {
  const w = wallOf(timezone, instant.getTime())
  return `${String(w.y).padStart(4, '0')}-${String(w.m).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`
}

/** Local dates (inclusive) of a relative period for a given LOCAL today. Same words and ranges as the report screen's presets, plus the last 7 days. */
export function relativePeriodRange(preset: RelativePeriod, today: string): { from: string; to: string } {
  const y = Number(today.slice(0, 4))
  const m = Number(today.slice(5, 7))
  switch (preset) {
    case 'last7': return { from: addDays(today, -6), to: today }
    case 'last30': return { from: addDays(today, -29), to: today }
    case 'last90': return { from: addDays(today, -89), to: today }
    case 'thisMonth': return { from: firstOf(y, m), to: today }
    case 'lastMonth': return { from: m === 1 ? firstOf(y - 1, 12) : firstOf(y, m - 1), to: addDays(firstOf(y, m), -1) }
    case 'thisYear': return { from: firstOf(y, 1), to: today }
    case 'lastYear': return { from: firstOf(y - 1, 1), to: `${String(y - 1).padStart(4, '0')}-12-31` }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The saved scope

export type SavedScope = {
  readonly schemaVersion: typeof SAVED_REPORT_SCOPE_VERSION
  readonly period: SavedPeriod
  readonly timezone: string
  readonly dateBasis: ReportDateBasis
  readonly currency: string | null
  readonly accountIds: readonly string[] | null
  readonly category: string | null
  readonly groupBy: ReportGroup
}

export type SavedScopeInput = {
  readonly period: { readonly kind: string; readonly from?: string; readonly to?: string; readonly preset?: string }
  readonly timezone?: string | null
  readonly dateBasis?: string
  readonly currency?: string | null
  readonly accountIds?: readonly string[] | null
  readonly category?: string | null
  readonly groupBy?: string
}

/** Why a saved scope (or the scope of a scheduled run) cannot be used. Fixed codes: what is stored and what the owner reads (`SCOPE_PROBLEM_MESSAGES`). */
export const SCOPE_PROBLEM_CODES = [
  'invalid_timezone', 'invalid_date', 'range_reversed', 'range_too_long', 'invalid_date_basis', 'invalid_currency', 'invalid_account', 'invalid_group', 'invalid_category',
  'invalid_period', 'scope_unreadable', 'account_missing',
] as const
export type ScopeProblem = (typeof SCOPE_PROBLEM_CODES)[number]

export const SCOPE_PROBLEM_MESSAGES: Readonly<Record<ScopeProblem, string>> = {
  invalid_timezone: 'The time zone is not valid.',
  invalid_date: 'A date is not a real calendar date.',
  range_reversed: 'The start date is after the end date.',
  range_too_long: 'The period is longer than a report may cover.',
  invalid_date_basis: 'The date basis is not valid.',
  invalid_currency: 'The currency is not valid.',
  invalid_account: 'An account filter is not valid.',
  invalid_group: 'The grouping is not valid.',
  invalid_category: 'The category filter is not valid.',
  invalid_period: 'The period is not valid.',
  scope_unreadable: 'The saved filters could not be read (they were saved by another version of the app).',
  account_missing: 'A marketplace account in the filters no longer exists.',
}
export const isScopeProblem = (value: unknown): value is ScopeProblem => typeof value === 'string' && (SCOPE_PROBLEM_CODES as readonly string[]).includes(value)

/**
 * Validates what the owner entered and returns the RESOLVED stored form: time zone filled in (the given one, else the workspace's, else Europe/Helsinki through `resolveScope`),
 * defaults made explicit, account ids sorted and de-duplicated. The check runs the real scope rules (`resolveScope`) against a probe period so every filter is judged exactly as a
 * report would judge it. Returns a code, never throws.
 */
export function normaliseSavedScope(input: SavedScopeInput, defaults: { readonly timezone?: string | null }, now: Date): { readonly ok: true; readonly scope: SavedScope } | { readonly ok: false; readonly code: ScopeProblem } {
  const timezoneInput = input.timezone ?? defaults.timezone ?? undefined
  const probeZone = timezoneInput ?? 'Europe/Helsinki'
  let period: SavedPeriod
  if (input.period.kind === 'fixed') {
    if (typeof input.period.from !== 'string' || typeof input.period.to !== 'string') return { ok: false, code: 'invalid_date' }
    period = { kind: 'fixed', from: input.period.from, to: input.period.to }
  } else if (input.period.kind === 'relative' && isRelativePeriod(input.period.preset)) {
    period = { kind: 'relative', preset: input.period.preset }
  } else return { ok: false, code: 'invalid_period' }
  if (!isValidTimeZone(probeZone)) return { ok: false, code: 'invalid_timezone' }
  const range = period.kind === 'fixed' ? { from: period.from, to: period.to } : relativePeriodRange(period.preset, localDateIn(probeZone, now))
  const resolved = resolveScope({ from: range.from, to: range.to, timezone: probeZone, ...(input.dateBasis !== undefined ? { dateBasis: input.dateBasis } : {}), currency: input.currency ?? null, accountIds: input.accountIds ?? null, category: input.category ?? null, ...(input.groupBy !== undefined ? { groupBy: input.groupBy } : {}) })
  if (!resolved.ok) return { ok: false, code: resolved.code }
  const s = resolved.scope
  return { ok: true, scope: { schemaVersion: SAVED_REPORT_SCOPE_VERSION, period, timezone: s.timezone, dateBasis: s.dateBasis, currency: s.currency, accountIds: s.accountIds ? [...s.accountIds] : null, category: s.category, groupBy: s.groupBy } }
}

/**
 * Reads the stored JSON of a saved scope (untrusted: written by an older build, restored from a backup, or edited by hand). Null when it is not a scope this build understands;
 * the caller reports `scope_unreadable`. Nothing is guessed or repaired.
 */
export function parseSavedScope(value: unknown): SavedScope | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (v.schemaVersion !== SAVED_REPORT_SCOPE_VERSION) return null
  const p = v.period as Record<string, unknown> | null
  if (typeof p !== 'object' || p === null) return null
  const period: SavedPeriod | null = p.kind === 'fixed' && typeof p.from === 'string' && typeof p.to === 'string' && localDateNumber(p.from) !== null && localDateNumber(p.to) !== null
    ? { kind: 'fixed', from: p.from, to: p.to }
    : p.kind === 'relative' && isRelativePeriod(p.preset) ? { kind: 'relative', preset: p.preset } : null
  if (!period) return null
  if (typeof v.timezone !== 'string' || !isValidTimeZone(v.timezone)) return null
  if (typeof v.dateBasis !== 'string' || !(REPORT_DATE_BASES as readonly string[]).includes(v.dateBasis)) return null
  if (typeof v.groupBy !== 'string' || !(REPORT_GROUPS as readonly string[]).includes(v.groupBy)) return null
  if (v.currency !== null && !(typeof v.currency === 'string' && isCurrency(v.currency))) return null
  if (v.category !== null && typeof v.category !== 'string') return null
  if (v.accountIds !== null && !(Array.isArray(v.accountIds) && v.accountIds.every((a) => typeof a === 'string'))) return null
  return { schemaVersion: 1, period, timezone: v.timezone, dateBasis: v.dateBasis as ReportDateBasis, currency: v.currency as string | null, accountIds: v.accountIds as string[] | null, category: v.category as string | null, groupBy: v.groupBy as ReportGroup }
}

/**
 * The report scope of a saved scope at an instant: a relative period is resolved NOW in the saved time zone, fixed dates stay as saved. The result is validated with the real
 * scope rules, so a saved scope that no longer validates (a refused filter) gives a code, never a half-valid scope.
 */
export function resolveSavedScope(saved: SavedScope, now: Date): { readonly ok: true; readonly scope: ReportScope } | { readonly ok: false; readonly code: ScopeRefusal } {
  const range = saved.period.kind === 'fixed' ? { from: saved.period.from, to: saved.period.to } : relativePeriodRange(saved.period.preset, localDateIn(saved.timezone, now))
  return resolveScope({ from: range.from, to: range.to, timezone: saved.timezone, dateBasis: saved.dateBasis, currency: saved.currency, accountIds: saved.accountIds, category: saved.category, groupBy: saved.groupBy })
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Schedules

export const SCHEDULE_CADENCES = ['daily', 'weekly', 'monthly'] as const
export type ScheduleCadence = (typeof SCHEDULE_CADENCES)[number]
export const CADENCE_LABEL: Readonly<Record<ScheduleCadence, string>> = { daily: 'Every day', weekly: 'Every week', monthly: 'Every month' }
export const WEEKDAY_LABEL: Readonly<Record<number, string>> = { 1: 'Monday', 2: 'Tuesday', 3: 'Wednesday', 4: 'Thursday', 5: 'Friday', 6: 'Saturday', 7: 'Sunday' }

export type ReportSchedule = {
  readonly cadence: ScheduleCadence
  /** Local wall-clock time `HH:MM` (24 h) in `timezone`. */
  readonly time: string
  /** 1 (Monday) to 7 (Sunday); weekly only, else null. */
  readonly weekday: number | null
  /** 1 to 31; monthly only, else null. A day the month does not have (31 in April, 30 in February) runs on the month's last day. */
  readonly dayOfMonth: number | null
  readonly timezone: string
}
export type ScheduleInput = { readonly cadence?: string; readonly time?: string; readonly weekday?: number | null; readonly dayOfMonth?: number | null; readonly timezone?: string | null }
export const SCHEDULE_PROBLEM_CODES = ['invalid_cadence', 'invalid_time', 'invalid_weekday', 'invalid_day_of_month', 'invalid_schedule_timezone'] as const
export type ScheduleProblem = (typeof SCHEDULE_PROBLEM_CODES)[number]
export const SCHEDULE_PROBLEM_MESSAGES: Readonly<Record<ScheduleProblem, string>> = {
  invalid_cadence: 'Choose every day, every week or every month.',
  invalid_time: 'Enter the time as hours and minutes, for example 08:30.',
  invalid_weekday: 'Choose a weekday for a weekly schedule.',
  invalid_day_of_month: 'Choose a day from 1 to 31 for a monthly schedule.',
  invalid_schedule_timezone: 'The schedule time zone is not valid.',
}
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/

/** Validates a schedule; a day that does not belong to the cadence is refused rather than ignored (a weekday on a daily schedule is a mistake the owner should see). */
export function validateSchedule(input: ScheduleInput, defaults: { readonly timezone?: string | null }): { readonly ok: true; readonly schedule: ReportSchedule } | { readonly ok: false; readonly code: ScheduleProblem } {
  const cadence = input.cadence
  if (!(SCHEDULE_CADENCES as readonly string[]).includes(cadence ?? '')) return { ok: false, code: 'invalid_cadence' }
  if (typeof input.time !== 'string' || !TIME.test(input.time)) return { ok: false, code: 'invalid_time' }
  const timezone = input.timezone ?? defaults.timezone ?? 'Europe/Helsinki'
  if (!isValidTimeZone(timezone)) return { ok: false, code: 'invalid_schedule_timezone' }
  const weekday = input.weekday ?? null
  const dayOfMonth = input.dayOfMonth ?? null
  if (cadence === 'weekly') {
    if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 1 || weekday > 7) return { ok: false, code: 'invalid_weekday' }
  } else if (weekday !== null) return { ok: false, code: 'invalid_weekday' }
  if (cadence === 'monthly') {
    if (typeof dayOfMonth !== 'number' || !Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) return { ok: false, code: 'invalid_day_of_month' }
  } else if (dayOfMonth !== null) return { ok: false, code: 'invalid_day_of_month' }
  return { ok: true, schedule: { cadence: cadence as ScheduleCadence, time: input.time, weekday: cadence === 'weekly' ? weekday : null, dayOfMonth: cadence === 'monthly' ? dayOfMonth : null, timezone } }
}

/** One sentence for the owner: "Every week on Monday at 08:30 (Europe/Helsinki)". */
export function describeSchedule(s: ReportSchedule): string {
  const when = s.cadence === 'daily' ? 'Every day' : s.cadence === 'weekly' ? `Every ${WEEKDAY_LABEL[s.weekday ?? 1]}` : `Every month on day ${s.dayOfMonth}${(s.dayOfMonth ?? 0) > 28 ? ' (the last day in shorter months)' : ''}`
  return `${when} at ${s.time} (${s.timezone})`
}

// --- time zone arithmetic (Intl only: no dependency) ---

type Wall = { y: number; m: number; d: number; h: number; mi: number; s: number }
const formatters = new Map<string, Intl.DateTimeFormat>()
function wallOf(timezone: string, ms: number): Wall {
  let f = formatters.get(timezone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    formatters.set(timezone, f)
  }
  const parts = f.formatToParts(new Date(ms))
  const num = (type: string): number => Number(parts.find((p) => p.type === type)?.value)
  return { y: num('year'), m: num('month'), d: num('day'), h: num('hour'), mi: num('minute'), s: num('second') }
}
/** UTC offset (ms, local minus UTC) of a zone at an instant (whole seconds). */
function offsetAt(timezone: string, ms: number): number {
  const t = Math.floor(ms / 1000) * 1000
  const w = wallOf(timezone, t)
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - t
}

/**
 * The UTC instant of a local date and time in a zone, with DST resolved the way a person expects:
 * - an AMBIGUOUS time (the clocks go back, the time happens twice) is the FIRST occurrence;
 * - a NONEXISTENT time (the clocks go forward, the time is skipped) keeps the offset in force before the change, so it lands the length of the gap later
 *   (02:30 on the night Helsinki skips 03:00 to 04:00 is 04:30 local, once).
 */
export function zonedInstant(timezone: string, y: number, m: number, d: number, hour: number, minute: number): Date {
  const wall = Date.UTC(y, m - 1, d, hour, minute)
  const before = offsetAt(timezone, wall - DAY_MS)
  const after = offsetAt(timezone, wall + DAY_MS)
  const valid = [...new Set([wall - before, wall - after])].filter((candidate) => offsetAt(timezone, candidate) === wall - candidate)
  return new Date(valid.length > 0 ? Math.min(...valid) : wall - before)
}

const daysInMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate()
const LOOKAHEAD_DAYS = 400

/** The first scheduled instant STRICTLY after `after` (null only for an impossible schedule, which `validateSchedule` refuses). Exactly one run per matching local day. */
export function nextScheduledRun(schedule: ReportSchedule, after: Date): Date | null {
  const [hour, minute] = [Number(schedule.time.slice(0, 2)), Number(schedule.time.slice(3, 5))]
  const start = localDateIn(schedule.timezone, after)
  for (let i = -1; i <= LOOKAHEAD_DAYS; i++) {
    const day = addDays(start, i)
    const y = Number(day.slice(0, 4))
    const m = Number(day.slice(5, 7))
    const d = Number(day.slice(8, 10))
    if (schedule.cadence === 'weekly') {
      const iso = ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1
      if (iso !== schedule.weekday) continue
    } else if (schedule.cadence === 'monthly') {
      if (d !== Math.min(schedule.dayOfMonth ?? 1, daysInMonth(y, m))) continue
    }
    const instant = zonedInstant(schedule.timezone, y, m, d, hour, minute)
    if (instant.getTime() > after.getTime()) return instant
  }
  return null
}

/** How many scheduled instants fall in (`after`, `upTo`]: the runs a downtime skipped (capped, so a year-old schedule cannot loop long). */
export function scheduledRunsBetween(schedule: ReportSchedule, after: Date, upTo: Date, cap = 1000): number {
  let count = 0
  let cursor: Date | null = after
  while (count < cap) {
    cursor = nextScheduledRun(schedule, cursor)
    if (!cursor || cursor.getTime() > upTo.getTime()) break
    count += 1
  }
  return count
}

export const SAVED_REPORT_RUN_TRIGGERS = ['schedule', 'manual'] as const
export type SavedReportRunTrigger = (typeof SAVED_REPORT_RUN_TRIGGERS)[number]
/** `queued`: an export was requested (its own status tells the rest). `refused`: no export; the scope no longer validated and `error_code` says why. */
export const SAVED_REPORT_RUN_OUTCOMES = ['queued', 'refused'] as const
export type SavedReportRunOutcome = (typeof SAVED_REPORT_RUN_OUTCOMES)[number]
