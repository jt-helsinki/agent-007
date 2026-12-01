import { strykerConfig } from '../../stryker.base.mjs'

// Pure contract, no database or network: parallel sandboxes are safe. No baseline recorded yet (task M01 delivers the contract; the
// M02 mock and its contract suite are the natural place to run it and set `break`, docs/mutation-testing.md).
export default strykerConfig({
  workspace: 'integrations',
  mutate: ['src/**/*.ts'],
  exclude: [],
  thresholds: { high: 95, low: 85, break: null },
})
