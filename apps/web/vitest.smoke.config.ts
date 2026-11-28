import { defineConfig } from 'vitest/config'
import { testEnv } from './test/test-env'

// Runs against the production build in .output (see the test:smoke script), using the test database.
export default defineConfig(({ mode }) => ({
  test: {
    include: ['test-smoke/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    env: testEnv(mode),
    testTimeout: 30000,
    hookTimeout: 30000,
  },
}))
