import { defineConfig } from 'vitest/config'

// The eBay adapter against the in-process fake eBay API (src/fake): no database, no network, no environment.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
})
