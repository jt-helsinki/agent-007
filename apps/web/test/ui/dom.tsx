// Shared helpers of the interactive UI tests (jsdom + Testing Library). Each test file starts with `// @vitest-environment jsdom`.
import { cleanup, render } from '@testing-library/react'
import { Outlet, RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router'
import axe from 'axe-core'
import type { ReactNode } from 'react'
import { RouterProvider as AriaRouterProvider } from 'react-aria-components'
import { afterEach, beforeAll, vi } from 'vitest'

beforeAll(() => {
  // jsdom has no layout engine: the few browser APIs the components use are stubbed with neutral values.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never
  Element.prototype.scrollIntoView ??= vi.fn()
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as never
})
afterEach(() => {
  cleanup()
  document.documentElement.classList.remove('dark-mode')
  localStorage.clear()
})

/** Renders `ui` as the page at `/` inside a memory router that also knows the destinations the screens link to. */
export async function renderInRouter(ui: ReactNode, { path = '/', navigate }: { path?: string; navigate?: (to: string) => void } = {}) {
  const root = createRootRoute({ component: Outlet })
  const page = (p: string, component: () => ReactNode) => createRoute({ getParentRoute: () => root, path: p, component })
  const tree = root.addChildren([
    page('/' as never, () => ui) as never,
    page('/products' as never, () => <h1>Products page</h1>) as never,
    page('/products/new' as never, () => <h1>New product page</h1>) as never,
    page('/products/\$id' as never, () => <h1>Product page</h1>) as never,
    page('/other' as never, () => <h1>Other page</h1>) as never,
  ])
  const router = createRouter({ routeTree: tree, history: createMemoryHistory({ initialEntries: [path] }) })
  await router.load()
  const result = render(
    <AriaRouterProvider navigate={(to) => navigate?.(String(to))}>
      <RouterProvider router={router} />
    </AriaRouterProvider>,
  )
  return { ...result, router }
}

/**
 * axe-core on a rendered container. Only `color-contrast` is switched off: jsdom has no layout or painted colours, so it cannot be computed
 * here (contrast is measured in a real browser, see the I05 report). `region` is off because a screen is rendered without the app shell's
 * landmarks (the shell has its own check in the browser run).
 */
export async function axeViolations(container: HTMLElement, dark = false): Promise<string[]> {
  document.documentElement.classList.toggle('dark-mode', dark)
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } })
  return results.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(' | ')})`)
}

import { screen } from '@testing-library/react'
// The label component renders a CSS-hidden required marker ("*") that jsdom (no CSS) counts as text: match the label name with an optional "*".
const labelPattern = (name: string) => new RegExp(`^${name}\\*?$`)
export const byLabel = (name: string) => screen.getByLabelText(labelPattern(name)) as HTMLInputElement
export const findByLabel = (name: string) => screen.findByLabelText(labelPattern(name)) as Promise<HTMLInputElement>
