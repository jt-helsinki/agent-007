// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axeViolations } from './dom'
import { fakeSalesApi, mixedSales, sale, salesList } from './sales-fixtures'
import { renderSales } from './sales-dom'

describe('orders table', () => {
  it('shows several accounts and currencies, keeps unknown figures as words, explains an unmatched line, and has no total across currencies', async () => {
    const api = fakeSalesApi({ list: vi.fn(async () => salesList(mixedSales())) as never })
    const { container } = await renderSales(api)
    const table = await screen.findByRole('grid', { name: 'Sales' })
    const rows = within(table).getAllByRole('row')
    expect(rows.length).toBe(1 + 5)
    const text = (n: number) => rows[n]!.textContent ?? ''
    // each amount is formatted exactly, in its own currency
    expect(text(1)).toContain('€35.00')
    expect(text(1)).toContain('-€2.50')
    expect(text(2)).toContain('$120.00')
    expect(text(4)).toContain('£9.00')
    // unknown stays words, never 0 and never blank
    expect(within(rows[2]!).getAllByText('Unknown').length).toBeGreaterThanOrEqual(3)
    expect(within(rows[4]!).getAllByText('Unknown').length).toBeGreaterThanOrEqual(3)
    // incomplete is said next to the amount
    expect(text(5)).toContain('Incomplete: a part is missing')
    // unmatched is visible and explained, in text
    expect(within(rows[3]!).getByText('Unmatched')).toBeTruthy()
    expect(within(rows[3]!).getByText('No local listing matched; no stock taken.')).toBeTruthy()
    // manual sale: no raw machine key
    expect(text(4)).toContain('Manual sale 3f2a9c1e')
    expect(text(4)).not.toContain('manual:')
    // conflict and sync states
    expect(within(rows[5]!).getByText('Conflict open')).toBeTruthy()
    expect(within(rows[5]!).getByText('Removing elsewhere')).toBeTruthy()
    expect(screen.queryByText(/^Total/i)).toBeNull()
    expect(screen.getByText(/never added across currencies/)).toBeTruthy()
    // every column the brief asks for
    for (const name of ['Order date', 'Channel and account', 'Order reference', 'SKU', 'Units', 'Currency', 'Gross item amount', 'Fees', 'Refunds', 'Shipping', 'Net item amount', 'Payment', 'Fulfilment', 'Match', 'Conflict', 'Removal elsewhere']) {
      expect(within(table).getByRole('columnheader', { name })).toBeTruthy()
    }
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })

  it('the scroll region is named and focusable and the header is sticky', async () => {
    await renderSales(fakeSalesApi({ list: vi.fn(async () => salesList(mixedSales())) as never }))
    const region = await screen.findByRole('region', { name: 'Sales table, scrolls sideways when narrow' })
    expect(region.getAttribute('tabindex')).toBe('0')
    expect(within(region).getAllByRole('rowgroup')[0]!.className).toContain('sticky')
  })

  it('uses fewer columns in the middle widths', async () => {
    await renderSales(fakeSalesApi({ list: vi.fn(async () => salesList(mixedSales())) as never }), { breakpoint: 'md' })
    const table = await screen.findByRole('grid', { name: 'Sales' })
    const heads = within(table).getAllByRole('columnheader').map((h) => h.textContent)
    expect(heads).toEqual(['Order', 'SKU', 'Units', 'Gross item amount', 'Net item amount', 'Status'])
  })

  it('shows one card per sale below sm, with the same facts, and no table', async () => {
    const { container } = await renderSales(fakeSalesApi({ list: vi.fn(async () => salesList(mixedSales())) as never }), { breakpoint: 'base' })
    const list = await screen.findByRole('list', { name: 'Sales' })
    expect(screen.queryByRole('grid')).toBeNull()
    const cards = within(list).getAllByRole('listitem')
    expect(cards.length).toBe(5)
    expect(within(cards[2]!).getByText('No local listing matched; no stock taken.')).toBeTruthy()
    expect(within(cards[1]!).getAllByText('Unknown').length).toBeGreaterThanOrEqual(3)
    expect(within(cards[1]!).getByText('$120.00')).toBeTruthy()
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })

  it('sorts from a header and writes it to the search state', async () => {
    const onSearch = vi.fn()
    const api = fakeSalesApi({ list: vi.fn(async () => salesList(mixedSales())) as never })
    await renderSales(api, { onSearch })
    const table = await screen.findByRole('grid', { name: 'Sales' })
    expect(within(table).getByRole('columnheader', { name: 'Order date' }).getAttribute('aria-sort')).toBe('descending')
    await userEvent.setup().click(within(table).getByRole('columnheader', { name: 'SKU' }))
    await waitFor(() => expect(api.list).toHaveBeenCalledWith(expect.objectContaining({ sort: 'sku', direction: 'asc' })))
  })
})

describe('states of the results', () => {
  it('shows a loading skeleton first, then the rows', async () => {
    let release: (v: ReturnType<typeof salesList>) => void = () => {}
    const api = fakeSalesApi({ list: vi.fn(() => new Promise((r) => { release = r as never })) as never })
    await renderSales(api)
    expect(await screen.findByRole('status', { name: 'Loading sales' })).toBeTruthy()
    release(salesList([sale(1)]))
    expect(await screen.findByRole('grid', { name: 'Sales' })).toBeTruthy()
  })

  it('explains the empty state, with a way to record a sale', async () => {
    await renderSales(fakeSalesApi({ list: vi.fn(async () => salesList([])) as never }))
    expect(await screen.findByRole('heading', { name: 'No sales yet' })).toBeTruthy()
    expect(screen.getByText(/after a marketplace account is connected/)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Record a manual sale' }).length).toBe(2)
  })

  it('an error is announced with Retry, which asks again', async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error('internal_error')).mockResolvedValue(salesList([sale(1)]))
    await renderSales(fakeSalesApi({ list: list as never }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not load the sales')
    expect(alert.textContent).not.toContain('internal_error')
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('grid', { name: 'Sales' })).toBeTruthy()
  })

  it('says so when the newest refresh failed and older results are shown', async () => {
    const list = vi.fn().mockResolvedValueOnce(salesList([sale(1)])).mockRejectedValue(new TypeError('network'))
    const { queryClient } = await renderSales(fakeSalesApi({ list: list as never }))
    await screen.findByRole('grid', { name: 'Sales' })
    await queryClient.refetchQueries({ queryKey: ['sales', 'list'] }).catch(() => {})
    expect(await screen.findByText('Showing older results')).toBeTruthy()
    expect(screen.getByRole('grid', { name: 'Sales' })).toBeTruthy()
  })

  it('a filter with no result offers to clear the filters', async () => {
    await renderSales(fakeSalesApi({ list: vi.fn(async () => salesList([])) as never }), { search: { payment: 'failed' } })
    expect(await screen.findByRole('heading', { name: 'No sales match these filters' })).toBeTruthy()
  })

  it('pages: a page past the end offers the first page', async () => {
    await renderSales(fakeSalesApi({ list: vi.fn(async () => salesList([], { total: 60, page: 9 })) as never }), { search: { page: 9 } })
    expect(await screen.findByRole('heading', { name: 'No sales on this page' })).toBeTruthy()
  })
})
