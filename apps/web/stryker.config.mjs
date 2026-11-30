import { strykerConfig } from '../../stryker.base.mjs'

// Real PostgreSQL plus jsdom UI tests. Server cores, server helpers and the pure `src/lib` helpers are mutated; components, hooks, routes,
// collections and the generated route tree are NOT (jsdom DOM tests are a poor mutation target: see docs/mutation-testing.md).
// Default concurrency 1; MUTATE_CONCURRENCY=n gives every runner its own database (test/test-env.ts) and its own MM_TEST_STORAGE_ROOT.
export default strykerConfig({
  workspace: 'web',
  mutate: ['src/server/**/*.ts', 'src/lib/**/*.ts'],
  exclude: ['src/routeTree.gen.ts', 'src/**/*.test.{ts,tsx}'],
  concurrency: 1,
  perWorkerDatabases: true,
  // Aggregate measured 88.01 (1761 of 2001 mutants; docs/mutation-testing.md, Web). The break is just under it.
  thresholds: { high: 90, low: 75, break: 87 },
  extra: { ignoreStatic: true },
})
