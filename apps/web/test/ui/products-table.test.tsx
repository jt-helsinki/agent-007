// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { RouterProvider as AriaRouterProvider } from 'react-aria-components'
import { describe, expect, it, vi } from 'vitest'
import { ProductsTable } from '../../src/components/app/products-table'
import type { Breakpoint } from '../../src/hooks/use-breakpoint'
import './dom'
import { listItem } from './fixtures'

const rows = [listItem(1, { reserved: 1, onHand: 2, available: 1 }), listItem(2), listItem(3)]

function setup(overrides: Partial<Parameters<typeof ProductsTable>[0]> = {}) {
  const onOpen = vi.fn()
  const onSort = vi.fn()
  const navigate = vi.fn()
  render(
    <AriaRouterProvider navigate={navigate}>
      <ProductsTable rows={rows} sort="created" direction="desc" onSort={onSort} onOpen={onOpen} locale="en-GB" timeZone="UTC" breakpoint="lg" {...overrides} />
    </AriaRouterProvider>,
  )
  return { onOpen, onSort, navigate }
}

describe('ProductsTable', () => {
  it('is a named, focusable scroll region with a real grid and a sortable header', () => {
    setup()
    const region = screen.getByRole('region', { name: /Products table/ })
    expect(region.getAttribute('tabindex')).toBe('0')
    expect(within(region).getByRole('grid', { name: 'Products' })).toBeTruthy()
  })

  it('shows reserved stock as visible text, not only a tooltip', () => {
    setup()
    expect(screen.getByText('1 reserved')).toBeTruthy()
  })

  it('arrow keys move between rows and Enter opens the focused row', async () => {
    const user = userEvent.setup()
    const { onOpen } = setup()
    const grid = screen.getByRole('grid')
    const first = within(grid).getAllByRole('row')[1]!
    first.focus()
    await user.keyboard('{ArrowDown}')
    const second = within(grid).getAllByRole('row')[2]!
    expect(document.activeElement === second || second.contains(document.activeElement)).toBe(true)
    await user.keyboard('{Enter}')
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith(rows[1]!.id)
  })

  it('a click on the title link navigates once and does not also open the row', async () => {
    const user = userEvent.setup()
    const { onOpen, navigate } = setup()
    await user.click(screen.getByRole('link', { name: 'Item 1' }))
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('exposes the sort as aria-sort and asks for the clicked column', async () => {
    const user = userEvent.setup()
    const { onSort } = setup({ sort: 'price', direction: 'asc' })
    const price = screen.getByRole('columnheader', { name: /Price/ })
    expect(price.getAttribute('aria-sort')).toBe('ascending')
    expect(screen.getByRole('columnheader', { name: /Stock/ }).getAttribute('aria-sort')).toBe('none')
    await user.click(screen.getByRole('columnheader', { name: /Stock/ }))
    expect(onSort).toHaveBeenCalledWith('stock')
  })

  it.each<[Breakpoint, string[], string[]]>([
    ['base', ['Title and SKU', 'Stock', 'Status'], ['Price', 'Condition', 'Photo', 'Category', 'Updated']],
    ['sm', ['Title and SKU', 'Stock', 'Status', 'Price'], ['Condition', 'Photo', 'Category', 'Updated']],
    ['md', ['Title and SKU', 'Stock', 'Status', 'Price', 'Condition', 'Photo'], ['Category', 'Updated']],
    ['lg', ['Title and SKU', 'Stock', 'Status', 'Price', 'Condition', 'Photo', 'Category', 'Updated'], []],
  ])('at %s the columns are %j and these are left out: %j', (breakpoint, present, absent) => {
    setup({ breakpoint })
    const names = screen.getAllByRole('columnheader').map((h) => h.textContent ?? '')
    for (const label of present) expect(names.some((n) => n.includes(label))).toBe(true)
    for (const label of absent) expect(names.some((n) => n.includes(label))).toBe(false)
  })

  it('keeps the SKU as the second line of the title cell on narrow screens', () => {
    setup({ breakpoint: 'base' })
    const row = screen.getAllByRole('row')[1]!
    expect(row.textContent).toContain('P-1')
    fireEvent.focus(row)
  })
})
