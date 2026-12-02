// @vitest-environment jsdom
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AppShell } from '../../src/components/app/app-shell'
import { axeViolations, renderInRouter } from './dom'

describe('navigation', () => {
  it('links Marketplace listings, Sales and Automation in the sidebar and in the mobile drawer, in order, and only built destinations', async () => {
    const { container } = await renderInRouter(<AppShell workspaceName="Shop" email="owner@example.test" onSignOut={vi.fn()}><h1>Page</h1></AppShell>)
    const nav = screen.getAllByRole('navigation', { name: 'Primary' })[0]!
    expect(within(nav).getAllByRole('link').map((a) => a.textContent)).toEqual(['Overview', 'Products', 'Listings', 'Sales', 'Reports', 'Automation', 'Settings'])
    expect(within(nav).getByRole('link', { name: 'Listings' }).getAttribute('href')).toBe('/listings')
    expect(within(nav).getByRole('link', { name: 'Sales' }).getAttribute('href')).toBe('/sales')
    expect(within(nav).getByRole('link', { name: 'Automation' }).getAttribute('href')).toBe('/automation')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open navigation' }))
    const drawer = await screen.findByRole('dialog', { name: 'Navigation' })
    expect(within(drawer).getByRole('link', { name: 'Listings' })).toBeTruthy()
    expect(within(drawer).getByRole('link', { name: 'Sales' })).toBeTruthy()
    expect(within(drawer).getByRole('link', { name: 'Reports' }).getAttribute('href')).toBe('/reports')
    // the drawer lists exactly the sidebar destinations, in the same order (a destination missing there is unreachable on a phone)
    expect(within(drawer).getAllByRole('link').map((a) => a.textContent)).toEqual(['Overview', 'Products', 'Listings', 'Sales', 'Reports', 'Automation', 'Settings'])
    expect(within(drawer).getByRole('link', { name: 'Automation' })).toBeTruthy()
    expect(await axeViolations(container, false)).toEqual([])
  })
})
