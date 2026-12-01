import { strykerConfig } from '../../stryker.base.mjs'

// Pure contract, no database or network: parallel sandboxes are safe. Baseline recorded with task M02 (docs/mutation-testing.md):
// 87.66 measured, `break` 87.
export default strykerConfig({
  workspace: 'integrations',
  mutate: ['src/**/*.ts'],
  // The suite's test bodies are test code (assertion texts and expectations); the broken-adapter tests, not mutation, are what prove them.
  // The suite's probe and index and the whole mock stay in.
  exclude: ['src/suite/tests.ts'],
  thresholds: { high: 95, low: 85, break: 87 },
})
