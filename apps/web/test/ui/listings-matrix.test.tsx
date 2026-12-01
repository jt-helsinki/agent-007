// @vitest-environment jsdom
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { CELL_STATES } from '@marketplace/domain'
import { STATE_DISPLAY } from '../../src/lib/listings'
import { axeViolations } from './dom'
import { activeCell, cell, column, fakeApi, flatOf, matrix, row, unpreparedCell } from './listing-fixtures'
import { renderScreen, serve } from './listing-dom'

const columns = [column(1, { displayName: 'Harbour Market', region: 'EU' }), column(2, { displayName: 'Craft Corner', environment: 'sandbox' }), column(3, { displayName: 'Old Shop', health: 'reauth_required', provider: { ...column(3).provider, known: false, name: null } })]
const rows = [
  row(1, [activeCell(1, 1), cell(1, 2, 'unknown', { observedState: 'unknown', lastObservedAt: null, quantity: { offered: 1, observed: null }, desiredDiffers: true, desiredState: 'inactive' }), unpreparedCell(1, 3)]),
  row(2, [
    cell(2, 1, 'failed', { lastError: 'rate_limited', operationState: 'failed', actions: [{ action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'validate', allowed: true, reasons: [] }, { action: 'approve', allowed: false, reasons: ['approval_current'] }, { action: 'publish', allowed: false, reasons: ['approval_stale'] }, { action: 'update', allowed: false, reasons: ['not_active'] }, { action: 'delist', allowed: false, reasons: ['not_active'] }, { action: 'retry', allowed: true, reasons: [], command: 'publish' }, { action: 'open', allowed: false, reasons: ['no_external_url'] }] }),
    activeCell(2, 2, { drift: true, priceOverridden: true, price: { minor: '4200', currency: 'EUR' }, desiredDiffers: true, desiredState: 'inactive', overriddenFields: ['price'] }),
    cell(2, 3, 'publishing', { lastIntent: { command: 'publish', status: 'in_progress', code: null, completedAt: null }, desiredDiffers: false }),
  ]),
  row(3, [cell(3, 1, 'draft'), cell(3, 2, 'delisted'), cell(3, 3, 'sold')]),
  row(4, [cell(4, 1, 'updating', { lastIntent: { command: 'update', status: 'uncertain', code: null, completedAt: null } }), cell(4, 2, 'delisting'), cell(4, 3, 'failed', { lastError: 'some_new_provider_code_9' })]),
]
const data = matrix(columns, rows)
const api = () => fakeApi({ matrix: serve(data) as never })

describe('listing matrix', () => {
  it('builds one column per account from the data, never from a fixed list', async () => {
    await renderScreen(api())
    const table = await screen.findByRole('table')
    const heads = within(table).getAllByRole('columnheader').map((h) => h.textContent)
    expect(heads[0]).toBe('Product')
    expect(heads.slice(1).map((h) => h?.split('Select all')[0])).toEqual([expect.stringContaining('Harbour Market'), expect.stringContaining('Craft Corner'), expect.stringContaining('Old Shop')])
    expect(table.textContent).not.toMatch(/eBay|Etsy/)
    expect(within(table).getByText('Provider 1, EU')).toBeTruthy()
    expect(within(table).getByText('Sandbox account')).toBeTruthy()
    expect(within(table).getByText('Needs reconnecting')).toBeTruthy()
    expect(within(table).getByText('Capabilities unknown')).toBeTruthy()
    expect(within(table).getAllByRole('row')).toHaveLength(1 + rows.length)
  })

  it('shows every state as text with its icon, and unknown as a warning that it may still be live', async () => {
    await renderScreen(api())
    const table = await screen.findByRole('table')
    for (const state of CELL_STATES) {
      if (state === 'not_listed') continue
      expect(within(table).getAllByText(STATE_DISPLAY[state].label, { selector: 'span' }).length, state).toBeGreaterThan(0)
    }
    expect(within(table).getAllByText('Not listed').length).toBeGreaterThan(0)
    expect(within(table).getByText(/Not confirmed with the marketplace. It may still be live./)).toBeTruthy()
    // text + icon on EVERY badge, never colour alone
    for (const state of CELL_STATES) {
      const badges = within(table).getAllByText(STATE_DISPLAY[state].label, { selector: 'span' })
      for (const badge of badges) expect(badge.querySelector('svg[aria-hidden="true"]'), `${state} badge has an icon`).not.toBeNull()
    }
  })

  it('shows desired state, drift, overridden price, quantity, last confirmation, link, approval and operation in progress', async () => {
    await renderScreen(api())
    const table = await screen.findByRole('table')
    expect(within(table).getAllByText('Wanted: not active').length).toBe(2)
    expect(within(table).getByText('Differs from marketplace')).toBeTruthy()
    expect(within(table).getByText('(overridden)')).toBeTruthy()
    expect(within(table).getByText('€42.00')).toBeTruthy()
    expect(within(table).getAllByText(/Offered 1, on marketplace not known/).length).toBe(1)
    expect(within(table).getAllByText('never').length).toBeGreaterThan(0)
    expect(within(table).getAllByText('Nov 30, 2026, 9:00 AM').length).toBeGreaterThan(0)
    expect(within(table).getByText('Publish in progress.')).toBeTruthy()
    expect(within(table).getByText(/Update being checked, the outcome is not known yet\./)).toBeTruthy()
    expect(within(table).getAllByText('Approved').length).toBeGreaterThan(0)
    const link = within(table).getAllByRole('link', { name: /Open on marketplace/ })[0]!
    expect(link.getAttribute('href')).toBe('https://market.example/item/1')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(link.getAttribute('target')).toBe('_blank')
  })

  it('shows the public sentence for an error code and never the raw code or text', async () => {
    await renderScreen(api())
    const table = await screen.findByRole('table')
    expect(within(table).getByText(/The marketplace asked us to slow down/)).toBeTruthy()
    expect(within(table).getByText(/does not recognise/)).toBeTruthy()
    expect(table.textContent).not.toContain('rate_limited')
    expect(table.textContent).not.toContain('some_new_provider_code_9')
  })

  it('lists the allowed actions in order, a blocked action disabled with its reason as visible text, and offers Prepare only where nothing is prepared', async () => {
    await renderScreen(api())
    const table = await screen.findByRole('table')
    const publish = within(table).getByRole('button', { name: /^Publish P-2 Candle holder 2 on Harbour Market/ }) as HTMLButtonElement
    expect(publish.disabled).toBe(true)
    expect(publish.getAttribute('aria-describedby')).toBeTruthy()
    expect(document.getElementById(publish.getAttribute('aria-describedby')!)!.textContent).toMatch(/Publish: The approval is out of date/)
    expect(within(table).getByRole('button', { name: /^Retry publish P-2/ })).toBeTruthy()
    const prepare = within(table).getAllByRole('button', { name: /^Prepare/ })
    expect(prepare).toHaveLength(1)
    expect(within(table).queryAllByRole('checkbox', { name: /Select P-1 .* on Old Shop/ })).toHaveLength(0)
    // Delist is offered exactly on the two active listings (a blocked "not active" one is left out: the badge already says why)
    const delists = within(table).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? '').filter((n) => /^Delist/.test(n))
    expect(delists).toEqual(['Delist P-1 Candle holder 1 on Harbour Market', 'Delist P-2 Candle holder 2 on Craft Corner'])
    const links = within(table).getAllByRole('link', { name: /Open on marketplace/ }).map((a) => a.getAttribute('href'))
    expect(links).toEqual(['https://market.example/item/1', 'https://market.example/item/1'])
  })

  it('does not render actions that are not built (sync now, reconcile)', async () => {
    const { container } = await renderScreen(api())
    await screen.findByRole('table')
    expect(container.textContent).not.toMatch(/sync now|reconcile/i)
  })

  it('has a bounded, named, focusable scroll region with a sticky product column', async () => {
    const { container } = await renderScreen(api())
    const region = await screen.findByRole('region', { name: /Listing matrix, scrolls sideways/ })
    expect(region.getAttribute('tabindex')).toBe('0')
    expect(region.className).toMatch(/max-h-/)
    expect(region.className).toMatch(/overflow-auto/)
    expect(container.querySelector('tbody th[scope="row"]')!.className).toMatch(/sticky/)
    // the keyboard reaches it (tab order, not just a tabindex attribute)
    const user = userEvent.setup()
    for (let i = 0; i < 60 && document.activeElement !== region; i++) await user.tab()
    expect(document.activeElement).toBe(region)
  })

  it('renders per-product cards listing each account below sm (no table, so no sideways scrolling at 360px)', async () => {
    const { container } = await renderScreen(api(), { breakpoint: 'base' })
    const cards = await screen.findAllByRole('article')
    expect(cards).toHaveLength(rows.length)
    expect(container.querySelector('table')).toBeNull()
    for (const name of ['Harbour Market', 'Craft Corner', 'Old Shop']) expect(within(cards[0]!).getAllByText(name).length).toBeGreaterThan(0)
    expect(container.querySelector('[class*="min-w-64"]')).toBeNull()
  })

  it('has no accessibility violations in light and dark, as a table and as cards', async () => {
    const { container } = await renderScreen(api())
    await screen.findByRole('table')
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })
  it('cards have no accessibility violations in light and dark', async () => {
    const { container } = await renderScreen(api(), { breakpoint: 'base' })
    await screen.findAllByRole('article')
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })
})

describe('flat list', () => {
  const items = rows.flatMap((r) => r.cells.map((c, i) => ({ product: r.product, account: columns[i]!, cell: c })))
  it('asks the server for one row per listing including turned-off accounts, and shows the account of each row', async () => {
    const a = fakeApi({ matrix: vi.fn(serve(data)) as never, flat: vi.fn(async () => flatOf(items.slice(0, 4))) as never })
    await renderScreen(a, { search: { view: 'flat', state: 'unknown' } })
    const table = await screen.findByRole('table')
    expect(within(table).getAllByRole('row')).toHaveLength(5)
    expect(within(table).getAllByText('Harbour Market').length).toBeGreaterThan(0)
    expect(a.flat).toHaveBeenCalledWith(expect.objectContaining({ includeDisabledAccounts: true, listingStates: ['unknown'], page: 1 }))
    expect(a.matrix.mock.calls.every(([input]) => (input as { pageSize: number }).pageSize === 1)).toBe(true)
  })
  it('is suggested by a notice when many accounts are enabled, and the notice switches the view', async () => {
    const many = matrix(columns, rows, { flatSuggested: true })
    const { change } = await renderScreen(fakeApi({ matrix: serve(many) as never }))
    await screen.findByRole('table')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Switch to the flat list' }))
    expect(change).toHaveBeenCalledWith({ view: 'flat' })
  })
  it('flat rows become cards below sm', async () => {
    const { container } = await renderScreen(fakeApi({ matrix: serve(data) as never, flat: (async () => flatOf(items.slice(0, 3))) as never }), { search: { view: 'flat' }, breakpoint: 'base' })
    expect((await screen.findAllByRole('article')).length).toBe(3)
    expect(container.querySelector('table')).toBeNull()
  })
  it('flat view passes axe in light and dark', async () => {
    const { container } = await renderScreen(fakeApi({ matrix: serve(data) as never, flat: (async () => flatOf(items)) as never }), { search: { view: 'flat' } })
    await screen.findByRole('table')
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })
})

describe('notices and states', () => {
  it('says live listings on turned-off accounts have no column', async () => {
    await renderScreen(fakeApi({ matrix: serve(matrix(columns, rows, { hiddenLiveListings: 2 })) as never }))
    expect(await screen.findByText('2 listings are on accounts that are turned off')).toBeTruthy()
  })
  it('loading shows a labelled skeleton', async () => {
    await renderScreen(fakeApi({ matrix: (() => new Promise(() => {})) as never }))
    expect(await screen.findByRole('status', { name: 'Loading marketplace listings' })).toBeTruthy()
  })
  it('empty: no account enabled, says accounts come later and links nowhere false', async () => {
    const { container } = await renderScreen(fakeApi({ matrix: serve(matrix([], [])) as never }))
    expect(await screen.findByText('No marketplace account is enabled yet')).toBeTruthy()
    expect(screen.getByText(/set up in a later step/)).toBeTruthy()
    expect(container.querySelectorAll('main a, a[href]').length).toBe(0)
    expect(await axeViolations(container, false)).toEqual([])
  })
  it('empty with filters offers Clear all filters', async () => {
    const { go } = await renderScreen(fakeApi({ matrix: serve(matrix(columns, [])) as never }), { search: { q: 'zzz' } })
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Clear all filters', hidden: false }))
    expect(go).toHaveBeenCalled()
  })
  it('error shows an alert with the public message and Retry', async () => {
    let fail = true
    const a = fakeApi({ matrix: (async (input: { pageSize?: number }) => { if (fail && input.pageSize !== 1) throw new Error('internal_error'); return serve(data)(input) }) as never })
    const { container } = await renderScreen(a)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Something went wrong on our side')
    expect(await axeViolations(container, false)).toEqual([])
    fail = false
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('table')).toBeTruthy()
  })
  it('keeps the old rows and says so when a refresh fails (stale)', async () => {
    let calls = 0
    const a = fakeApi({ matrix: (async (input: { pageSize?: number }) => { if (input.pageSize !== 1 && ++calls > 1) throw new Error('internal_error'); return serve(data)(input) }) as never })
    const { queryClient } = await renderScreen(a)
    await screen.findByRole('table')
    await queryClient.refetchQueries({ queryKey: ['listings', 'matrix'] })
    expect(await screen.findByText('Showing older results')).toBeTruthy()
    expect(screen.getByRole('table')).toBeTruthy()
  })
  it('paginates through the URL state', async () => {
    const paged = matrix(columns, rows, { total: 80, pageCount: 4, page: 2 })
    const { go } = await renderScreen(fakeApi({ matrix: serve(paged) as never }), { search: { page: 2 } })
    await screen.findByRole('table')
    expect(screen.getByText(/Products 26–50 of 80, page 2 of 4/)).toBeTruthy()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Next' }))
    expect(go).toHaveBeenCalledWith({ page: 3 })
  })
})
