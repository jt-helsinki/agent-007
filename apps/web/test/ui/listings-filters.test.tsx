// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ListingsToolbar } from '../../src/components/app/listings-toolbar'
import { ListingsScreen } from '../../src/components/screens/listings-view'
import { withListingFilters, type ListingsSearch } from '../../src/lib/listings'
import { axeViolations, byLabel, renderInRouter } from './dom'
import { activeCell, column, fakeApi, matrix, row } from './listing-fixtures'
import { renderWithProvider, serve } from './listing-dom'

const accounts = [column(1, { displayName: 'Harbour Market', providerKey: 'alpha', provider: { ...column(1).provider, name: 'Alpha Market' } }), column(2, { displayName: 'Craft Corner', providerKey: 'beta', provider: { ...column(2).provider, name: 'Beta Crafts' } })]

describe('listings toolbar', () => {
  it('offers the accounts and providers it was given and writes each choice as a URL patch', async () => {
    const onChange = vi.fn()
    const { container } = await renderInRouter(<ListingsToolbar search={{}} accounts={accounts} onChange={onChange} onClear={vi.fn()} breakpoint="lg" />)
    const user = userEvent.setup()
    expect(screen.getByRole('option', { name: 'Harbour Market' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Beta Crafts' })).toBeTruthy()
    await user.selectOptions(byLabel('Account'), 'Craft Corner')
    expect(onChange).toHaveBeenLastCalledWith({ account: accounts[1]!.id })
    await user.selectOptions(byLabel('Provider'), 'alpha')
    expect(onChange).toHaveBeenLastCalledWith({ provider: 'alpha' })
    await user.selectOptions(byLabel('Product state'), 'LISTED')
    expect(onChange).toHaveBeenLastCalledWith({ status: 'LISTED' })
    await user.selectOptions(byLabel('Listing state'), 'Unknown')
    expect(onChange).toHaveBeenLastCalledWith({ state: 'unknown' })
    await user.selectOptions(byLabel('Drift'), 'drifted')
    expect(onChange).toHaveBeenLastCalledWith({ drift: 'drifted' })
    await user.selectOptions(byLabel('Listing state'), 'Any listing state')
    expect(onChange).toHaveBeenLastCalledWith({ state: undefined })
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })

  it('every listing state is a choice, including unknown and failed', async () => {
    await renderInRouter(<ListingsToolbar search={{}} accounts={accounts} onChange={vi.fn()} onClear={vi.fn()} breakpoint="lg" />)
    const labels = [...(byLabel('Listing state') as unknown as HTMLSelectElement).options].map((o) => o.text)
    expect(labels).toEqual(['Any listing state', 'Not listed', 'Draft', 'Publishing', 'Active', 'Updating', 'Delisting', 'Delisted', 'Sold', 'Failed', 'Unknown'])
  })

  it('searches after a pause, replacing the history entry', async () => {
    const onChange = vi.fn()
    await renderInRouter(<ListingsToolbar search={{}} accounts={accounts} onChange={onChange} onClear={vi.fn()} breakpoint="lg" />)
    expect(screen.queryByRole('button', { name: 'Clear all filters' })).toBeNull()
    await userEvent.setup().type(screen.getByRole('searchbox', { name: /Search/ }), 'brass')
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ q: 'brass' }, { replace: true }), { timeout: 2000 })
  })

  it('shows Clear all filters when a filter is set', async () => {
    const onClear = vi.fn()
    await renderInRouter(<ListingsToolbar search={{ state: 'failed' }} accounts={accounts} onChange={vi.fn()} onClear={onClear} breakpoint="lg" />)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clear all filters' }))
    expect(onClear).toHaveBeenCalled()
  })

  it('collapses the selects behind a Filters button below sm', async () => {
    await renderInRouter(<ListingsToolbar search={{ state: 'failed', drift: 'drifted' }} accounts={accounts} onChange={vi.fn()} onClear={vi.fn()} breakpoint="base" />)
    expect(screen.queryByLabelText(/^Account/)).toBeNull()
    const button = screen.getByRole('button', { name: 'Filters (2 active)' })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    await userEvent.setup().click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(byLabel('Account')).toBeTruthy()
  })

  it('keeps a chosen account selectable even when it is no longer enabled', async () => {
    await renderInRouter(<ListingsToolbar search={{ account: '99999999-0000-4000-8000-000000000001' }} accounts={accounts} onChange={vi.fn()} onClear={vi.fn()} breakpoint="lg" />)
    expect(screen.getByRole('option', { name: 'An account that is not enabled' })).toBeTruthy()
  })
})

describe('filters reach the server', () => {
  function Harness({ api }: { api: ReturnType<typeof fakeApi> }) {
    const [search, setSearch] = useState<ListingsSearch>({})
    return <ListingsScreen search={search} go={(next) => setSearch(next)} change={(patch) => setSearch((s) => withListingFilters(s, patch))} breakpoint="lg" />
  }
  it('changing a filter asks the server for exactly that filter and resets to page one', async () => {
    const data = matrix(accounts, [row(1, [activeCell(1, 1), activeCell(1, 2)])])
    const api = fakeApi({ matrix: vi.fn(serve(data)) as never })
    await renderWithProvider(<Harness api={api} />, api)
    await screen.findByRole('table')
    await userEvent.setup().selectOptions(byLabel('Listing state'), 'Failed')
    await waitFor(() => expect(api.matrix).toHaveBeenCalledWith(expect.objectContaining({ listingStates: ['failed'], page: 1, pageSize: 25 })))
    await userEvent.setup().selectOptions(byLabel('Drift'), 'drifted')
    await waitFor(() => expect(api.matrix).toHaveBeenCalledWith(expect.objectContaining({ listingStates: ['failed'], drift: 'drifted' })))
  })
})
