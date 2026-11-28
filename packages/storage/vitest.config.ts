import { defineConfig } from 'vitest/config'

// Real temp directories, no database, no network.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
})
