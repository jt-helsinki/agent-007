import { defineConfig } from 'vitest/config'
import { testEnv } from './test/test-env'

// A separate config on purpose: Vitest must not load the Start + Nitro plugins from vite.config.ts.
export default defineConfig(({ mode }) => ({
  resolve: { tsconfigPaths: true },
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/clerk-session-setup.ts'],
    env: testEnv(mode),
    testTimeout: 15000,
    fileParallelism: false, // test files share one database and truncate the auth tables
  },
}))
