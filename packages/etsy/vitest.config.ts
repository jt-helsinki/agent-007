import { defineConfig } from 'vitest/config'

// The Etsy adapter against the in-process fake Etsy API (src/fake): no database, no network, no environment.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
})
