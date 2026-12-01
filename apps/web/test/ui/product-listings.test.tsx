// @vitest-environment jsdom
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ProductListingsPanel } from '../../src/components/app/product-listings-panel'
import { ProductDetailView } from '../../src/components/screens/product-detail-view'
import { axeViolations, renderInRouter } from './dom'
import { activeCell, cell, column, fakeApi, matrix, row, unpreparedCell } from './listing-fixtures'
import { renderWithProvider } from './listing-dom'
import { product } from './fixtures'

const columns = [column(1, { displayName: 'Harbour Market' }), column(2, { displayName: 'Craft Corner' })]
const mine = { id: '00000000-0000-4000-8000-000000000001', sku: 'P-1', title: 'Brass holder', originalTitle: 'Brass holder' }
const myRow = () => row(1, [activeCell(1, 1), unpreparedCell(1, 2)])

describe('product page: Marketplace listings tab', () => {
  it('finds this product by its SKU, shows one block per account with the shared cell, and opens the same commands', async () => {
    const api = fakeApi({
      matrix: vi.fn(async () => matrix(columns, [row(2, [activeCell(2, 1), activeCell(2, 2)]), myRow()])) as never,
      preview: vi.fn(async () => ({ results: [] })) as never,
    })
    const { container } = await renderWithProvider(<ProductListingsPanel product={mine} />, api)
    const accounts = await screen.findByRole('list', { name: 'Accounts' })
    expect(api.matrix).toHaveBeenCalledWith({ search: 'P-1', archived: 'include', sort: 'sku', pageSize: 50, page: 1 })
    expect(accounts.children).toHaveLength(2)
    expect(within(accounts).getByText('Harbour Market')).toBeTruthy()
    expect(within(accounts).getByText('Craft Corner')).toBeTruthy()
    expect(within(accounts).getAllByText('Active')).toHaveLength(1)
    expect(within(accounts).getByRole('button', { name: /^Prepare P-1 Brass holder on Craft Corner/ })).toBeTruthy()
    expect(container.textContent).not.toMatch(/P-2/)
    await userEvent.setup().click(within(accounts).getByRole('button', { name: /^Delist P-1 Brass holder on Harbour Market/ }))
    expect(await screen.findByRole('dialog', { name: 'Delist this listing' })).toBeTruthy()
    expect(await axeViolations(document.body, false)).toEqual([])
    expect(await axeViolations(document.body, true)).toEqual([])
  })

  it('looks on further pages when the SKU is a prefix of many others (bounded)', async () => {
    const matrixFn = vi.fn(async (input: { page?: number }) => (input.page === 2 ? matrix(columns, [myRow()], { pageCount: 2, page: 2 }) : matrix(columns, [row(2, [activeCell(2, 1), activeCell(2, 2)])], { pageCount: 2, page: 1 })))
    await renderWithProvider(<ProductListingsPanel product={mine} />, fakeApi({ matrix: matrixFn as never }))
    expect(await screen.findByRole('list', { name: 'Accounts' })).toBeTruthy()
    expect(matrixFn).toHaveBeenCalledTimes(2)
  })

  it('no enabled account: says so and links nowhere', async () => {
    const { container } = await renderWithProvider(<ProductListingsPanel product={mine} />, fakeApi({ matrix: (async () => matrix([], [])) as never }))
    expect(await screen.findByText('No marketplace account is enabled yet')).toBeTruthy()
    expect(container.querySelectorAll('a').length).toBe(0)
    expect(await axeViolations(container, false)).toEqual([])
  })

  it('a product that is not in the matrix says so instead of showing someone else\'s cells', async () => {
    await renderWithProvider(<ProductListingsPanel product={mine} />, fakeApi({ matrix: (async () => matrix(columns, [row(2, [activeCell(2, 1), activeCell(2, 2)])])) as never }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/not found in the listing matrix/)
  })

  it('loading is labelled; an error has Retry', async () => {
    const pending = fakeApi({ matrix: (() => new Promise(() => {})) as never })
    const first = await renderWithProvider(<ProductListingsPanel product={mine} />, pending)
    expect(await screen.findByRole('status', { name: 'Loading marketplace listings' })).toBeTruthy()
    first.unmount()
    let fail = true
    const api = fakeApi({ matrix: (async () => { if (fail) throw new Error('internal_error'); return matrix(columns, [myRow()]) }) as never })
    await renderWithProvider(<ProductListingsPanel product={mine} />, api)
    const alert = await screen.findByRole('alert')
    fail = false
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('list', { name: 'Accounts' })).toBeTruthy()
  })

  it('a turned-off account with live listings is mentioned', async () => {
    await renderWithProvider(<ProductListingsPanel product={mine} />, fakeApi({ matrix: (async () => matrix(columns, [myRow()], { hiddenLiveListings: 1 })) as never }))
    expect(await screen.findByText('Some listings are on accounts that are turned off')).toBeTruthy()
  })
})

describe('product detail frame', () => {
  it('has a Marketplace listings tab that selects with Enter and shows its panel', async () => {
    const onTab = vi.fn()
    await renderInRouter(<ProductDetailView product={product()} timeZone="UTC" back={null} tab="listings" onTab={onTab} photos={null} editor={null} ai={null} history={null} listings={<p>listings panel</p>} />)
    expect(screen.getByRole('tab', { name: 'Marketplace listings' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('listings panel')).toBeTruthy()
    screen.getByRole('tab', { name: 'Overview' }).focus()
    await userEvent.setup().keyboard('{ArrowRight}{ArrowRight}{Enter}')
    expect(onTab).toHaveBeenCalledWith('listings')
  })
})

describe('cell is reused unchanged by the tab', () => {
  it('shows a failed cell with its sentence here too', async () => {
    const failed = cell(1, 1, 'failed', { lastError: 'auth_expired' })
    await renderWithProvider(<ProductListingsPanel product={mine} />, fakeApi({ matrix: (async () => matrix(columns, [row(1, [failed, unpreparedCell(1, 2)])])) as never }))
    expect(await screen.findByText(/sign-in expired/)).toBeTruthy()
  })
})
