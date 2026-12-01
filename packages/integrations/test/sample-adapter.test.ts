import { describe, expect, it } from 'vitest'
import { callOperation, createAdapterRegistry } from '../src/index.ts'
import { runAdapterContractSuite, checkAdapterBehaviour } from '../src/suite/index.ts'
import { createSampleAdapter, sampleContext, sampleDraft, SAMPLE_MANIFEST } from '../examples/sample-adapter.ts'

// The harness of the sample: three lines of wiring, exactly as docs/writing-an-adapter.md shows.
let counter = 0
const harness = { name: 'sample_shop', manifest: SAMPLE_MANIFEST, features: [] as const, create: () => ({ adapter: createSampleAdapter(), ctx: sampleContext(), validDraft: () => sampleDraft((counter += 1)) }) }

runAdapterContractSuite({ describe, it }, harness)

describe('the sample adapter of the guide', () => {
  it('passes the contract suite without failures', async () => {
    expect(await checkAdapterBehaviour(harness)).toEqual([])
  })
  it('registers next to the others and refuses what it does not declare', async () => {
    const registry = createAdapterRegistry([createSampleAdapter()])
    expect(registry.keys()).toEqual(['sample_shop'])
    const adapter = registry.get('sample_shop')
    if (!adapter) throw new Error('registered')
    const refused = await callOperation(adapter, 'listing.end', sampleContext(), { idempotencyKey: 'k'.repeat(16), ref: { listingId: 'S-1', offerId: null }, expectedRemoteRevision: 's1', reason: 'other' })
    expect(refused.ok === false && refused.error.code).toBe('unsupported_capability')
  })
  it('creates once per idempotency key', async () => {
    const adapter = createSampleAdapter()
    const input = { idempotencyKey: 'sample-key-0001', draft: sampleDraft(1), publish: true }
    const first = await callOperation(adapter, 'listing.create', sampleContext(), input)
    const again = await callOperation(adapter, 'listing.create', sampleContext(), input)
    expect(first.ok && first.value.replayed).toBe(false)
    expect(again.ok && again.value.replayed).toBe(true)
    expect(adapter.size()).toBe(1)
  })
})
