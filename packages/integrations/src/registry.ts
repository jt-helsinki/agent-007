// Adapter registry (task M01): trusted code registered at build or deploy time, never from the browser. Duplicate keys are refused
// (registering twice is a wiring mistake and throws at start-up, before any account exists). There is no module-level singleton:
// the application builds ONE registry at start-up and passes it down, tests build their own.
import type { MarketplaceAdapter } from './adapter.ts'
import { type CapabilityManifest, capabilityManifestSchema } from './manifest.ts'
import { OPERATION_METHODS, ADAPTER_OPERATIONS } from './operations.ts'
import { err, ok, type Result } from './errors.ts'

export class RegistryError extends Error {
  readonly code: 'duplicate_key' | 'invalid_manifest' | 'operation_mismatch'
  constructor(code: RegistryError['code'], message: string) {
    super(message)
    this.name = 'RegistryError'
    this.code = code
  }
}

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

export class AdapterRegistry {
  readonly #adapters = new Map<string, MarketplaceAdapter>()
  readonly #manifests = new Map<string, CapabilityManifest>()

  /**
   * Registers an adapter. Refuses: a manifest that fails the schema, a duplicate key, and an adapter whose implemented methods differ
   * from the operations its manifest declares (a declared operation without a method, or a method the manifest does not declare).
   * The registry keeps a frozen COPY of the manifest (`list`), taken at registration.
   */
  register(adapter: MarketplaceAdapter): void {
    const parsed = capabilityManifestSchema.safeParse(adapter.manifest)
    if (!parsed.success) throw new RegistryError('invalid_manifest', `adapter manifest is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || '$'} ${i.message}`).join('; ')}`)
    const manifest = deepFreeze(parsed.data)
    if (this.#adapters.has(manifest.key)) throw new RegistryError('duplicate_key', `an adapter with key "${manifest.key}" is already registered`)
    const record = adapter as unknown as Record<string, unknown>
    for (const op of ADAPTER_OPERATIONS) {
      const declared = manifest.operations.includes(op)
      const implemented = typeof record[OPERATION_METHODS[op]] === 'function'
      if (declared !== implemented) throw new RegistryError('operation_mismatch', `adapter "${manifest.key}": operation ${op} is ${declared ? 'declared but not implemented' : 'implemented but not declared'}`)
    }
    this.#adapters.set(manifest.key, adapter)
    this.#manifests.set(manifest.key, manifest)
  }

  has(key: string): boolean {
    return this.#adapters.has(key)
  }

  get(key: string): MarketplaceAdapter | undefined {
    return this.#adapters.get(key)
  }

  /** Like `get`, as a Result (`not_found`) for server code that maps results to responses. */
  resolve(key: string): Result<MarketplaceAdapter> {
    const adapter = this.#adapters.get(key)
    return adapter ? ok(adapter) : err('not_found', { message: 'No adapter is registered for that provider.' })
  }

  /** Registered keys in registration order. */
  keys(): string[] {
    return [...this.#adapters.keys()]
  }

  /** Manifests (frozen) for provider catalog cards and account columns, in registration order. */
  list(): readonly CapabilityManifest[] {
    return [...this.#manifests.values()]
  }

  get size(): number {
    return this.#adapters.size
  }
}

export const createAdapterRegistry = (adapters: readonly MarketplaceAdapter[] = []): AdapterRegistry => {
  const registry = new AdapterRegistry()
  for (const adapter of adapters) registry.register(adapter)
  return registry
}
