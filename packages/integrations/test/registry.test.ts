import { describe, expect, it } from 'vitest'
import { AdapterRegistry, createAdapterRegistry, RegistryError } from '../src/index.ts'
import { adapterFor, exampleAdapter, manifest, minimalManifest } from './fixtures.ts'

const code = (fn: () => unknown) => {
  try {
    fn()
  } catch (e) {
    return e instanceof RegistryError ? e.code : `other:${String(e)}`
  }
  return 'no error'
}

describe('AdapterRegistry', () => {
  it('registers, gets, lists in registration order and resolves', () => {
    const registry = new AdapterRegistry()
    const a = exampleAdapter()
    const b = adapterFor(minimalManifest() && { ...minimalManifest(), key: 'second_one' })
    registry.register(a)
    registry.register(b)
    expect(registry.size).toBe(2)
    expect(registry.keys()).toEqual(['example', 'second_one'])
    expect(registry.has('example')).toBe(true)
    expect(registry.has('nope')).toBe(false)
    expect(registry.get('example')).toBe(a)
    expect(registry.get('nope')).toBeUndefined()
    expect(registry.list().map((m) => m.key)).toEqual(['example', 'second_one'])
    const found = registry.resolve('second_one')
    expect(found.ok && found.value).toBe(b)
    const missing = registry.resolve('nope')
    expect(!missing.ok && missing.error.code).toBe('not_found')
  })

  it('refuses a duplicate key and keeps the first adapter', () => {
    const registry = createAdapterRegistry([exampleAdapter()])
    const second = exampleAdapter({}, manifest({ displayName: 'Other' }))
    expect(code(() => registry.register(second))).toBe('duplicate_key')
    expect(registry.size).toBe(1)
    expect(registry.list()[0]?.displayName).toBe('Example Market')
    expect(code(() => createAdapterRegistry([exampleAdapter(), exampleAdapter()]))).toBe('duplicate_key')
  })

  it('refuses an invalid manifest', () => {
    const bad = exampleAdapter({}, { ...manifest(), key: 'Bad Key' })
    expect(code(() => new AdapterRegistry().register(bad))).toBe('invalid_manifest')
  })

  it('refuses an adapter whose methods differ from its manifest, both ways', () => {
    const declaredOnly = exampleAdapter({ getOrder: undefined })
    expect(code(() => new AdapterRegistry().register(declaredOnly))).toBe('operation_mismatch')
    expect(() => new AdapterRegistry().register(declaredOnly)).toThrow(/orders\.get is declared but not implemented/)
    const extra = { ...adapterFor(minimalManifest()), createListing: async () => { throw new Error('x') } }
    expect(() => new AdapterRegistry().register(extra as never)).toThrow(/listing\.create is implemented but not declared/)
  })

  it('list() returns frozen manifest copies taken at registration', () => {
    const m = manifest()
    const registry = createAdapterRegistry([exampleAdapter({}, m)])
    ;(m as { displayName: string }).displayName = 'Changed later'
    const [listed] = registry.list()
    expect(listed?.displayName).toBe('Example Market')
    expect(Object.isFrozen(listed)).toBe(true)
    expect(Object.isFrozen(listed?.limits.images.mimeTypes)).toBe(true)
  })

  it('has no shared state between registries', () => {
    const one = createAdapterRegistry([exampleAdapter()])
    expect(new AdapterRegistry().size).toBe(0)
    expect(one.size).toBe(1)
  })
})
