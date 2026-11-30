import { strykerConfig } from '../../stryker.base.mjs'

// Pure rules, no database: parallel sandboxes are safe. src/testing.ts is test support (a seeded generator), not a rule.
export default strykerConfig({
  workspace: 'domain',
  mutate: ['src/**/*.ts'],
  exclude: ['src/testing.ts'],
  // Baseline 99.24 (docs/mutation-testing.md); the break line sits just under it (a few survivors of slack) so a regression fails the run.
  thresholds: { high: 99, low: 95, break: 99 },
})
