// @vitest-environment jsdom
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ProductDetailView } from '../../src/components/screens/product-detail-view'
import { axeViolations, renderInRouter } from './dom'
import { product } from './fixtures'

const view = (over: Partial<Parameters<typeof ProductDetailView>[0]> = {}) => (
  <ProductDetailView product={product()} timeZone="UTC" back={<a href="/products">Products</a>} tab="overview" onTab={vi.fn()} photos={null} editor={<p>editor</p>} ai={<p>ai panel</p>} history={<p>history</p>} {...over} />
)

describe('product page tabs with the AI tab', () => {
  it('shows the number of fields to review on the tab (no extra block on the page) and says it in words', async () => {
    const { container } = await renderInRouter(view({ aiBadge: 5 }))
    const tab = screen.getByRole('tab', { name: /AI suggestions.*5 fields to review/ })
    expect(tab).toBeTruthy()
    expect(container.querySelector('[role="tablist"]')!.children).toHaveLength(4)
    expect(screen.queryByText(/ready to review/)).toBeNull()
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })
  it('no badge when there is nothing to review', async () => {
    await renderInRouter(view({ aiBadge: 0 }))
    expect(screen.getByRole('tab', { name: 'AI suggestions' })).toBeTruthy()
  })
  it('arrow keys only MOVE focus between tabs; Enter or Space selects (manual activation, so arrowing past a tab with an unsaved draft never opens the discard dialog)', async () => {
    const onTab = vi.fn()
    await renderInRouter(view({ onTab }))
    const user = userEvent.setup()
    screen.getByRole('tab', { name: 'Overview' }).focus()
    await user.keyboard('{ArrowRight}')
    expect(onTab).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'AI suggestions' }))
    await user.keyboard('{Enter}')
    expect(onTab).toHaveBeenCalledWith('ai')
  })
})
