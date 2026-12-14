import { defineConfig } from 'vitest/config'
import { testEnv } from './test/test-env'

// Scoped config for mutation testing the Clerk gate only (task H12, docs/mutation-testing.md): the two test files written for src/server/session-user.ts and
// src/server/clerk-identity.ts, with the same setup as vitest.config.ts. Use:
//   MUTATE_VITEST_CONFIG=vitest.gate.config.ts pnpm mutate:web --mutate src/server/session-user.ts,src/server/clerk-identity.ts
// (The full web suite cannot start inside Stryker's sandbox today: some older tests read files by relative paths.)
export default defineConfig(({ mode }) => ({
  resolve: { tsconfigPaths: true },
  test: {
    include: ['test/session-user.test.ts', 'test/clerk-identity.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/clerk-session-setup.ts'],
    env: testEnv(mode),
    testTimeout: 15000,
    fileParallelism: false,
  },
}))
