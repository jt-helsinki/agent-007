import { describe, expect, it } from 'vitest'
import { METRIC_IDS } from '@marketplace/domain'
import { REPORT_ERRORS, groupText, dateBasisText, generationStatusText, jobStatusText, reportErrorText, isScopeRefusal } from '../../src/lib/report-messages'
import {
  TAB_METRICS, addDays, amountText, barWidths, compactReportSearch, figureView, ignoredByTab, ignoredFilterNames, matchingPreset, microsText, monthLabel, parseReportSearch, presetRange, ratioPercent,
  searchToReportInput, todayIn,
} from '../../src/lib/reports'

const ACC = '10000000-0000-4000-8000-000000000001'

describe('the address', () => {
  it('keeps what it can read and NAMES what it cannot, instead of dropping it quietly', () => {
    const s = parseReportSearch({ tab: 'inventory', from: '2026-11-01', to: 'yesterday', cur: 'eur', acct: 'nope', group: 'month', mystery: '1', basis: 'paid', cat: '  ' })
    expect(s).toEqual({ tab: 'inventory', from: '2026-11-01', group: 'month', basis: 'paid', ignored: ['to', 'cur', 'acct', 'mystery', 'cat'] })
    expect(ignoredFilterNames(s)).toEqual(['end date', 'currency', 'account', 'an unknown option', 'category'])
  })
  it('has no `ignored` when everything fits, treats a number as text and an empty value as absent', () => {
    expect(parseReportSearch({ from: '2026-11-01', cat: '', acct: ACC })).toEqual({ from: '2026-11-01', acct: ACC })
    expect(parseReportSearch({ cat: 5 })).toEqual({ cat: '5' })
  })
  it('never writes the ignored list or a default back to the address', () => {
    expect(compactReportSearch({ tab: 'sales', basis: 'ordered', group: 'none', ignored: ['to'], from: '2026-11-01' })).toEqual({ from: '2026-11-01' })
    expect(compactReportSearch({ tab: 'listings', basis: 'paid' })).toEqual({ tab: 'listings', basis: 'paid' })
  })
})

describe('dates and the request', () => {
  it('uses the workspace calendar day, not the browser or UTC day', () => {
    expect(todayIn('Europe/Helsinki', new Date('2026-12-01T23:30:00Z'))).toBe('2026-12-02')
    expect(todayIn('America/Los_Angeles', new Date('2026-12-02T03:00:00Z'))).toBe('2026-12-01')
    expect(todayIn('Not/AZone', new Date('2026-12-01T23:30:00Z'))).toBe('2026-12-01')
  })
  it('adds days across month and year ends', () => {
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
  })
  it('defaults to the last 30 days (today included) and asks only for the metrics of the section', () => {
    expect(searchToReportInput({}, '2026-12-02')).toEqual({ from: '2026-11-03', to: '2026-12-02', metrics: [...TAB_METRICS.sales] })
    expect(searchToReportInput({ to: '2026-06-30' }, '2026-12-02')).toMatchObject({ from: '2026-06-01', to: '2026-06-30' })
    expect(searchToReportInput({ tab: 'listings', acct: ACC, cur: 'USD', cat: 'Homeware', basis: 'paid', group: 'account' }, '2026-12-02')).toEqual({
      from: '2026-11-03', to: '2026-12-02', dateBasis: 'paid', currency: 'USD', accountIds: [ACC], category: 'Homeware', groupBy: 'account', metrics: ['listings.coverage'],
    })
  })
  it('covers every metric of the catalog exactly once across the sections', () => {
    expect(Object.values(TAB_METRICS).flat().sort()).toEqual([...METRIC_IDS].sort())
  })
  it('presets: last month in January, this and last year, and the matching one is found', () => {
    expect(presetRange('lastMonth', '2026-01-15')).toEqual({ from: '2025-12-01', to: '2025-12-31' })
    expect(presetRange('lastMonth', '2026-03-10')).toEqual({ from: '2026-02-01', to: '2026-02-28' })
    expect(presetRange('thisMonth', '2026-12-02')).toEqual({ from: '2026-12-01', to: '2026-12-02' })
    expect(presetRange('lastYear', '2026-12-02')).toEqual({ from: '2025-01-01', to: '2025-12-31' })
    expect(presetRange('last90', '2026-12-02')).toEqual({ from: '2026-09-04', to: '2026-12-02' })
    expect(matchingPreset('2026-11-03', '2026-12-02', '2026-12-02')).toBe('last30')
    expect(matchingPreset('2026-11-04', '2026-12-02', '2026-12-02')).toBe('')
  })
})

describe('which filters a section ignores (from the catalog)', () => {
  it('says a chosen filter does nothing where no metric of the section honours it', () => {
    expect(ignoredByTab('listings', { cur: 'EUR', basis: 'paid', group: 'month', acct: ACC, cat: 'x' })).toEqual(['the date basis', 'the currency', 'the grouping'])
    expect(ignoredByTab('inventory', { acct: ACC, group: 'account' })).toEqual(['the account', 'the grouping'])
    expect(ignoredByTab('sales', { cur: 'EUR', acct: ACC, group: 'month', basis: 'paid', from: '2026-01-01' })).toEqual([])
    expect(ignoredByTab('listings', { from: '2026-01-01' })).toEqual(['the period'])
    expect(ignoredByTab('operations', {})).toEqual([])
  })
})

describe('figures: unknown is never zero', () => {
  const counts = (o: Partial<Record<'known' | 'estimated' | 'incomplete' | 'unknown', number>>) => ({ known: 0, estimated: 0, incomplete: 0, unknown: 0, ...o })
  it('shows a known amount exactly, with no note', () => {
    expect(figureView({ status: 'known', amountMinor: '123456789012345678901', currency: 'EUR', counts: counts({ known: 2 }) }, 'orders', 'en-US')).toMatchObject({ unknown: false, note: '', status: 'known' })
    expect(amountText({ minor: '1234', currency: 'EUR' }, 'en-US')).toBe('€12.34')
    expect(amountText({ minor: '-500', currency: 'USD' }, 'en-US')).toBe('-$5.00')
  })
  it('says Unknown, with the reason and the count, for an unrecorded figure', () => {
    const v = figureView({ status: 'unknown', amountMinor: null, currency: 'EUR', counts: counts({ unknown: 3 }) }, 'orders')
    expect(v).toMatchObject({ text: 'Unknown', unknown: true, note: 'Not recorded for any of the 3 orders.' })
    expect(figureView({ status: 'unknown', amountMinor: null, currency: 'EUR', counts: counts({ unknown: 1 }) }, 'lines').note).toBe('Not recorded for this order line.')
    expect(figureView({ status: 'known', amountMinor: null, currency: 'EUR', counts: counts({ known: 1 }) }, 'orders').text).toBe('Unknown')
  })
  it('keeps the recorded amount for an incomplete or estimated figure and says what is missing', () => {
    const inc = figureView({ status: 'incomplete', amountMinor: '4000', currency: 'EUR', counts: counts({ known: 2, unknown: 2 }) }, 'lines', 'en-US')
    expect(inc.text).toBe('€40.00')
    expect(inc.note).toBe('Incomplete: 2 of 4 lines missing or partly recorded. The amount is only what is recorded.')
    expect(figureView({ status: 'estimated', amountMinor: '100', currency: 'EUR', counts: counts({ estimated: 1 }) }, 'orders').note).toMatch(/^Estimated/)
  })
  it('reads a status this build does not know as not confirmed', () => {
    const v = figureView({ status: 'shiny_new', amountMinor: '100', currency: 'EUR', counts: counts({ known: 1 }) }, 'orders', 'en-US')
    expect(v).toMatchObject({ unknown: true, note: 'Not confirmed' })
    expect(figureView({ status: '__proto__', amountMinor: null, currency: 'EUR', counts: counts({}) }, 'orders').note).toBe('Not confirmed')
  })
  it('shows a currency without an exponent as the stored amount plus its code, never converted', () => {
    expect(amountText({ minor: '1500', currency: 'XYZ' })).toBe('1500 XYZ (smallest units)')
    expect(amountText(null)).toBe('—')
  })
})

describe('ratios, micros and chart widths are exact', () => {
  it('turns a 4 place ratio into a percentage by string arithmetic', () => {
    expect(ratioPercent('0.1250')).toBe('12.50%')
    expect(ratioPercent('1.0000')).toBe('100.00%')
    expect(ratioPercent('0.0003')).toBe('0.03%')
    expect(ratioPercent('-0.0500')).toBe('-5.00%')
    expect(ratioPercent(null)).toBeNull()
    expect(ratioPercent('12')).toBeNull()
  })
  it('writes micros without rounding and says Unknown for none', () => {
    expect(microsText('12345', 'EUR')).toBe('0.012345 EUR')
    expect(microsText('1500000', 'EUR')).toBe('1.50 EUR')
    expect(microsText('123456789012345678', 'EUR')).toBe('123456789012.345678 EUR')
    expect(microsText(null, 'EUR')).toBe('Unknown')
  })
  it('scales bars to the largest absolute value, gives an unknown value NO bar and a zero a zero bar', () => {
    expect(barWidths(['100', '-50', null, '0'])).toEqual([100, 50, null, 0])
    expect(barWidths(['0', '0'])).toEqual([0, 0])
    expect(barWidths(['9007199254740993123', '4503599627370496562'])).toEqual([100, 50])
    expect(barWidths([null])).toEqual([null])
  })
  it('labels a month bucket', () => {
    expect(monthLabel('2026-05', 'en')).toBe('May 2026')
    expect(monthLabel('weird')).toBe('weird')
  })
})

describe('sentences', () => {
  it('has a sentence for every scope refusal, and refusals are told apart from a failure', () => {
    for (const code of ['invalid_timezone', 'invalid_date', 'range_reversed', 'range_too_long', 'invalid_date_basis', 'invalid_currency', 'invalid_account', 'invalid_group', 'invalid_category', 'invalid_input', 'not_found']) expect(REPORT_ERRORS[code], code).toBeTruthy()
    expect(reportErrorText(new Error('range_reversed'))).toMatch(/start date is after/)
    expect(isScopeRefusal(new Error('range_reversed'))).toBe(true)
    expect(isScopeRefusal(new Error('not_found'))).toBe(false)
    expect(isScopeRefusal(new Error('internal_error'))).toBe(false)
  })
  it('falls back to the app-wide sentences and never shows server text', () => {
    expect(reportErrorText(new Error('internal_error'))).toBe('Something went wrong on our side. Try again in a moment.')
    expect(reportErrorText(new TypeError('Failed to fetch'))).toMatch(/Could not reach the server/)
    expect(reportErrorText(new Error('select * from secret'))).toBe('Something went wrong. Try again.')
    expect(reportErrorText(new Error('constructor'))).toBe('Something went wrong. Try again.')
  })
  it('reads an unknown status as not confirmed', () => {
    expect(jobStatusText('succeeded')).toBe('Done')
    expect(jobStatusText('brand_new')).toBe('Status not confirmed')
    expect(jobStatusText('constructor')).toBe('Status not confirmed')
    expect(generationStatusText('pending')).toBe('Waiting or running')
    expect(generationStatusText('x')).toBe('Status not confirmed')
    expect(dateBasisText('paid')).toBe('Payment date')
    expect(dateBasisText('z')).toBe('Basis not confirmed')
    expect(groupText('month')).toBe('By month')
    expect(groupText('z')).toBe('Grouping not confirmed')
  })
})
