import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

// The site is private (Clerk sign-in), so crawlers are asked to index nothing. Vite serves apps/web/public as-is: GET /robots.txt.
it('robots.txt disallows every crawler from every path', () => {
  expect(readFileSync('public/robots.txt', 'utf8')).toBe('User-agent: *\nDisallow: /\n')
})
