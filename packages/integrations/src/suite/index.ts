// @marketplace/integrations/suite (task M02): the reusable adapter contract suite. Every provider (the mock, a second mock, a real
// adapter against its sandbox) runs the same behavioural tests through its own harness:
//
//   import { describe, it } from 'vitest'
//   runAdapterContractSuite({ describe, it }, myHarness)
//
// The suite imports no test framework: it takes `describe` and `it` as parameters. Pure: no network, no timers, no environment.
import { buildContractTests } from './tests.ts'
import type { ContractHarness, ContractTest, TestApi } from './types.ts'

export * from './types.ts'
export { ContractFailure } from './probe.ts'

/** The tests the harness qualifies for (those that need an undeclared operation or an unlisted feature are left out). */
export const listContractTests = (harness: ContractHarness): ContractTest[] => buildContractTests(harness)

/** Registers the suite with the test framework. */
export function runAdapterContractSuite(api: TestApi, harness: ContractHarness): void {
  api.describe(`adapter contract: ${harness.name}`, () => {
    for (const test of buildContractTests(harness)) api.it(test.name, test.run)
  })
}

/** Runs the suite without a framework and returns one line per failed test (empty: the adapter conforms). Used to prove the suite fails on broken adapters. */
export async function checkAdapterBehaviour(harness: ContractHarness): Promise<string[]> {
  const failures: string[] = []
  for (const test of buildContractTests(harness)) {
    try {
      await test.run()
    } catch (thrown) {
      failures.push(`${test.name}: ${thrown instanceof Error ? thrown.message : String(thrown)}`)
    }
  }
  return failures
}
