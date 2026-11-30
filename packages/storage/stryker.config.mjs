import { strykerConfig } from '../../stryker.base.mjs'

// Real temp directories per test, no database: parallel sandboxes are safe. Baseline 92.0 (docs/mutation-testing.md); the break
// line sits just under it. The jSquash codecs did not need a larger timeout (the whole run takes about 80 s), so the base timeouts apply.
export default strykerConfig({
  workspace: 'storage',
  mutate: ['src/**/*.ts'],
  exclude: [],
  concurrency: 4,
  thresholds: { high: 95, low: 85, break: 91 },
})
