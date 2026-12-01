import { defineConfig } from 'vitest/config'

// Pure rules: no database, no global setup, no environment.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
})
