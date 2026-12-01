import { rng } from '@marketplace/domain/testing'
import { describe, expect, it } from 'vitest'
import { ADAPTER_OPERATIONS, capabilityManifestSchema, manifestToJSON, parseManifest, supportsOperation, type CapabilityManifest } from '../src/index.ts'
import { manifest, minimalManifest } from './fixtures.ts'

const problems = (m: unknown) => {
  const r = parseManifest(m)
  return r.ok ? [] : r.problems
}
const without = (op: string) => manifest().operations.filter((o) => o !== op)

describe('capability manifest schema: accepts', () => {
  it('a full manifest and the minimal one', () => {
    expect(problems(manifest())).toEqual([])
    expect(problems(minimalManifest())).toEqual([])
  })
  it('survives a JSON round trip unchanged (serialisable)', () => {
    const m = manifest()
    expect(parseManifest(JSON.parse(JSON.stringify(m)))).toEqual({ ok: true, manifest: m })
    expect(manifestToJSON(m)).toEqual(m)
    expect(manifestToJSON(m)).not.toBe(m)
  })
  it('supportsOperation reads the operation list only', () => {
    const m = minimalManifest()
    expect(supportsOperation(m, 'auth.health')).toBe(true)
    for (const op of ADAPTER_OPERATIONS.filter((o) => o !== 'auth.health')) expect(supportsOperation(m, op)).toBe(false)
  })
  it('accepts the domain currencies added for marketplace sites', () => {
    expect(problems(manifest({ limits: { ...manifest().limits, currencies: ['CAD', 'AUD', 'NZD', 'ISK', 'RON', 'BGN'] } }))).toEqual([])
  })
})

describe('capability manifest schema: rejects', () => {
  const bad: [string, unknown, RegExp][] = [
    ['a missing mandatory operation', manifest({ operations: without('auth.health') }), /auth\.health is mandatory/],
    ['an unknown operation', { ...manifest(), operations: ['auth.health', 'teleport'] }, /operations/],
    ['duplicate operations', manifest({ operations: [...without('orders.get'), 'orders.list'] }), /unique/],
    ['an unknown key format', { ...manifest(), key: 'Example-Market' }, /key/],
    ['an uppercase-leading key', { ...manifest(), key: '1abc' }, /key/],
    ['a wrong schema version', { ...manifest(), schemaVersion: 2 }, /schemaVersion/],
    ['a bad version string', { ...manifest(), version: 'v1' }, /version/],
    ['an unknown top-level field', { ...manifest(), secret: 'x' }, /unrecognized|secret/i],
    ['an unknown currency', manifest({ limits: { ...manifest().limits, currencies: ['EUR', 'XXX' as never] } }), /currenc/i],
    ['no currency', manifest({ limits: { ...manifest().limits, currencies: [] } }), /currencies/],
    ['an unknown environment', { ...manifest(), environments: ['live'] }, /environments/],
    ['no environment', manifest({ environments: [] }), /environments/],
    ['requiresRegion without regions', manifest({ regions: [], requiresRegion: true }), /requiresRegion/],
    ['quantityMin above quantityMax', manifest({ limits: { ...manifest().limits, quantityMin: 5, quantityMax: 4 } }), /quantityMin/],
    ['orders.list without polling', manifest({ orders: { ...manifest().orders, polling: false } }), /orders\.list needs orders\.polling/],
    ['polling without orders.list', manifest({ operations: without('orders.list') }), /polling needs/],
    ['auth.begin without an oauth method', manifest({ auth: { ...manifest().auth, methods: ['api_key'] } }), /oauth2 method/],
    ['auth.begin without auth.complete', manifest({ operations: without('auth.complete') }), /go together/],
    ['auth.refresh without refreshable tokens', manifest({ auth: { ...manifest().auth, refreshableTokens: false } }), /refreshableTokens/],
    ['listing operations without a mode', manifest({ listing: { ...manifest().listing, modes: [] } }), /listing mode/],
    ['an unknown listing mode', { ...manifest(), listing: { ...manifest().listing, modes: ['barter'] } }, /modes/],
    ['inventoryUpdate without set_quantity', manifest({ operations: without('listing.set_quantity') }), /inventoryUpdate/],
    ['set_quantity without inventoryUpdate', manifest({ listing: { ...manifest().listing, inventoryUpdate: false } }), /inventoryUpdate/],
    ['relist without end', manifest({ operations: without('listing.end') }), /relist needs listing\.end/],
    ['taxonomy ops with lookup none', manifest({ taxonomy: { ...manifest().taxonomy, lookup: 'none' } }), /taxonomy\.lookup/],
    ['lookup without taxonomy ops', manifest({ operations: manifest().operations.filter((o) => !o.startsWith('taxonomy.')), taxonomy: { ...manifest().taxonomy, requiredAttributes: false, conditions: false, policyKinds: [] } }), /needs a taxonomy operation/],
    ['requiredAttributes mismatch', manifest({ taxonomy: { ...manifest().taxonomy, requiredAttributes: false } }), /requiredAttributes/],
    ['conditions mismatch', manifest({ taxonomy: { ...manifest().taxonomy, conditions: false } }), /conditions/],
    ['policyKinds mismatch', manifest({ taxonomy: { ...manifest().taxonomy, policyKinds: [] } }), /policyKinds/],
    ['requiresCategory without lookup', manifest({ operations: without('taxonomy.search_categories').filter((o) => o !== 'taxonomy.get_category') }), /requiresCategory/],
    ['images without mime types', manifest({ limits: { ...manifest().limits, images: { max: 3, maxBytes: 5, mimeTypes: [] } } }), /need mime/],
    ['video with a limit but no types', manifest({ limits: { ...manifest().limits, video: { max: 1, maxBytes: 5, mimeTypes: [] } } }), /video needs/],
    ['a select field without options', manifest({ accountFields: [{ key: 'a', label: 'A', kind: 'select', required: false }] }), /needs options/],
    ['options on a text field', manifest({ accountFields: [{ key: 'a', label: 'A', kind: 'text', required: false, options: ['x'] }] }), /only a select/],
    ['duplicate account field keys', manifest({ accountFields: [{ key: 'a', label: 'A', kind: 'text', required: false }, { key: 'a', label: 'B', kind: 'text', required: true }] }), /unique/],
    ['a page size above 1000', manifest({ orders: { ...manifest().orders, maxPageSize: 1001 } }), /maxPageSize/],
    ['a negative rate limit', manifest({ rateLimits: { requestsPerSecond: -1 } }), /rateLimits/],
    ['a non-object', 'manifest', /\$/],
    ['null', null, /\$/],
  ]
  for (const [name, input, pattern] of bad) {
    it(name, () => {
      const p = problems(input)
      expect(p.length, name).toBeGreaterThan(0)
      expect(p.join('\n')).toMatch(pattern)
    })
  }

  it('never throws on arbitrary junk (property)', () => {
    const r = rng(5)
    const junk: unknown[] = [undefined, null, 0, 'x', [], {}, { key: 1 }, () => 1, Symbol('s'), { operations: 'all' }, new Date(0), [manifest()], NaN]
    for (let i = 0; i < 100; i++) expect(() => parseManifest(r.pick(junk))).not.toThrow()
    expect(parseManifest(undefined)).toMatchObject({ ok: false })
  })

  it('every single-field removal is rejected (mutation-style property)', () => {
    const base = manifest() as unknown as Record<string, unknown>
    for (const field of Object.keys(base).filter((k) => k !== 'description')) {
      const { [field]: _removed, ...rest } = base
      expect(capabilityManifestSchema.safeParse(rest).success, `removing ${field}`).toBe(false)
    }
    const { description: _d, ...noDescription } = base
    expect(capabilityManifestSchema.safeParse(noDescription).success).toBe(true)
  })

  it('the manifest type admits no provider-specific name (a manifest is data keyed by `key`)', () => {
    const m: CapabilityManifest = manifest({ key: 'another_one' })
    expect(parseManifest(m).ok).toBe(true)
  })
})
