// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { ReportInput } from '../../src/server/reports-schemas'
import { axeViolations, byLabel, findByLabel } from './dom'
import { accountChoices, emptySellThrough, fakeReportsApi, harbour, inventoryMetrics, listingsMetrics, operationsMetrics, reportFor, rid, salesMetrics } from './report-fixtures'
import { renderReports } from './reports-dom'

const text = (el: HTMLElement) => el.textContent ?? ''
const metricsOf = (api: ReturnType<typeof fakeReportsApi>) => (api.report.mock.calls.at(-1)![0] as ReportInput).metrics
const state = () => document.querySelector('[data-report-state]')!.getAttribute('data-report-state')

describe('sales section', () => {
  it('runs the last 30 days in the workspace time zone for the sales metrics, and shows the as-of time, the period and every metric id and version', async () => {
    const api = fakeReportsApi()
    await renderReports(api)
    await screen.findByRole('heading', { name: 'Sales and net item revenue' })
    expect(api.report).toHaveBeenCalledTimes(1)
    expect(api.report).toHaveBeenCalledWith({ from: '2026-11-03', to: '2026-12-02', metrics: ['sales.revenue', 'sales.contribution', 'finance.fees_refunds'] })
    const strip = document.querySelector('[data-report-state]') as HTMLElement
    await waitFor(() => expect(text(strip)).toMatch(/As of/))
    expect(text(strip)).toMatch(/Dec 1, 2026/)
    expect(text(strip)).toMatch(/Europe\/Helsinki/)
    expect(text(strip)).toMatch(/Nov 3, 2026 to Dec 2, 2026, by order date/)
    expect(text(strip)).toContain('sales.revenue v1')
    const versions = [...document.querySelectorAll('[data-metric-version]')].map((e) => e.textContent)
    expect(versions).toEqual(expect.arrayContaining(['sales.revenue v1', 'sales.contribution v1', 'finance.fees_refunds v1']))
  })

  it('shows each currency in its own block and never a combined total', async () => {
    await renderReports(fakeReportsApi())
    await screen.findByRole('heading', { name: 'Sales and net item revenue', level: 2 }).catch(() => null)
    await waitFor(() => expect(document.querySelectorAll('[data-currency-block]').length).toBe(6))
    // three sections, each with one block per currency, in the same order
    expect([...document.querySelectorAll('[data-currency-block]')].map((e) => e.getAttribute('data-currency-block'))).toEqual(['EUR', 'USD', 'EUR', 'USD', 'EUR', 'USD'])
    expect(text(document.body)).toMatch(/never added together/)
    expect(screen.queryByText(/^Total/)).toBeNull()
    const eur = screen.getByRole('region', { name: 'Sales breakdown in EUR' })
    const usd = screen.getByRole('region', { name: 'Sales breakdown in USD' })
    expect(text(eur)).toContain('€200.00')
    expect(text(usd)).toContain('$120.00')
    expect(text(eur)).not.toContain('$')
  })

  it('says Unknown with its reason, Incomplete with what is missing, and never turns a missing figure into 0', async () => {
    await renderReports(fakeReportsApi())
    const usd = await screen.findByRole('region', { name: 'Sales breakdown in USD' })
    const unknowns = [...usd.querySelectorAll('[data-figure-status="unknown"]')]
    expect(unknowns.length).toBeGreaterThanOrEqual(4)
    for (const u of unknowns) {
      expect(text(u as HTMLElement)).toMatch(/^Unknown/)
      expect(text(u as HTMLElement)).toMatch(/Not recorded for/)
      expect(text(u as HTMLElement)).not.toMatch(/[0-9]+\.[0-9]{2}/)
    }
    const eur = screen.getByRole('region', { name: 'Sales breakdown in EUR' })
    expect(text(eur)).toMatch(/Incomplete: 2 of 4 lines missing or partly recorded/)
    expect(text(eur)).toMatch(/Incomplete: at least one part is missing/)
    // the fee rate is not available (not 0%) while fees are unrecorded
    const fees = screen.getByRole('region', { name: 'Fees and refunds in EUR' })
    expect(text(fees)).toMatch(/Not available/)
    expect(text(fees)).toContain('2.50%')
  })

  it('draws the chart as a list with every value written out, deductions marked, and no bar for an unknown part', async () => {
    await renderReports(fakeReportsApi())
    const fig = await screen.findByRole('figure', { name: 'From gross revenue to contribution in EUR' })
    const items = within(fig).getAllByRole('listitem')
    expect(items.length).toBe(7)
    expect(text(items[1]!)).toMatch(/Refunds \(deduction\)/)
    expect(text(items[1]!)).toContain('-€5.00')
    const fees = items.find((i) => /Marketplace fees/.test(text(i)))!
    expect(text(fees)).toMatch(/Unknown/)
    expect(fees.querySelector('[aria-hidden="true"] > span')).toBeNull()
    expect(text(items.find((i) => /Cost of goods sold/.test(text(i)))!)).toMatch(/\(deduction\).*\(incomplete\)/)
  })

  it('notes paid orders without a payment date when the basis is payment date', async () => {
    const api = fakeReportsApi({ report: vi.fn(async (input: ReportInput) => reportFor(input, { metrics: salesMetrics('none', 3) })) as never })
    await renderReports(api, { search: { basis: 'paid' } })
    expect(await screen.findByText(/3 paid orders have no payment date/)).toBeTruthy()
  })

  it('has an empty state that does not invent numbers', async () => {
    const api = fakeReportsApi({ report: vi.fn(async (input: ReportInput) => reportFor(input, { metrics: { 'sales.revenue': { stamp: salesMetrics()['sales.revenue']!.stamp, rows: [], excluded: { undatedOrders: 0 } }, 'sales.contribution': { stamp: salesMetrics()['sales.contribution']!.stamp, rows: [] }, 'finance.fees_refunds': { stamp: salesMetrics()['finance.fees_refunds']!.stamp, rows: [] } } as never })) as never })
    await renderReports(api)
    expect(await screen.findByText('No sales in this period')).toBeTruthy()
    expect(text(document.body)).toMatch(/Nothing is shown as zero/)
  })

  it('groups by account with a drilldown table and a link to the orders of that account and period', async () => {
    const api = fakeReportsApi()
    await renderReports(api, { search: { group: 'account' } })
    const table = await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
    expect(api.report).toHaveBeenCalledWith(expect.objectContaining({ groupBy: 'account' }))
    expect(text(table)).toContain('Harbour Market')
    expect(text(table)).toContain('Craft Corner')
    const link = within(table).getByRole('link', { name: 'View the orders of Harbour Market' })
    const url = new URL(link.getAttribute('href')!, 'http://x')
    expect(url.pathname).toBe('/sales')
    expect(url.searchParams.get('account')).toBe(rid.acc(1))
    expect(url.searchParams.get('from')).toBe('2026-11-03')
    expect(url.searchParams.get('to')).toBe('2026-12-02')
    expect(screen.getByRole('figure', { name: 'Net item revenue in EUR' })).toBeTruthy()
  })

  it('groups by month, clamping the drilldown dates to the period, and offers no link for the payment date basis', async () => {
    const api = fakeReportsApi()
    const { unmount } = await renderReports(api, { search: { group: 'month' } })
    const table = await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
    expect(text(table)).toContain('November 2026')
    const nov = new URL(within(table).getByRole('link', { name: 'View the orders of November 2026' }).getAttribute('href')!, 'http://x')
    expect([nov.searchParams.get('from'), nov.searchParams.get('to')]).toEqual(['2026-11-03', '2026-11-30'])
    const dec = new URL(within(table).getByRole('link', { name: 'View the orders of December 2026' }).getAttribute('href')!, 'http://x')
    expect([dec.searchParams.get('from'), dec.searchParams.get('to')]).toEqual(['2026-12-01', '2026-12-02'])
    unmount()
    await renderReports(fakeReportsApi(), { search: { group: 'month', basis: 'paid' } })
    const paid = await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
    expect(within(paid).queryByRole('link')).toBeNull()
  })

  it('does not hide the definition: the calculation text and exclusions are one click away', async () => {
    await renderReports(fakeReportsApi())
    await screen.findByRole('heading', { name: 'Contribution profit' })
    const details = [...document.querySelectorAll('details')].map((d) => text(d as HTMLElement))
    expect(details.some((d) => /cost recorded ON THE ORDER LINE at the time of the sale/i.test(d))).toBe(true)
    expect(details.every((d) => /not tax accounting/.test(d))).toBe(true)
  })
})

describe('filters', () => {
  it('runs the report only when asked, with the chosen filters, and writes them to the address state', async () => {
    const api = fakeReportsApi()
    const onSearch = vi.fn()
    await renderReports(api, { onSearch })
    await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
    const user = userEvent.setup()
    await user.selectOptions(byLabel('Currency'), 'USD')
    await user.selectOptions(byLabel('Date basis'), 'paid')
    await user.selectOptions(byLabel('Account'), rid.acc(2))
    await user.selectOptions(byLabel('Group sales'), 'month')
    await user.type(byLabel('Category'), 'Homeware')
    expect(api.report).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Run report' }))
    await waitFor(() => expect(api.report).toHaveBeenCalledTimes(2))
    expect(api.report).toHaveBeenLastCalledWith({ from: '2026-11-03', to: '2026-12-02', dateBasis: 'paid', currency: 'USD', accountIds: [rid.acc(2)], category: 'Homeware', groupBy: 'month', metrics: ['sales.revenue', 'sales.contribution', 'finance.fees_refunds'] })
    expect(onSearch).toHaveBeenLastCalledWith({ basis: 'paid', cur: 'USD', acct: rid.acc(2), group: 'month', cat: 'Homeware', from: '2026-11-03', to: '2026-12-02' })
  })

  it('lists the real accounts (not the manual pseudo account) and applies a period preset', async () => {
    const api = fakeReportsApi()
    await renderReports(api)
    const account = await findByLabel('Account')
    await waitFor(() => expect([...(account as unknown as HTMLSelectElement).options].map((o) => o.text)).toEqual(['All accounts', 'Harbour Market', 'Craft Corner']))
    const user = userEvent.setup()
    await user.selectOptions(byLabel('Period'), 'thisMonth')
    expect(byLabel('From').value).toBe('2026-12-01')
    expect(byLabel('To').value).toBe('2026-12-02')
    await user.click(screen.getByRole('button', { name: 'Run report' }))
    await waitFor(() => expect(api.report).toHaveBeenLastCalledWith(expect.objectContaining({ from: '2026-12-01', to: '2026-12-02' })))
  })

  it('refuses a start date after the end date with a sentence and sends nothing', async () => {
    const api = fakeReportsApi()
    await renderReports(api)
    await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
    const user = userEvent.setup()
    await user.clear(byLabel('From'))
    await user.type(byLabel('From'), '2026-12-20')
    await user.click(screen.getByRole('button', { name: 'Run report' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/start date is after the end date/)
    expect(api.report).toHaveBeenCalledTimes(1)
  })

  it('resets the filters', async () => {
    const onSearch = vi.fn()
    await renderReports(fakeReportsApi(), { search: { cur: 'USD', group: 'month' }, onSearch })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Reset filters' }))
    expect(onSearch).toHaveBeenLastCalledWith({})
  })

  it('collapses the filters behind a button on a narrow screen and says how many are active', async () => {
    await renderReports(fakeReportsApi(), { breakpoint: 'base', search: { cur: 'USD', group: 'month' } })
    const toggle = await screen.findByRole('button', { name: 'Filters (2 active)' })
    expect(screen.queryByLabelText('Currency')).toBeNull()
    await userEvent.setup().click(toggle)
    expect(byLabel('Currency').value).toBe('USD')
  })

  it('names the filters in the link that could not be read, runs without them, and lets the owner dismiss the notice', async () => {
    const api = fakeReportsApi()
    const onSearch = vi.fn()
    await renderReports(api, { search: { ignored: ['to', 'cur'] }, onSearch })
    const notice = await screen.findByText('Some filters in the link were not applied')
    expect(text(notice.closest('div')!.parentElement!)).toMatch(/without: end date, currency/)
    expect(api.report).toHaveBeenCalledWith(expect.not.objectContaining({ currency: expect.anything() }))
    await userEvent.setup().click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onSearch).toHaveBeenLastCalledWith({})
    await waitFor(() => expect(screen.queryByText('Some filters in the link were not applied')).toBeNull())
  })

  it('says which chosen filters a section does not use', async () => {
    await renderReports(fakeReportsApi(), { search: { tab: 'listings', cur: 'EUR', group: 'month' } })
    const note = await screen.findByText('Some filters do not apply to this section')
    expect(text(note.parentElement!)).toMatch(/the currency, the grouping/)
  })
})

describe('failures are shown, never swallowed', () => {
  it('shows a failed first run with its sentence and Try again, which runs it again', async () => {
    const report = vi.fn().mockRejectedValueOnce(new Error('internal_error')).mockImplementation(async (input: ReportInput) => reportFor(input))
    const api = fakeReportsApi({ report: report as never })
    await renderReports(api)
    const alert = await screen.findByRole('alert')
    expect(text(alert)).toMatch(/Could not run the report/)
    expect(text(alert)).toMatch(/Something went wrong on our side/)
    await waitFor(() => expect(state()).toBe('error'))
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Try again' }))
    await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
    expect(report).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(state()).toBe('ready'))
  })

  it('tells a lost connection from a server failure, and shows no server text', async () => {
    const api = fakeReportsApi({ report: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) as never })
    await renderReports(api)
    expect(text(await screen.findByRole('alert'))).toMatch(/Could not reach the server/)
    expect(text(document.body)).not.toMatch(/Failed to fetch/)
  })

  it('shows a refused scope as unusable filters with a way back, not a retry that would repeat it', async () => {
    const onSearch = vi.fn()
    const api = fakeReportsApi({ report: vi.fn().mockRejectedValue(new Error('range_too_long')) as never })
    await renderReports(api, { search: { cur: 'USD' }, onSearch })
    const alert = await screen.findByRole('alert')
    expect(text(alert)).toMatch(/These filters cannot be used/)
    expect(text(alert)).toMatch(/longer than about ten years/)
    expect(within(alert).queryByRole('button', { name: 'Try again' })).toBeNull()
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Reset filters' }))
    expect(onSearch).toHaveBeenLastCalledWith({})
  })

  it('keeps the older numbers visible with a warning when a refresh fails, and recovers on Try again', async () => {
    const report = vi.fn().mockImplementationOnce(async (input: ReportInput) => reportFor(input)).mockRejectedValueOnce(new Error('internal_error')).mockImplementation(async (input: ReportInput) => reportFor(input))
    await renderReports(fakeReportsApi({ report: report as never }))
    await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    const warning = await screen.findByText('Showing the last report; the refresh failed')
    expect(text(warning.parentElement!)).toMatch(/Something went wrong on our side/)
    expect(text(warning.parentElement!)).toMatch(/as of Dec 1, 2026/)
    expect(screen.getByRole('region', { name: 'Sales breakdown in EUR' })).toBeTruthy()
    expect(state()).toBe('stale')
    await user.click(within(warning.parentElement!).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText('Showing the last report; the refresh failed')).toBeNull())
    expect(state()).toBe('ready')
  })

  it('says so when the account list cannot be loaded, offers Try again, and still runs the report', async () => {
    const accounts = vi.fn().mockRejectedValueOnce(new Error('internal_error')).mockImplementation(async () => accountChoices())
    const api = fakeReportsApi({ accounts: accounts as never })
    await renderReports(api)
    const notice = await screen.findByText('The account list could not be loaded')
    await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
    await userEvent.setup().click(within(notice.parentElement!).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText('The account list could not be loaded')).toBeNull())
    expect(accounts).toHaveBeenCalledTimes(2)
  })

  it('shows a loading state that is announced while the report runs', async () => {
    let release: (v: unknown) => void = () => {}
    const api = fakeReportsApi({ report: vi.fn(() => new Promise((r) => { release = r })) as never })
    await renderReports(api)
    expect(await screen.findByRole('status', { name: 'Running the report' })).toBeTruthy()
    expect(state()).toBe('loading')
    await act(async () => release(reportFor({ from: '2026-11-03', to: '2026-12-02', metrics: ['sales.revenue', 'sales.contribution', 'finance.fees_refunds'] })))
    await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
  })
})

describe('inventory section', () => {
  it('runs the inventory metrics, notes that stock is as of now whatever the period, counts unknown cost and does not value it at zero', async () => {
    const api = fakeReportsApi()
    await renderReports(api, { search: { tab: 'inventory' } })
    await screen.findByRole('heading', { name: 'Inventory valuation' })
    expect(metricsOf(api)).toEqual(['inventory.valuation', 'inventory.age', 'inventory.sell_through'])
    expect(document.querySelectorAll('[data-snapshot-note]').length).toBe(2)
    expect(text(document.querySelector('[data-snapshot-note]') as HTMLElement)).toMatch(/Stock now, as of Dec 1, 2026/)
    const stats = within(screen.getByLabelText('Inventory value in EUR')).getByText('Cost not recorded').closest('div')!
    expect(text(stats)).toContain('1 products, 2 units')
    expect(text(screen.getByLabelText('Inventory value in EUR'))).toMatch(/Incomplete: 1 of 6 products missing/)
    expect(text(document.body)).toContain('20.83%')
    expect(screen.getByRole('figure', { name: 'Units on hand by age in EUR' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Inventory age in EUR' })).toBeTruthy()
  })

  it('says sell-through is not available (not 0%) when nothing was on hand', async () => {
    const api = fakeReportsApi({ report: vi.fn(async (input: ReportInput) => reportFor(input, { metrics: emptySellThrough() })) as never })
    await renderReports(api, { search: { tab: 'inventory' } })
    const group = await screen.findByRole('group', { name: 'Sell-through' }).catch(() => document.querySelector('dl[aria-label="Sell-through"]') as HTMLElement)
    expect(text(group)).toMatch(/Not available/)
    expect(text(group)).toMatch(/nothing is on hand|nothing was on hand/i)
    expect(text(group)).not.toMatch(/0\.00%|^0%/)
  })

  it('shows empty stock without inventing a value', async () => {
    const m = inventoryMetrics()
    const api = fakeReportsApi({ report: vi.fn(async (input: ReportInput) => reportFor(input, { metrics: { ...m, 'inventory.valuation': { ...m['inventory.valuation']!, rows: [] }, 'inventory.age': { ...m['inventory.age']!, rows: [] } } as never })) as never })
    await renderReports(api, { search: { tab: 'inventory' } })
    expect(await screen.findByText('No stock to value')).toBeTruthy()
    expect(screen.getByText('No stock, so no ages.')).toBeTruthy()
  })
})

describe('listings and automation sections', () => {
  it('shows coverage per account as text and a table, with a rate that is not available for an account with nothing eligible', async () => {
    const m = listingsMetrics()
    const row = (m['listings.coverage']!.rows[0]!)
    const api = fakeReportsApi({ report: vi.fn(async (input: ReportInput) => reportFor(input, { metrics: { 'listings.coverage': { ...m['listings.coverage']!, rows: [{ ...row, accounts: [{ ...row.accounts[0]!, eligible: 0, live: 0, pending: 0, none: 0, coverage: null }, row.accounts[1]!] }] } } as never })) as never })
    await renderReports(api, { search: { tab: 'listings' } })
    const list = await screen.findByRole('list', { name: 'Coverage by account' })
    expect(text(within(list).getAllByRole('listitem')[0]!)).toMatch(/Not available.*No product is eligible/)
    expect(text(within(list).getAllByRole('listitem')[1]!)).toMatch(/0 live, 0 waiting to go live, 0 not live, 6 no listing, of 6 products/)
    expect(screen.getByRole('region', { name: 'Listing coverage by account' })).toBeTruthy()
    expect(metricsOf(api)).toEqual(['listings.coverage'])
  })

  it('has an empty state when no marketplace account is connected', async () => {
    const api = fakeReportsApi({ report: vi.fn(async (input: ReportInput) => reportFor(input, { metrics: listingsMetrics(0) })) as never })
    await renderReports(api, { search: { tab: 'listings' } })
    expect(await screen.findByText('No connected marketplace account')).toBeTruthy()
  })

  it('shows tasks and AI generations with fixed wording, unknown values as not confirmed, and the AI cost as incomplete while a cost is missing', async () => {
    await renderReports(fakeReportsApi(), { search: { tab: 'operations' } })
    await screen.findByRole('heading', { name: 'Automation and AI cost' })
    expect(screen.getByRole('figure', { name: 'Tasks by status' })).toBeTruthy()
    expect(text(document.body)).toContain('Status not confirmed')
    expect(text(document.body)).toContain('Task not recognised')
    expect(text(document.body)).not.toMatch(/brand_new_status|some\.future_task/)
    const cost = document.querySelector('[data-ai-cost]') as HTMLElement
    expect(text(cost)).toContain('0.012345 EUR')
    expect(text(cost)).toMatch(/Incomplete: 1 succeeded generation has no recorded cost/)
  })

  it('says Unknown, not zero, when a succeeded generation has no recorded cost and nothing else is recorded', async () => {
    const api = fakeReportsApi({ report: vi.fn(async (input: ReportInput) => reportFor(input, { metrics: operationsMetrics({ cost: false, unknownCost: 2 }) })) as never })
    await renderReports(api, { search: { tab: 'operations' } })
    await screen.findByRole('heading', { name: 'Automation and AI cost' })
    const cost = document.querySelector('[data-ai-cost]') as HTMLElement
    expect(text(cost)).toMatch(/Unknown\. 2 succeeded generations have no recorded cost/)
  })

  it('switching the section runs only that section and writes it to the address state', async () => {
    const api = fakeReportsApi()
    const onSearch = vi.fn()
    await renderReports(api, { onSearch })
    await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Listings' }))
    await screen.findByRole('heading', { name: 'Listing coverage' })
    expect(metricsOf(api)).toEqual(['listings.coverage'])
    expect(onSearch).toHaveBeenLastCalledWith({ tab: 'listings' })
  })
})

describe('accessibility (axe, light and dark)', () => {
  const scenarios: [string, () => ReturnType<typeof fakeReportsApi>, Parameters<typeof renderReports>[1], string][] = [
    ['sales (two currencies, unknown and incomplete figures)', () => fakeReportsApi(), {}, 'Sales breakdown in EUR'],
    ['sales grouped by account', () => fakeReportsApi(), { search: { group: 'account' } }, 'Sales breakdown in EUR'],
    ['inventory', () => fakeReportsApi(), { search: { tab: 'inventory' } }, 'Inventory age in EUR'],
    ['listings', () => fakeReportsApi(), { search: { tab: 'listings' } }, 'Listing coverage by account'],
    ['automation', () => fakeReportsApi(), { search: { tab: 'operations' } }, 'Tasks by type'],
    ['narrow, filters open', () => fakeReportsApi(), { breakpoint: 'base' as const, search: { cur: 'EUR' } }, 'Sales breakdown in EUR'],
  ]
  for (const dark of [false, true]) {
    for (const [name, api, options, ready] of scenarios) {
      it(`${name}, ${dark ? 'dark' : 'light'}`, async () => {
        const view = await renderReports(api(), options)
        await screen.findByRole('region', { name: ready })
        if (options?.breakpoint === 'base') await userEvent.setup().click(screen.getByRole('button', { name: /Filters/ }))
        expect(await axeViolations(view.container, dark)).toEqual([])
      })
    }
    it(`failed run and stale warning, ${dark ? 'dark' : 'light'}`, async () => {
      const report = vi.fn().mockImplementationOnce(async (i: ReportInput) => reportFor(i)).mockRejectedValue(new Error('internal_error'))
      const view = await renderReports(fakeReportsApi({ report: report as never }))
      await screen.findByRole('region', { name: 'Sales breakdown in EUR' })
      await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh' }))
      await screen.findByText('Showing the last report; the refresh failed')
      expect(await axeViolations(view.container, dark)).toEqual([])
    })
    it(`first run failed, ${dark ? 'dark' : 'light'}`, async () => {
      const view = await renderReports(fakeReportsApi({ report: vi.fn().mockRejectedValue(new Error('range_reversed')) as never }), { search: { ignored: ['to'] } })
      await screen.findByText('These filters cannot be used')
      expect(await axeViolations(view.container, dark)).toEqual([])
    })
  }
  void harbour
})
