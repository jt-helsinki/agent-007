import { describe, expect, it } from 'vitest'
import { assertAdapterContract, checkAdapterContract, ContractViolation, ok } from '../src/index.ts'
import { adapterFor, exampleAdapter, manifest, minimalManifest } from './fixtures.ts'

describe('assertAdapterContract', () => {
  it('passes the full and the minimal example adapter', async () => {
    expect(await checkAdapterContract(exampleAdapter())).toEqual([])
    await expect(assertAdapterContract(exampleAdapter())).resolves.toBeUndefined()
    await expect(assertAdapterContract(adapterFor(minimalManifest()))).resolves.toBeUndefined()
  })
  it('reports an invalid manifest', async () => {
    const problems = await checkAdapterContract(exampleAdapter({}, { ...manifest(), operations: ['listing.get'] }))
    expect(problems.join('\n')).toMatch(/manifest operations.*auth\.health/)
  })
  it('reports a declared operation without a method and an undeclared method', async () => {
    expect((await checkAdapterContract(exampleAdapter({ getOrder: undefined }))).join('\n')).toMatch(/orders\.get is declared but getOrder is not implemented/)
    const extra = { ...adapterFor(minimalManifest()), createListing: async () => ok({}) }
    const problems = (await checkAdapterContract(extra as never)).join('\n')
    expect(problems).toMatch(/createListing is implemented but listing\.create is not declared/)
  })
  it('throws ContractViolation with every problem', async () => {
    const bad = exampleAdapter({ getOrder: undefined, listOrders: undefined })
    await expect(assertAdapterContract(bad)).rejects.toBeInstanceOf(ContractViolation)
    await expect(assertAdapterContract(bad)).rejects.toThrow(/orders\.get is declared.*orders\.list is declared|orders\.list is declared.*orders\.get is declared|\(2\)/)
  })
})
