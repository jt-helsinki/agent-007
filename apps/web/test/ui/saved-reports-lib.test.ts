import { describe, expect, it } from 'vitest'
import { SCHEDULE_PROBLEM_CODES, SCOPE_PROBLEM_CODES } from '@marketplace/domain'
import { SAVED_REPORT_ERROR_STATUS } from '../../src/server/saved-reports.core'
import { isTransientError, SAVED_REPORT_ERROR_CODES, savedReportErrorText, scopeProblemText } from '../../src/lib/saved-report-messages'
import { emptyForm, filterSummary, formFromReport, isOpenRun, runView, savedToSearch, searchToScopeFields, toCreateInput, toUpdateInput, validateForm } from '../../src/lib/saved-reports'
import { presetRange, type PresetId } from '../../src/lib/reports'
import { relativePeriodRange, type RelativePeriod } from '@marketplace/domain'
import { exportDto, runDto, savedDto } from './saved-fixtures'

describe('messages', () => {
  it('every refusal code the server can answer has a sentence, and unknown codes never show the raw code', () => {
    for (const code of Object.keys(SAVED_REPORT_ERROR_STATUS)) expect(SAVED_REPORT_ERROR_CODES, code).toContain(code)
    for (const code of [...SCOPE_PROBLEM_CODES, ...SCHEDULE_PROBLEM_CODES]) expect(SAVED_REPORT_ERROR_CODES, code).toContain(code)
    expect(savedReportErrorText(new Error('something_new'))).toBe('Something went wrong. Try again.')
    expect(savedReportErrorText(new TypeError('fetch failed'))).toContain('Could not reach the server')
    expect(savedReportErrorText(new Error('constructor'))).toBe('Something went wrong. Try again.')
    expect(scopeProblemText('nope')).toBe('The reason is not confirmed.')
    expect(scopeProblemText(null)).toBe('The reason is not confirmed.')
  })
  it('only network, unexpected and busy failures are worth repeating unchanged', () => {
    expect(isTransientError(new Error('internal_error'))).toBe(true)
    expect(isTransientError(new Error('too_many_open'))).toBe(true)
    expect(isTransientError(new TypeError('x'))).toBe(true)
    expect(isTransientError(new Error('name_taken'))).toBe(false)
    expect(isTransientError(new Error('scope_unreadable'))).toBe(false)
  })
})

describe('periods agree with the screen presets', () => {
  it('the shared presets resolve to the same dates as the toolbar', () => {
    const shared: [PresetId, RelativePeriod][] = [['last30', 'last30'], ['last90', 'last90'], ['thisMonth', 'thisMonth'], ['lastMonth', 'lastMonth'], ['thisYear', 'thisYear'], ['lastYear', 'lastYear']]
    for (const today of ['2026-12-02', '2026-01-01', '2024-03-01', '2026-02-28']) for (const [screenId, savedId] of shared) expect(relativePeriodRange(savedId, today), `${savedId} on ${today}`).toEqual(presetRange(screenId, today))
  })
})

describe('filters', () => {
  it('maps screen filters to saved fields and back', () => {
    expect(searchToScopeFields({ basis: 'paid', cur: 'EUR', acct: 'a', cat: 'Lamps', group: 'month', tab: 'sales', from: '2026-01-01' })).toEqual({ dateBasis: 'paid', currency: 'EUR', accountIds: ['a'], category: 'Lamps', groupBy: 'month' })
    expect(searchToScopeFields({})).toEqual({})
    expect(savedToSearch(savedDto())).toEqual({ from: '2026-11-01', to: '2026-11-30' })
  })
  it('refuses to open what the screen cannot show faithfully', () => {
    expect(savedToSearch(savedDto({ resolved: null }))).toBeNull()
    expect(savedToSearch(savedDto({ scope: null }))).toBeNull()
    expect(savedToSearch(savedDto({ scope: { timezone: 'UTC', dateBasis: 'ordered', currency: null, accountIds: ['a', 'b'], category: null, groupBy: 'none' } }))).toBeNull()
  })
  it('says the filters in words, never blank', () => {
    expect(filterSummary({})).toBe('order date, every currency, all accounts')
    expect(filterSummary({ dateBasis: 'paid', currency: 'EUR', accountIds: ['a'], category: 'Lamps', groupBy: 'account' })).toBe('payment date, EUR only, 1 account, category Lamps, by account')
    expect(filterSummary({ accountIds: ['a', 'b'] })).toContain('2 accounts')
  })
})

describe('the save form', () => {
  const base = emptyForm('2026-05-01', '2026-05-31', 'Europe/Helsinki')
  it('validates name, dates and schedule parts', () => {
    expect(validateForm({ ...base, name: 'ok' })).toEqual({})
    expect(validateForm(base).name).toBeDefined()
    expect(validateForm({ ...base, name: 'x'.repeat(81) }).name).toContain('80')
    expect(validateForm({ ...base, name: 'x', from: '2026-02-30' }).from).toBeDefined()
    expect(validateForm({ ...base, name: 'x', to: 'nope' }).to).toBeDefined()
    expect(validateForm({ ...base, name: 'x', from: '2026-06-01', to: '2026-05-01' }).to).toContain('before')
    expect(validateForm({ ...base, name: 'x', period: 'lastMonth', from: '', to: '' })).toEqual({}) // dates do not matter for a relative period
    const sched = { ...base, name: 'x', scheduled: true }
    expect(validateForm({ ...sched, time: '25:00' }).time).toBeDefined()
    expect(validateForm({ ...sched, time: '' }).time).toBeDefined()
    expect(validateForm({ ...sched, cadence: 'weekly', weekday: '9' }).weekday).toBeDefined()
    expect(validateForm({ ...sched, cadence: 'monthly', dayOfMonth: '32' }).dayOfMonth).toBeDefined()
    expect(validateForm({ ...sched, cadence: 'monthly', dayOfMonth: '0' }).dayOfMonth).toBeDefined()
    expect(validateForm({ ...sched, cadence: 'daily', weekday: '9', dayOfMonth: '99' })).toEqual({}) // parts of other cadences are ignored
    expect(validateForm({ ...sched, timezone: '  ' }).timezone).toBeDefined()
  })
  it('builds the create input: cleaned name, the screen filters, only the parts of the chosen cadence', () => {
    const input = toCreateInput({ ...base, name: '  A   B ', scheduled: true, cadence: 'monthly', dayOfMonth: '31', time: '09:15', timezone: ' UTC ' }, { cur: 'EUR' }, ['sales.revenue'])
    expect(input).toEqual({ name: 'A B', format: 'xlsx', metricIds: ['sales.revenue'], scope: { period: { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' }, currency: 'EUR' }, schedule: { cadence: 'monthly', time: '09:15', timezone: 'UTC', dayOfMonth: 31 }, enabled: true })
    expect(toCreateInput({ ...base, name: 'n', period: 'last7' }, {}, []).scope.period).toEqual({ kind: 'relative', preset: 'last7' })
    expect(toCreateInput({ ...base, name: 'n' }, {}, [])).not.toHaveProperty('schedule')
  })
  it('loads a report into the form', () => {
    expect(formFromReport(savedDto(), 'UTC')).toMatchObject({ name: 'Monthly sales', period: 'lastMonth', scheduled: true, cadence: 'weekly', time: '08:30', weekday: '1', timezone: 'Europe/Helsinki' })
    expect(formFromReport(savedDto({ schedule: null, period: { kind: 'fixed', from: '2026-01-01', to: '2026-01-31' } }), 'UTC')).toMatchObject({ period: 'fixed', from: '2026-01-01', to: '2026-01-31', scheduled: false, timezone: 'Europe/Helsinki' })
  })
  it('builds the update input: scope only when the period or filters change, schedule replaced or removed', () => {
    const report = savedDto()
    const form = formFromReport(report, 'UTC')
    expect(toUpdateInput(form, report, null)).toEqual({ id: report.id, version: 3, name: 'Monthly sales', format: 'xlsx', schedule: { cadence: 'weekly', time: '08:30', timezone: 'Europe/Helsinki', weekday: 1 }, enabled: true })
    expect(toUpdateInput({ ...form, period: 'last30' }, report, null).scope).toEqual({ period: { kind: 'relative', preset: 'last30' }, timezone: 'Europe/Helsinki', dateBasis: 'ordered', currency: null, accountIds: null, category: null, groupBy: 'none' })
    expect(toUpdateInput({ ...form, scheduled: false }, report, null)).toMatchObject({ schedule: null })
    expect(toUpdateInput({ ...form, scheduled: false }, savedDto({ schedule: null }), null)).not.toHaveProperty('schedule')
    expect(toUpdateInput({ ...form, useScreenFilters: true }, report, { cur: 'USD' }).scope).toEqual({ period: { kind: 'relative', preset: 'lastMonth' }, currency: 'USD' })
    expect(toUpdateInput(form, savedDto({ scope: null, readable: false, period: null }), null).scope).toBeDefined() // an unreadable scope is replaced, not kept
  })
})

describe('how a run reads', () => {
  it('maps each export state and a refused run', () => {
    const view = (over: Parameters<typeof exportDto>[0]) => runView(runDto({ export: exportDto(over) }))
    expect(view({ status: 'requested' })).toMatchObject({ label: 'Preparing', open: true, downloadUrl: null })
    expect(view({ status: 'generating' }).open).toBe(true)
    expect(view({ status: 'ready' })).toMatchObject({ label: 'Ready', tone: 'success', downloadUrl: '/api/exports/30000000-0000-4000-8000-000000000001', open: false })
    expect(view({ status: 'failed', errorMessage: 'No.' })).toMatchObject({ label: 'Failed', tone: 'error', detail: 'No.' })
    expect(view({ status: 'failed', errorMessage: null })).toMatchObject({ detail: 'The reason is not confirmed.' })
    expect(view({ status: 'expired' })).toMatchObject({ label: 'Expired', downloadUrl: null })
    expect(view({ status: 'mystery' as never })).toMatchObject({ label: 'Status not confirmed' })
    expect(runView(runDto({ outcome: 'refused', errorCode: 'invalid_date', errorMessage: 'A date is not a real calendar date.', export: null }))).toMatchObject({ label: 'Not run', tone: 'warning', detail: 'A date is not a real calendar date.' })
    expect(runView(runDto({ export: null }))).toMatchObject({ label: 'Status not confirmed' })
    expect(isOpenRun(runDto({ export: exportDto({ status: 'requested' }) }))).toBe(true)
    expect(isOpenRun(null)).toBe(false)
  })
})
