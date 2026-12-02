// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { SalesToolbar } from '../../src/components/app/sales-toolbar'
import { axeViolations, byLabel, renderInRouter } from './dom'
import { fakeSalesApi, mixedSales, salesList, sale, sid } from './sales-fixtures'
import { renderSales } from './sales-dom'

const accounts = [
  { id: sid.acc(1), label: 'Harbour Market', providerKey: 'alpha', providerName: 'Alpha Market' },
  { id: sid.acc(2), label: 'Craft Corner', providerKey: 'beta', providerName: 'Beta Crafts' },
]

describe('sales toolbar', () => {
  it('offers the accounts, providers and states it was given, and writes each choice as a URL patch', async () => {
    const onChange = vi.fn()
    const { container } = await renderInRouter(<SalesToolbar search={{}} accounts={accounts} onChange={onChange} onClear={vi.fn()} breakpoint="lg" />)
    const user = userEvent.setup()
    expect(screen.getByRole('option', { name: 'Harbour Market' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Beta Crafts' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Manual sales' })).toBeTruthy()
    await user.selectOptions(byLabel('Account'), 'Craft Corner')
    expect(onChange).toHaveBeenLastCalledWith({ account: sid.acc(2) })
    await user.selectOptions(byLabel('Provider'), 'alpha')
    expect(onChange).toHaveBeenLastCalledWith({ provider: 'alpha' })
    await user.selectOptions(byLabel('Payment'), 'Partly refunded')
    expect(onChange).toHaveBeenLastCalledWith({ payment: 'partially_refunded' })
    await user.selectOptions(byLabel('Fulfilment'), 'Shipped')
    expect(onChange).toHaveBeenLastCalledWith({ fulfilment: 'shipped' })
    await user.selectOptions(byLabel('Match'), 'Unmatched')
    expect(onChange).toHaveBeenLastCalledWith({ match: 'unmatched' })
    await user.selectOptions(byLabel('Conflict'), 'Conflict open')
    expect(onChange).toHaveBeenLastCalledWith({ conflict: 'open' })
    await user.selectOptions(byLabel('Sort'), 'Order reference A to Z')
    expect(onChange).toHaveBeenLastCalledWith({ sort: 'order', dir: 'asc' })
    await user.selectOptions(byLabel('Payment'), 'Any payment state')
    expect(onChange).toHaveBeenLastCalledWith({ payment: undefined })
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })

  it('collapses the filters behind a button below sm and counts the active ones', async () => {
    await renderInRouter(<SalesToolbar search={{ payment: 'failed', match: 'unmatched' }} accounts={accounts} onChange={vi.fn()} onClear={vi.fn()} breakpoint="base" />)
    expect(screen.queryByLabelText(/^Account/)).toBeNull()
    const button = screen.getByRole('button', { name: 'Filters (2 active)' })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    await userEvent.setup().click(button)
    expect(byLabel('Account')).toBeTruthy()
  })

  it('searches after a pause, replacing the history entry, and offers Clear all filters', async () => {
    const onChange = vi.fn()
    const onClear = vi.fn()
    await renderInRouter(<SalesToolbar search={{ q: 'abc' }} accounts={accounts} onChange={onChange} onClear={onClear} breakpoint="lg" />)
    await userEvent.setup().type(screen.getByRole('searchbox', { name: /Search/ }), 'd')
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ q: 'abcd' }, { replace: true }), { timeout: 2000 })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clear all filters' }))
    expect(onClear).toHaveBeenCalled()
  })

  it('keeps a chosen account selectable even when it is no longer listed', async () => {
    await renderInRouter(<SalesToolbar search={{ account: '99999999-0000-4000-8000-000000000001' }} accounts={accounts} onChange={vi.fn()} onClear={vi.fn()} breakpoint="lg" />)
    expect(screen.getByRole('option', { name: 'An account that is no longer listed' })).toBeTruthy()
  })
})

describe('filters reach the server', () => {
  it('each filter is sent as exactly that filter, resets to page one, and the dates become an inclusive-to-exclusive range', async () => {
    const api = fakeSalesApi({ list: vi.fn(async () => salesList(mixedSales())) as never })
    await renderSales(api, { search: { page: 3 } })
    await screen.findByRole('grid', { name: 'Sales' })
    expect(api.list).toHaveBeenCalledWith(expect.objectContaining({ page: 3, pageSize: 25, sort: 'ordered', direction: 'desc' }))
    const user = userEvent.setup()
    await user.selectOptions(byLabel('Account'), 'Craft Corner')
    await waitFor(() => expect(api.list).toHaveBeenCalledWith(expect.objectContaining({ accountIds: [sid.acc(2)], page: 1 })))
    await user.selectOptions(byLabel('Payment'), 'Paid')
    await user.selectOptions(byLabel('Fulfilment'), 'Delivered')
    await user.selectOptions(byLabel('Match'), 'Unmatched')
    await user.selectOptions(byLabel('Conflict'), 'Conflict open')
    await waitFor(() => expect(api.list).toHaveBeenCalledWith(expect.objectContaining({ accountIds: [sid.acc(2)], paymentStates: ['paid'], fulfilmentStates: ['delivered'], match: 'unmatched', conflict: 'open' })))
    await user.type(byLabel('From'), '2026-11-01')
    await user.type(byLabel('To'), '2026-11-30')
    await waitFor(() => {
      const last = api.list.mock.calls.at(-1)![0] as { from?: string; to?: string }
      expect(Date.parse(last.to!) - Date.parse(last.from!)).toBeGreaterThanOrEqual(29 * 86_400_000)
      expect(Date.parse(last.to!) - Date.parse(last.from!)).toBeLessThanOrEqual(30 * 86_400_000 + 3_600_000)
    })
  })

  it('a search from the URL is sent, and a provider filter too', async () => {
    const api = fakeSalesApi({ list: vi.fn(async () => salesList([sale(1)])) as never })
    await renderSales(api, { search: { q: 'HM-1001', provider: 'manual' } })
    await screen.findByRole('grid', { name: 'Sales' })
    expect(api.list).toHaveBeenCalledWith(expect.objectContaining({ search: 'HM-1001', providerKeys: ['manual'] }))
  })
})
