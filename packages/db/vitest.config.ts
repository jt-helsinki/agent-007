import { defineConfig } from 'vitest/config'
import { ownerTestUrl } from './test/test-env.ts'

// Tests use the OWNER url (DATABASE_URL from apps/web/.env or the environment), pointed at marketplace_test.
export default defineConfig(({ mode }) => {
  const url = ownerTestUrl(mode)
  return {
    test: {
      include: ['test/**/*.test.ts'],
      globalSetup: ['test/global-setup.ts'],
      env: url ? { DATABASE_URL: url } : {},
      testTimeout: 20000,
      fileParallelism: false, // test files share one database
    },
  }
})
