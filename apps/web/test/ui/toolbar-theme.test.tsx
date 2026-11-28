// @vitest-environment jsdom
import { act, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProductsToolbar, SEARCH_DEBOUNCE_MS } from '../../src/components/app/products-toolbar'
import { useTheme } from '../../src/components/app/use-theme'
import { THEME_KEY } from '../../src/lib/theme'
import './dom'
import { render } from '@testing-library/react'

describe('search debounce', () => {
  // shouldAdvanceTime: Testing Library's own async waits keep running; the debounce is advanced explicitly.
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }))
  afterEach(() => vi.useRealTimers())

  it('sends the typed text once after the pause, with replace, and not per keystroke', async () => {
    const user = userEvent.setup({ delay: null })
    const onChange = vi.fn()
    render(<ProductsToolbar search={{}} categories={[]} conditions={[]} onChange={onChange} onSort={() => {}} onClear={() => {}} breakpoint="lg" />)
    await user.type(screen.getByRole('searchbox'), 'brass')
    expect(onChange).not.toHaveBeenCalled()
    act(() => void vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS + 10))
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith({ q: 'brass' }, { replace: true })
  })

  it('Enter sends at once', async () => {
    const user = userEvent.setup({ delay: null })
    const onChange = vi.fn()
    render(<ProductsToolbar search={{}} categories={[]} conditions={[]} onChange={onChange} onSort={() => {}} onClear={() => {}} breakpoint="lg" />)
    await user.type(screen.getByRole('searchbox'), 'lamp{Enter}')
    expect(onChange).toHaveBeenCalledWith({ q: 'lamp' }, { replace: true })
  })
})

describe('filters disclosure', () => {
  it('below sm the selects sit behind a Filters disclosure', async () => {
    const user = userEvent.setup()
    render(<ProductsToolbar search={{ category: 'Homeware' }} categories={['Homeware']} conditions={[]} onChange={() => {}} onSort={() => {}} onClear={() => {}} breakpoint="base" />)
    expect(screen.queryByLabelText(/Category/)).toBeNull()
    const button = screen.getByRole('button', { name: /Filters and sort \(1 active\)/ })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    await user.click(button)
    expect(screen.getByLabelText(/Category/)).toBeTruthy()
    expect(button.getAttribute('aria-expanded')).toBe('true')
  })
})

describe('useTheme', () => {
  beforeEach(() => localStorage.clear())

  it('starts from the stored preference (same source as the boot script) and applies it at once', () => {
    localStorage.setItem(THEME_KEY, 'dark')
    const { result } = renderHook(() => useTheme())
    expect(result.current.preference).toBe('dark')
    expect(document.documentElement.classList.contains('dark-mode')).toBe(true)
  })

  it('follows a change made in another tab (storage event)', () => {
    const { result } = renderHook(() => useTheme())
    expect(result.current.preference).toBe('system')
    act(() => {
      localStorage.setItem(THEME_KEY, 'dark')
      window.dispatchEvent(new StorageEvent('storage', { key: THEME_KEY }))
    })
    expect(result.current.preference).toBe('dark')
  })

  it('still applies a choice when storage is blocked and reports it', () => {
    const { result } = renderHook(() => useTheme())
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    act(() => result.current.choose('dark'))
    spy.mockRestore()
    expect(result.current.preference).toBe('dark')
    expect(result.current.storageFailed).toBe(true)
    expect(document.documentElement.classList.contains('dark-mode')).toBe(true)
  })
})
