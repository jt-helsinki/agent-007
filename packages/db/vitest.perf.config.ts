import { defineConfig } from 'vitest/config'
import { ownerTestUrl } from './test/test-env.ts'

// `pnpm perf` (task H05, docs/performance.md): the 10k product / 30k listing fixture on a dedicated test database. NOT part of `pnpm test`.
// The fixture is loaded ONCE (global setup) and shared; files run in name order, reads first, the file that writes (30-ingest) last.
export default defineConfig(({ mode }) => {
  const url = ownerTestUrl(mode)
  return {
    test: {
      include: ['perf/**/*.perf.ts'],
      globalSetup: ['perf/global-setup.ts'],
      env: url ? { DATABASE_URL: url } : {},
      testTimeout: 120_000,
      hookTimeout: 120_000,
      fileParallelism: false,
      sequence: { shuffle: false },
    },
  }
})
