// Pure helpers of the saved-reports UI (task RPT04): the save form (validation, conversion to the server input), the screen filters <-> saved filters, and how a run reads. No React and
// no server calls, so every rule is unit-tested without a DOM. The server validates everything again; these checks only say what is wrong before a round trip.
import { localDateNumber, RELATIVE_PERIOD_LABEL, RELATIVE_PERIODS, type ReportSchedule, type RelativePeriod, type ScheduleCadence } from '@marketplace/domain'
import type { z } from 'zod'
import type { SavedReportDto, SavedReportRunDto } from '@/server/saved-report-dto'
import type { createSavedReportInput, updateSavedReportInput } from '@/server/saved-report-schemas'
import { dateBasisText, groupText } from './report-messages'
import type { ReportSearch } from './reports'

export type PeriodChoice = 'fixed' | RelativePeriod
export const PERIOD_CHOICES: { value: PeriodChoice; label: string }[] = [
  { value: 'fixed', label: 'These exact dates' },
  ...RELATIVE_PERIODS.map((p) => ({ value: p, label: RELATIVE_PERIOD_LABEL[p] })),
]

export type ScopeFields = { dateBasis?: 'ordered' | 'paid'; currency?: string | null; accountIds?: string[] | null; category?: string | null; groupBy?: 'none' | 'account' | 'month' }

/** The filters of the screen as saved-scope fields (the period is chosen separately). */
export function searchToScopeFields(search: ReportSearch): ScopeFields {
  return {
    ...(search.basis ? { dateBasis: search.basis } : {}),
    ...(search.cur ? { currency: search.cur } : {}),
    ...(search.acct ? { accountIds: [search.acct] } : {}),
    ...(search.cat ? { category: search.cat } : {}),
    ...(search.group ? { groupBy: search.group } : {}),
  }
}

/**
 * The screen filters of a saved report (the period as it resolves NOW). Null when it cannot be shown faithfully: the scope is unreadable or no longer validates, or it filters several
 * accounts (the screen takes one). The caller then says why instead of opening a different report.
 */
export function savedToSearch(report: SavedReportDto): ReportSearch | null {
  if (!report.scope || !report.resolved) return null
  if ((report.scope.accountIds?.length ?? 0) > 1) return null
  return {
    from: report.resolved.from, to: report.resolved.to,
    ...(report.scope.dateBasis !== 'ordered' ? { basis: report.scope.dateBasis } : {}),
    ...(report.scope.currency ? { cur: report.scope.currency } : {}),
    ...(report.scope.accountIds?.[0] ? { acct: report.scope.accountIds[0] } : {}),
    ...(report.scope.category ? { cat: report.scope.category } : {}),
    ...(report.scope.groupBy !== 'none' ? { group: report.scope.groupBy } : {}),
  }
}

/** The filters in words: "order date, EUR only, 1 account, category Lamps, by month". Never blank. */
export function filterSummary(f: { dateBasis?: string; currency?: string | null; accountIds?: readonly string[] | null; category?: string | null; groupBy?: string }): string {
  const parts = [
    dateBasisText(f.dateBasis ?? 'ordered').toLowerCase(),
    f.currency ? `${f.currency} only` : 'every currency',
    f.accountIds && f.accountIds.length > 0 ? `${f.accountIds.length} ${f.accountIds.length === 1 ? 'account' : 'accounts'}` : 'all accounts',
  ]
  if (f.category) parts.push(`category ${f.category}`)
  if (f.groupBy && f.groupBy !== 'none') parts.push(groupText(f.groupBy).toLowerCase())
  return parts.join(', ')
}

export type SaveForm = {
  name: string
  period: PeriodChoice
  from: string
  to: string
  format: 'csv' | 'xlsx' | 'pdf'
  scheduled: boolean
  cadence: ScheduleCadence
  time: string
  weekday: string
  dayOfMonth: string
  timezone: string
  /** Edit only: replace the saved filters with the ones on screen. */
  useScreenFilters: boolean
}

export const emptyForm = (from: string, to: string, timezone: string): SaveForm => ({
  name: '', period: 'fixed', from, to, format: 'xlsx', scheduled: false, cadence: 'weekly', time: '08:00', weekday: '1', dayOfMonth: '1', timezone, useScreenFilters: false,
})

export function formFromReport(report: SavedReportDto, fallbackZone: string): SaveForm {
  const fixed = report.period?.kind === 'fixed' ? report.period : null
  const s: ReportSchedule | null = report.schedule
  return {
    name: report.name,
    period: report.period?.kind === 'relative' ? report.period.preset : 'fixed',
    from: fixed?.from ?? report.resolved?.from ?? '',
    to: fixed?.to ?? report.resolved?.to ?? '',
    format: report.format,
    scheduled: s !== null,
    cadence: s?.cadence ?? 'weekly', time: s?.time ?? '08:00', weekday: String(s?.weekday ?? 1), dayOfMonth: String(s?.dayOfMonth ?? 1), timezone: s?.timezone ?? report.scope?.timezone ?? fallbackZone,
    useScreenFilters: false,
  }
}

export type FormErrors = Partial<Record<'name' | 'from' | 'to' | 'time' | 'weekday' | 'dayOfMonth' | 'timezone', string>>
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/

export function validateForm(form: SaveForm): FormErrors {
  const errors: FormErrors = {}
  const name = form.name.replace(/\s+/g, ' ').trim()
  if (name.length === 0) errors.name = 'Enter a name for this report.'
  else if ([...name].length > 80) errors.name = 'Use at most 80 characters.'
  if (form.period === 'fixed') {
    const a = localDateNumber(form.from)
    const b = localDateNumber(form.to)
    if (a === null) errors.from = 'Enter a real calendar date.'
    if (b === null) errors.to = 'Enter a real calendar date.'
    if (a !== null && b !== null && b < a) errors.to = 'The end date is before the start date.'
  }
  if (form.scheduled) {
    if (!TIME.test(form.time)) errors.time = 'Enter the time as hours and minutes, for example 08:30.'
    if (form.cadence === 'weekly' && !/^[1-7]$/.test(form.weekday)) errors.weekday = 'Choose a weekday.'
    if (form.cadence === 'monthly' && !(/^\d{1,2}$/.test(form.dayOfMonth) && Number(form.dayOfMonth) >= 1 && Number(form.dayOfMonth) <= 31)) errors.dayOfMonth = 'Choose a day from 1 to 31.'
    if (form.timezone.trim().length === 0) errors.timezone = 'Enter a time zone such as Europe/Helsinki.'
  }
  return errors
}

type CreateInput = z.input<typeof createSavedReportInput>
type UpdateInput = z.input<typeof updateSavedReportInput>
const periodOf = (form: SaveForm): CreateInput['scope']['period'] => (form.period === 'fixed' ? { kind: 'fixed', from: form.from, to: form.to } : { kind: 'relative', preset: form.period })
const scheduleOf = (form: SaveForm): NonNullable<CreateInput['schedule']> => ({
  cadence: form.cadence, time: form.time, timezone: form.timezone.trim(),
  ...(form.cadence === 'weekly' ? { weekday: Number(form.weekday) } : {}), ...(form.cadence === 'monthly' ? { dayOfMonth: Number(form.dayOfMonth) } : {}),
})
const cleanName = (name: string) => name.replace(/\s+/g, ' ').trim()

/** The create input: the screen's filters, the chosen period, the metrics of the section the owner is looking at, and the schedule when switched on. */
export function toCreateInput(form: SaveForm, search: ReportSearch, metricIds: readonly string[]): CreateInput {
  return {
    name: cleanName(form.name), format: form.format, metricIds: metricIds as never,
    scope: { period: periodOf(form), ...searchToScopeFields(search) },
    ...(form.scheduled ? { schedule: scheduleOf(form), enabled: true } : {}),
  }
}

/**
 * The update input. The saved scope is sent whole (the stored one, or the screen's filters when asked) whenever the period or the filters change; a schedule is replaced when it is on
 * and removed when it was switched off in the form. Saving a form with the schedule on turns a paused or switched-off schedule on again (the form says so).
 */
export function toUpdateInput(form: SaveForm, report: SavedReportDto, search: ReportSearch | null): UpdateInput {
  const out: UpdateInput = { id: report.id, version: report.version, name: cleanName(form.name), format: form.format }
  const storedPeriod = report.period
  const periodSame = storedPeriod !== null && (storedPeriod.kind === 'fixed' ? form.period === 'fixed' && storedPeriod.from === form.from && storedPeriod.to === form.to : form.period === storedPeriod.preset)
  if (!periodSame || form.useScreenFilters || !report.scope) {
    const base: ScopeFields = form.useScreenFilters && search ? searchToScopeFields(search) : report.scope
      ? { dateBasis: report.scope.dateBasis, currency: report.scope.currency, accountIds: report.scope.accountIds as string[] | null, category: report.scope.category, groupBy: report.scope.groupBy }
      : {}
    out.scope = { period: periodOf(form), ...(form.useScreenFilters && search ? {} : report.scope ? { timezone: report.scope.timezone } : {}), ...base }
  }
  if (form.scheduled) { out.schedule = scheduleOf(form); out.enabled = true } else if (report.schedule) out.schedule = null
  return out
}

export type RunView = { label: string; tone: 'gray' | 'brand' | 'success' | 'error' | 'warning'; detail: string | null; downloadUrl: string | null; fileName: string | null; open: boolean }

/** How a run reads: from the export's own status (the RPT03 vocabulary) or, for a refused run, its fixed reason. An export state this build does not know reads "not confirmed". */
export function runView(run: SavedReportRunDto): RunView {
  if (run.outcome === 'refused') return { label: 'Not run', tone: 'warning', detail: run.errorMessage ?? 'The reason is not confirmed.', downloadUrl: null, fileName: null, open: false }
  const exp = run.export
  if (!exp) return { label: 'Status not confirmed', tone: 'gray', detail: 'The file for this run could not be found.', downloadUrl: null, fileName: null, open: false }
  switch (exp.status) {
    case 'requested':
    case 'generating': return { label: 'Preparing', tone: 'brand', detail: null, downloadUrl: null, fileName: null, open: true }
    case 'ready': return { label: 'Ready', tone: 'success', detail: null, downloadUrl: exp.downloadUrl, fileName: exp.fileName, open: false }
    case 'failed': return { label: 'Failed', tone: 'error', detail: exp.errorMessage ?? 'The reason is not confirmed.', downloadUrl: null, fileName: null, open: false }
    case 'expired': return { label: 'Expired', tone: 'gray', detail: 'The file was removed after its retention period. Run the report again to get a new one.', downloadUrl: null, fileName: null, open: false }
    default: return { label: 'Status not confirmed', tone: 'gray', detail: null, downloadUrl: null, fileName: null, open: false }
  }
}
export const isOpenRun = (run: SavedReportRunDto | null | undefined): boolean => run !== null && run !== undefined && runView(run).open
