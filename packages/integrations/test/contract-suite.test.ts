// The contract suite must FAIL against adapters that break the contract (task M02): a suite that cannot fail proves nothing.
import { describe, expect, it } from 'vitest'
import { mockContractHarness, mockFixture, MOCK_FEATURES } from '../src/mock/index.ts'
import { checkAdapterBehaviour, listContractTests, runAdapterContractSuite, type ContractFixture, type ContractHarness } from '../src/suite/index.ts'
import type { MarketplaceAdapter } from '../src/index.ts'

type Wrap = (adapter: MarketplaceAdapter) => MarketplaceAdapter
const METHODS = ['checkHealth', 'beginAuth', 'completeAuth', 'refreshAuth', 'validateListing', 'searchCategories', 'getCategory', 'getCategoryAttributes', 'getConditions', 'getPolicies', 'createListing', 'updateListing', 'endListing', 'relistListing', 'getListing', 'listListings', 'setPrice', 'setQuantity', 'listOrders', 'getOrder', 'reconcileListings', 'reconcileOrders'] as const

function broken(wrap: Wrap): ContractHarness {
  const base = mockContractHarness()
  return {
    ...base,
    name: 'broken',
    create: (): ContractFixture => {
      const fixture = mockFixture()
      return { ...fixture, adapter: wrap(fixture.adapter) }
    },
  }
}

/** Wraps every method, letting `after` rewrite the result. */
const rewrite = (after: (method: string, result: any, args: unknown[]) => unknown): Wrap => (adapter) => {
  const out: Record<string, unknown> = { manifest: adapter.manifest }
  for (const name of METHODS) {
    const original = (adapter as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]
    if (original) out[name] = async (...args: unknown[]) => after(name, await original.apply(adapter, args), args)
  }
  return out as unknown as MarketplaceAdapter
}
const replaceMethod = (name: string, fn: (original: (...a: unknown[]) => Promise<any>, ...args: any[]) => unknown): Wrap => (adapter) => {
  const original = (adapter as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name] as (...a: unknown[]) => Promise<any>
  return { ...adapter, [name]: (...args: unknown[]) => fn(original.bind(adapter), ...args) } as unknown as MarketplaceAdapter
}

describe('the suite on the mock', () => {
  it('registers the full suite and every test name is unique', () => {
    const names = listContractTests(mockContractHarness()).map((t) => t.name)
    expect(names.length).toBeGreaterThanOrEqual(45)
    expect(new Set(names).size).toBe(names.length)
  })
  it('registers fewer tests when features are missing or operations undeclared', () => {
    const none = listContractTests({ ...mockContractHarness(), features: [] }).length
    expect(none).toBeLessThan(listContractTests(mockContractHarness()).length - 15)
    const m = mockContractHarness()
    const fewer = listContractTests({ ...m, manifest: { ...m.manifest, operations: ['auth.health'] } })
    expect(fewer.length).toBeLessThan(none)
    expect(fewer.some((t) => /unsupported_capability/.test(t.name))).toBe(true)
  })
  it('has no failure when run without a framework', async () => {
    expect(await checkAdapterBehaviour(mockContractHarness())).toEqual([])
  })
  it('uses describe and it from the caller', () => {
    const seen: string[] = []
    runAdapterContractSuite({ describe: (n, body) => { seen.push(`describe:${n}`); body() }, it: (n) => void seen.push(n) }, mockContractHarness())
    expect(seen[0]).toBe('describe:adapter contract: mock')
    expect(seen.length).toBeGreaterThan(45)
  })
  it('lists every feature the mock simulates', () => {
    expect(new Set(MOCK_FEATURES).size).toBe(12)
  })
})

describe('the suite fails against broken adapters', () => {
  it('an adapter that throws', async () => {
    const failures = await checkAdapterBehaviour(broken(replaceMethod('createListing', async () => { throw new Error('boom') })))
    expect(failures.length).toBeGreaterThan(5)
    expect(failures.join('\n')).toMatch(/listing\.create threw instead of returning a Result/)
  })
  it('an adapter that leaks a token and an email in error messages', async () => {
    const failures = await checkAdapterBehaviour(broken(rewrite((_m, result) => (result.ok ? result : { ok: false, error: { ...result.error, message: 'Request failed: Bearer abcdef0123456789abcdef0123456789 for buyer@example.com' } }))))
    expect(failures.join('\n')).toMatch(/unredacted text/)
    expect(failures.length).toBeGreaterThan(3)
  })
  it('an adapter that forges the retryable flag', async () => {
    const failures = await checkAdapterBehaviour(broken(rewrite((_m, result) => (result.ok ? result : { ok: false, error: { ...result.error, retryable: !result.error.retryable } }))))
    expect(failures.join('\n')).toMatch(/forged or inconsistent flags/)
    expect(failures.length).toBeGreaterThan(5)
  })
  it('an adapter that reports a timeout after write as a known, retryable failure', async () => {
    const failures = await checkAdapterBehaviour(broken(rewrite((_m, result) => (!result.ok && result.error.code === 'timeout_after_write' ? { ok: false, error: { ...result.error, outcomeUnknown: false } } : result))))
    expect(failures.some((f) => /timeout after write/.test(f))).toBe(true)
  })
  it('an adapter that ignores idempotency keys', async () => {
    let n = 0
    const failures = await checkAdapterBehaviour(broken(replaceMethod('createListing', (original, ctx, input) => original(ctx, { ...input, idempotencyKey: `${input.idempotencyKey}-${(n += 1)}` }))))
    expect(failures.join('\n')).toMatch(/replayed idempotency key/)
  })
  it('an adapter that loses an order on every page', async () => {
    const failures = await checkAdapterBehaviour(broken(replaceMethod('listOrders', async (original, ctx, input) => {
      const result = await original(ctx, input)
      return result.ok && result.value.nextCursor !== null ? { ok: true, value: { ...result.value, items: result.value.items.slice(0, -1) } } : result
    })))
    expect(failures.some((f) => /order pagination/.test(f))).toBe(true)
  })
  it('an adapter whose cursor never advances', async () => {
    const failures = await checkAdapterBehaviour(broken(replaceMethod('listOrders', async (original, ctx, input) => original(ctx, { ...input, page: { ...input.page, cursor: null } }))))
    expect(failures.join('\n')).toMatch(/cursor repeated|did not finish/)
  })
  it('an adapter that accepts a stale revision', async () => {
    const failures = await checkAdapterBehaviour(broken(replaceMethod('setPrice', async (original, ctx, input) => {
      const result = await original(ctx, input)
      return result.ok || result.error.code !== 'stale_revision' ? result : original(ctx, { ...input, expectedRemoteRevision: result.error.currentRemoteRevision })
    })))
    expect(failures.some((f) => /listing\.set_price with a stale revision/.test(f))).toBe(true)
  })
  it('an adapter that returns a raw payload is caught too', async () => {
    const failures = await checkAdapterBehaviour(broken(rewrite((m, result) => (m === 'getListing' && result.ok ? { ok: true, value: { ...result.value, rawProviderPayload: { token: 'x' } } } : result))))
    expect(failures.join('\n')).toMatch(/does not match the contract/)
  })
})
