import { strykerConfig } from '../../stryker.base.mjs'

// Real PostgreSQL. Every Stryker test runner process gets its own database (see packages/db/test/test-env.ts and
// docs/mutation-testing.md), so parallel sandboxes never share one. Migrations, the schema's generated SQL and the
// test-only helper stay out of the mutated set.
export default strykerConfig({
  workspace: 'db',
  mutate: ['src/**/*.ts'],
  exclude: ['src/testing.ts', 'src/migrate.ts', 'src/drop-test-db.ts', 'src/schema/**'],
  concurrency: 1, // safe default; MUTATE_CONCURRENCY=n switches to one database per runner (docs/mutation-testing.md)
  perWorkerDatabases: true,
  // Baseline 94.6 over the 18 files listed in docs/mutation-testing.md (ai-suggestions.ts is included since phase 3: test/ai-suggestions-boundaries.test.ts). The break
  // line sits just under it, with slack for the 30 or so mutants that time out under load.
  thresholds: { high: 95, low: 85, break: 93 },
  // Module-level constants (static mutants) would each re-run the whole suite (about 30 s): 232 of them are about half the run time.
  extra: { ignoreStatic: true },
})
