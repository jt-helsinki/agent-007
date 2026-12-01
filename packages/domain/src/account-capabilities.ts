// What the core knows about a marketplace account's adapter (task M04). `marketplace_accounts.capabilities` holds a COPY of the
// provider's capability manifest (`@marketplace/integrations`, written by the account flow of task M03). The web layer has no adapter
// registry (adapters run only in the worker) and this package may not import the integrations package, so the stored copy is READ
// here, leniently and purely: a wrong-typed field falls back to "unknown", it never throws. Nothing here names a provider.
import type { ListingCommand, CommandAction } from './listing-commands.ts'

export type AccountCapabilities = {
  /** The stored copy declares at least one operation. False: nothing is known (an account created before its manifest was stored). */
  readonly known: boolean
  readonly providerVersion: string | null
  readonly displayName: string | null
  readonly operations: readonly string[]
  readonly modes: readonly string[]
  readonly requiresCategory: boolean
  readonly requiresCondition: boolean
  /** Extra payload field names the account requires beyond the manifest flags (`capabilities.requiredFields`). */
  readonly explicitRequiredFields: readonly string[]
  readonly nativeIdempotency: boolean
  readonly inventoryUpdate: boolean
  readonly policyKinds: readonly string[]
  readonly limits: {
    readonly titleMaxLength: number | null
    readonly descriptionMaxLength: number | null
    readonly quantityMin: number | null
    readonly quantityMax: number | null
    readonly currencies: readonly string[] | null
    readonly imagesMax: number | null
  }
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const strings = (v: unknown, max = 200): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 100).slice(0, max) : [])
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null)
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null)

/** Reads the stored capabilities object. Never throws. */
export function readAccountCapabilities(stored: unknown): AccountCapabilities {
  const m: Json = isObject(stored) ? stored : {}
  const listing: Json = isObject(m.listing) ? m.listing : {}
  const limits: Json = isObject(m.limits) ? m.limits : {}
  const images: Json = isObject(limits.images) ? limits.images : {}
  const taxonomy: Json = isObject(m.taxonomy) ? m.taxonomy : {}
  const operations = strings(m.operations, 40)
  const currencies = strings(limits.currencies, 50)
  return {
    known: operations.length > 0,
    providerVersion: str(m.version, 20),
    displayName: str(m.displayName, 80),
    operations,
    modes: strings(listing.modes, 5),
    requiresCategory: listing.requiresCategory === true,
    requiresCondition: listing.requiresCondition === true,
    explicitRequiredFields: strings(m.requiredFields, 20),
    nativeIdempotency: listing.nativeIdempotency === true,
    inventoryUpdate: listing.inventoryUpdate === true,
    policyKinds: strings(taxonomy.policyKinds, 10),
    limits: {
      titleMaxLength: int(limits.titleMaxLength),
      descriptionMaxLength: int(limits.descriptionMaxLength),
      quantityMin: int(limits.quantityMin),
      quantityMax: int(limits.quantityMax),
      currencies: currencies.length > 0 ? currencies : null,
      imagesMax: int(images.max),
    },
  }
}

/**
 * The payload fields the account requires: the manifest flags (category, condition: the rule the worker applies from the adapter's
 * manifest, `requiredFieldsOfManifest`) plus any explicit `requiredFields` list. De-duplicated, stable order.
 */
export function requiredFieldsOfCapabilities(caps: Pick<AccountCapabilities, 'requiresCategory' | 'requiresCondition' | 'explicitRequiredFields'>): string[] {
  return [...new Set([...(caps.requiresCategory ? ['category'] : []), ...(caps.requiresCondition ? ['condition'] : []), ...caps.explicitRequiredFields])]
}

/** The adapter operation a remote action needs. */
export const OPERATION_OF_ACTION: { readonly [A in CommandAction]: string } = { create: 'listing.create', relist: 'listing.relist', update: 'listing.update', end: 'listing.end' }

export const supportsOperation = (caps: Pick<AccountCapabilities, 'operations'>, operation: string): boolean => caps.operations.includes(operation)

/**
 * Does the adapter implement what the command needs? `action` is the remote action the plan chose (a publish is `create` or `relist`); null
 * (the plan refused, so no action) judges the command by any action it could mean. `manifest_unavailable` when nothing is known.
 */
export function commandSupport(caps: AccountCapabilities, command: ListingCommand, action: CommandAction | null): { readonly ok: true } | { readonly ok: false; readonly code: 'manifest_unavailable' | 'operation_unsupported' } {
  if (!caps.known) return { ok: false, code: 'manifest_unavailable' }
  const needed: CommandAction[] = action !== null ? [action] : command === 'publish' ? ['create', 'relist'] : command === 'update' ? ['update'] : ['end']
  return needed.some((a) => supportsOperation(caps, OPERATION_OF_ACTION[a])) ? { ok: true } : { ok: false, code: 'operation_unsupported' }
}
