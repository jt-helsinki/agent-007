// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { Route as LoginRoute } from '../../src/routes/login'
import { Route as SetupRoute } from '../../src/routes/setup'
import { axeViolations, renderInRouter } from './dom'

// The two pages outside the app shell. Their components are rendered from the route definitions (no server call happens on render).
const pages = { login: LoginRoute, setup: SetupRoute } as const

describe('login and setup pages: axe', () => {
  for (const [name, route] of Object.entries(pages)) {
    it(`${name} has no violations in light and dark`, async () => {
      const Page = route.options.component
      if (!Page) throw new Error(`${name} route has no component`)
      const { container } = await renderInRouter(<Page />)
      expect(container.querySelector('h1')).not.toBeNull()
      expect(await axeViolations(container, false)).toEqual([])
      expect(await axeViolations(container, true)).toEqual([])
    })
  }
})
