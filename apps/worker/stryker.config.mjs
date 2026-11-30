import { strykerConfig } from '../../stryker.base.mjs'

// The worker suite uses node:test, which has no Stryker runner plugin: the generic COMMAND runner runs `node --test` per mutant (no
// per-test coverage, so every mutant runs every test file named here, and there is no early exit). Run it MODULE BY MODULE:
//   MUTATE_SCOPE=src/telegram/updates.ts MUTATE_TESTS=test/telegram-updates.test.ts pnpm mutate:worker
// (docs/mutation-testing.md has the module to test-file map). Every worker test file calls prepareTestDatabase() itself (test-support/helpers.ts),
// so a runner only needs its own database NAME (and the database must EXIST: without it the helpers skip their tests silently; CI=1 turns that into a failure,
// and the loop script in docs/mutation-testing.md creates the per-runner databases first): with MUTATE_CONCURRENCY=n each runner's command sets MARKETPLACE_TEST_DB=<base>w<STRYKER_MUTATOR_WORKER>.
const scope = process.env.MUTATE_SCOPE ? process.env.MUTATE_SCOPE.split(',') : ['src/**/*.ts']
const tests = process.env.MUTATE_TESTS ?? 'test/*.test.ts'
const concurrency = process.env.MUTATE_CONCURRENCY ? Number(process.env.MUTATE_CONCURRENCY) : 1
const base = process.env.MARKETPLACE_TEST_DB || 'marketplace_test'
const perRunner = concurrency > 1 ? `MARKETPLACE_TEST_DB=${base}${base === 'marketplace_test' ? '_' : ''}w\${STRYKER_MUTATOR_WORKER:-0} ` : ''

export default strykerConfig({
  workspace: 'worker',
  runner: 'command',
  mutate: scope,
  exclude: ['src/index.ts'],
  concurrency: 1,
  extra: {
    concurrency,
    commandRunner: { command: `CI=1 ${perRunner}node --test --test-concurrency=1 ${tests}` },
    coverageAnalysis: 'off',
    timeoutMS: 120000,
    thresholds: { high: 90, low: 75, break: 90 },
  },
})
