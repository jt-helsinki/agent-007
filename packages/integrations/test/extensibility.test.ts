// Task M06: the extensibility proof. A second provider with different capabilities registers next to the first, everything the core
// can see about them differs only through manifests, and no core inventory, database or web code names either provider.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ADAPTER_OPERATIONS, callOperation, createAdapterRegistry, supportsOperation, type AdapterOperation, type AdapterRegistry } from '../src/index.ts'
import { createLedgerProvider, createMockProvider, LEDGER_PROVIDER_KEY, MOCK_PROVIDER_KEY } from '../src/mock/index.ts'

const both = () => {
  const full = createMockProvider()
  const small = createLedgerProvider()
  return { full, small, registry: createAdapterRegistry([full.adapter, small.adapter]) }
}

// What a generic core screen (provider catalog, account columns, a sync planner) may do: read manifests, nothing else.
const capabilityMatrix = (registry: AdapterRegistry) => Object.fromEntries(registry.list().map((m) => [m.key, ADAPTER_OPERATIONS.filter((op) => supportsOperation(m, op))]))
const summary = (registry: AdapterRegistry) => registry.list().map((m) => ({ key: m.key, currencies: m.limits.currencies, qty: [m.limits.quantityMin, m.limits.quantityMax], auth: m.auth.methods, orders: m.orders.polling, taxonomy: m.taxonomy.lookup, envs: m.environments }))

describe('a second provider is an addition, not a change', () => {
  it('registers side by side, in registration order, each with its own frozen manifest', () => {
    const { registry } = both()
    expect(registry.keys()).toEqual([MOCK_PROVIDER_KEY, LEDGER_PROVIDER_KEY])
    expect(registry.size).toBe(2)
    expect(Object.isFrozen(registry.list()[1])).toBe(true)
  })

  it('differs through manifests alone: operations, limits, auth, orders, taxonomy and environments', () => {
    const { registry } = both()
    const matrix = capabilityMatrix(registry)
    const missing = (key: string) => ADAPTER_OPERATIONS.filter((op) => !(matrix[key] as readonly AdapterOperation[]).includes(op))
    expect(missing(MOCK_PROVIDER_KEY)).toEqual([])
    expect(missing(LEDGER_PROVIDER_KEY)).toEqual(['auth.begin', 'auth.complete', 'auth.refresh', 'taxonomy.search_categories', 'taxonomy.get_category', 'taxonomy.get_attributes', 'taxonomy.get_conditions', 'taxonomy.get_policies', 'listing.update', 'listing.relist', 'listing.list', 'orders.list', 'orders.get', 'reconcile.orders'])
    expect(summary(registry)).toEqual([
      { key: 'mock', currencies: ['EUR', 'USD'], qty: [0, 999], auth: ['oauth2_pkce'], orders: true, taxonomy: 'search', envs: ['mock'] },
      { key: 'mock_ledger', currencies: ['GBP', 'SEK'], qty: [1, 50], auth: ['api_key'], orders: false, taxonomy: 'none', envs: ['mock', 'sandbox'] },
    ])
  })

  it('the one gate refuses per manifest: the same call is served by one provider and refused for the other', async () => {
    const { full, small } = both()
    const draft = full.draft()
    const ctx = small.context()
    const first = await callOperation(full.adapter, 'listing.create', full.context(), { idempotencyKey: 'shared-key-0001', draft, publish: true })
    if (!first.ok) throw new Error('create')
    const update = { idempotencyKey: 'shared-key-0002', ref: first.value.listing.ref, expectedRemoteRevision: first.value.listing.remoteRevision, patch: { title: 'New title' } }
    expect((await callOperation(full.adapter, 'listing.update', full.context(), update)).ok).toBe(true)
    const refused = await callOperation(small.adapter, 'listing.update', ctx, update)
    expect(!refused.ok && refused.error.code).toBe('unsupported_capability')
    const noOrders = await callOperation(small.adapter, 'orders.list', ctx, {})
    expect(!noOrders.ok && noOrders.error.code).toBe('unsupported_capability')
  })

  it('a context of one provider is not accepted by the other', async () => {
    const { full, small } = both()
    const wrong = await callOperation(small.adapter, 'auth.health', full.context(), {})
    expect(!wrong.ok && wrong.error.issues?.[0]?.code).toBe('provider_mismatch')
  })

  it('refuses registering the same provider twice and a provider that implements what it did not declare', () => {
    const { registry, small } = both()
    expect(() => registry.register(small.adapter)).toThrow(/already registered/)
    const lying = { ...small.adapter, relistListing: async () => { throw new Error('never') } }
    expect(() => createAdapterRegistry([lying as never])).toThrow(/implemented but not declared/)
  })

  it('leaves core inventory, database and web code untouched: none of them names either provider key', () => {
    const repo = join(import.meta.dirname, '..', '..', '..')
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) return []
      const path = join(dir, name)
      return statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx|sql)$/.test(name) ? [path] : []
    })
    const core = [join(repo, 'packages/domain/src'), join(repo, 'packages/db/src'), join(repo, 'packages/db/drizzle'), join(repo, 'apps/web/src')].flatMap(walk)
    expect(core.length).toBeGreaterThan(50)
    for (const file of core) expect(readFileSync(file, 'utf8'), file).not.toMatch(/mock[_-]ledger|createLedgerProvider|ledgerManifest|@marketplace\/integrations\/mock/)
  })
})
