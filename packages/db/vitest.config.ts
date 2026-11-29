import { defineConfig } from 'vitest/config'
import { ownerTestUrl } from './test/test-env.ts'

// Tests use the OWNER url (DATABASE_URL from apps/web/.env or the environment), pointed at the test database (MARKETPLACE_TEST_DB).
export default defineConfig(({ mode }) => {
  const url = ownerTestUrl(mode)
  return {
    test: {
      include: ['test/**/*.test.ts'],
      globalSetup: ['test/global-setup.ts'],
      // WORKER_ENABLE_TEST_TASKS switches on the system.sleep / system.fail_n_times test aids (never set in production).
      env: url ? { DATABASE_URL: url, WORKER_ENABLE_TEST_TASKS: '1' } : { WORKER_ENABLE_TEST_TASKS: '1' },
      testTimeout: 20000,
      fileParallelism: false, // test files share one database
    },
  }
})
