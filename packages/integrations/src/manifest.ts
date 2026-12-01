// Capability manifest (task M01, decision A08): a typed, versioned, serialisable description of one provider, registered with trusted
// code at build time. The core reads ONLY this to decide what to show, allow and refuse: account columns and provider catalog cards
// are generated from it (M03, M04), unsupported operations are disabled in the UI and rejected server-side (M05). Provider names appear
// only as `key` values, never in core logic. The manifest is stored (a copy) in `marketplace_accounts.capabilities` (a jsonb object).
import { ACCOUNT_ENVIRONMENTS } from '@marketplace/domain'
import { z } from 'zod'
import { currencySchema, providerKeySchema } from './common.ts'
import { ADAPTER_OPERATIONS, type AdapterOperation } from './operations.ts'

export const MANIFEST_SCHEMA_VERSION = 1

export const LISTING_MODES = ['fixed_price', 'auction', 'classified'] as const
export type ListingMode = (typeof LISTING_MODES)[number]

export const AUTH_METHODS = ['oauth2', 'oauth2_pkce', 'api_key', 'none'] as const
export type AuthMethod = (typeof AUTH_METHODS)[number]

export const POLICY_KINDS = ['shipping', 'returns', 'payment', 'fulfilment', 'location'] as const
export type PolicyKind = (typeof POLICY_KINDS)[number]

export const TAXONOMY_LOOKUPS = ['none', 'search', 'tree'] as const
export const BUYER_DATA_LEVELS = ['none', 'minimal'] as const

export const ACCOUNT_FIELD_KINDS = ['text', 'select', 'boolean'] as const

const text = (max: number) => z.string().min(1).max(max)
const positiveInt = z.number().int().min(1).max(1_000_000_000)
const nonNegativeInt = z.number().int().min(0).max(1_000_000_000)
const unique = <T extends z.ZodType>(item: T, max: number) =>
  z.array(item).max(max).refine((a) => new Set(a).size === a.length, 'values must be unique')

const mediaLimits = z.strictObject({
  max: nonNegativeInt, // 0: the provider takes no such media
  maxBytes: positiveInt,
  mimeTypes: unique(z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/), 20),
})

const accountField = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/),
  label: text(80),
  kind: z.enum(ACCOUNT_FIELD_KINDS),
  required: z.boolean(),
  /** Allowed values of a `select` field. */
  options: unique(text(80), 100).optional(),
})

export const capabilityManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(MANIFEST_SCHEMA_VERSION),
    key: providerKeySchema,
    /** Adapter version (semantic). Bump it when the supported behaviour changes. */
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    displayName: text(80),
    description: text(300).optional(),
    /** Operations the adapter implements. `auth.health` is mandatory. */
    operations: unique(z.enum(ADAPTER_OPERATIONS), ADAPTER_OPERATIONS.length),
    /** `mock` is for test providers only; `production` is the live marketplace. */
    environments: unique(z.enum(ACCOUNT_ENVIRONMENTS), ACCOUNT_ENVIRONMENTS.length).min(1),
    /** Sites or regions an account can belong to (empty: the provider has none). */
    regions: unique(z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), 100),
    requiresRegion: z.boolean(),
    /** Provider-specific account settings the generic account form renders (schema-driven, no per-provider UI code). */
    accountFields: z.array(accountField).max(20),
    auth: z.strictObject({
      methods: unique(z.enum(AUTH_METHODS), AUTH_METHODS.length).min(1),
      /** Scopes requested at authorisation (provider vocabulary). */
      scopes: unique(z.string().regex(/^[\x21-\x7e]{1,300}$/), 50),
      refreshableTokens: z.boolean(),
    }),
    listing: z.strictObject({
      modes: unique(z.enum(LISTING_MODES), LISTING_MODES.length),
      requiresCategory: z.boolean(),
      requiresCondition: z.boolean(),
      /** The provider itself deduplicates repeated creates by the idempotency key; otherwise the adapter must reconcile before a retry. */
      nativeIdempotency: z.boolean(),
      /** Stock is pushed to the provider (quantity updates); false means the provider tracks nothing the core can set. */
      inventoryUpdate: z.boolean(),
    }),
    limits: z.strictObject({
      titleMaxLength: positiveInt,
      descriptionMaxLength: positiveInt,
      quantityMin: nonNegativeInt,
      quantityMax: positiveInt,
      currencies: unique(currencySchema, 50).min(1),
      images: mediaLimits,
      video: mediaLimits,
    }),
    taxonomy: z.strictObject({
      lookup: z.enum(TAXONOMY_LOOKUPS),
      requiredAttributes: z.boolean(),
      conditions: z.boolean(),
      policyKinds: unique(z.enum(POLICY_KINDS), POLICY_KINDS.length),
    }),
    orders: z.strictObject({
      /** Orders can be fetched by polling `orders.list`. */
      polling: z.boolean(),
      /** Event topics the provider can push (provider vocabulary); webhooks supplement polling, never replace it. */
      webhookTopics: unique(z.string().regex(/^[a-z][a-z0-9_.-]{0,59}$/), 50),
      maxPageSize: positiveInt,
      buyerData: z.enum(BUYER_DATA_LEVELS),
    }),
    /** Hints for the scheduler, not guarantees. */
    rateLimits: z.strictObject({
      requestsPerSecond: z.number().positive().max(10_000).optional(),
      requestsPerDay: positiveInt.optional(),
      burst: positiveInt.optional(),
    }),
  })
  .superRefine((m, ctx) => {
    const has = (op: AdapterOperation) => m.operations.includes(op)
    const fail = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message })
    if (!has('auth.health')) fail(['operations'], 'auth.health is mandatory (connection health)')
    if (m.requiresRegion && m.regions.length === 0) fail(['regions'], 'requiresRegion needs at least one region')
    if (m.limits.quantityMin > m.limits.quantityMax) fail(['limits', 'quantityMin'], 'quantityMin must not exceed quantityMax')
    if (m.limits.video.max > 0 && m.limits.video.mimeTypes.length === 0) fail(['limits', 'video', 'mimeTypes'], 'video needs mime types')
    if (m.limits.images.max > 0 && m.limits.images.mimeTypes.length === 0) fail(['limits', 'images', 'mimeTypes'], 'images need mime types')
    if (m.orders.polling && !has('orders.list')) fail(['orders', 'polling'], 'orders.polling needs the orders.list operation')
    if (!m.orders.polling && has('orders.list')) fail(['operations'], 'orders.list needs orders.polling')
    if (m.orders.polling && m.orders.maxPageSize > 1000) fail(['orders', 'maxPageSize'], 'maxPageSize must not exceed 1000')
    if ((has('auth.begin') || has('auth.complete')) && !m.auth.methods.some((a) => a === 'oauth2' || a === 'oauth2_pkce')) fail(['auth', 'methods'], 'auth.begin and auth.complete need an oauth2 method')
    if (has('auth.begin') !== has('auth.complete')) fail(['operations'], 'auth.begin and auth.complete go together')
    if (has('auth.refresh') && !m.auth.refreshableTokens) fail(['auth', 'refreshableTokens'], 'auth.refresh needs refreshableTokens')
    const listingOps = ADAPTER_OPERATIONS.filter((o) => o.startsWith('listing.') && o !== 'listing.validate')
    if (listingOps.some(has) && m.listing.modes.length === 0) fail(['listing', 'modes'], 'listing operations need at least one listing mode')
    if ((has('listing.set_quantity') || m.listing.inventoryUpdate) && !(has('listing.set_quantity') && m.listing.inventoryUpdate)) fail(['listing', 'inventoryUpdate'], 'inventoryUpdate and listing.set_quantity go together')
    if (has('listing.relist') && !has('listing.end')) fail(['operations'], 'listing.relist needs listing.end')
    const taxonomyOps = ADAPTER_OPERATIONS.filter((o) => o.startsWith('taxonomy.'))
    if (taxonomyOps.some(has) && m.taxonomy.lookup === 'none') fail(['taxonomy', 'lookup'], 'taxonomy operations need taxonomy.lookup')
    if (m.taxonomy.lookup !== 'none' && !taxonomyOps.some(has)) fail(['taxonomy', 'lookup'], 'taxonomy.lookup needs a taxonomy operation')
    if (has('taxonomy.get_attributes') !== m.taxonomy.requiredAttributes) fail(['taxonomy', 'requiredAttributes'], 'requiredAttributes and taxonomy.get_attributes go together')
    if (has('taxonomy.get_conditions') !== m.taxonomy.conditions) fail(['taxonomy', 'conditions'], 'conditions and taxonomy.get_conditions go together')
    if (has('taxonomy.get_policies') !== (m.taxonomy.policyKinds.length > 0)) fail(['taxonomy', 'policyKinds'], 'policyKinds and taxonomy.get_policies go together')
    if (m.listing.requiresCategory && !has('taxonomy.search_categories') && !has('taxonomy.get_category')) fail(['listing', 'requiresCategory'], 'requiresCategory needs a category lookup')
    m.accountFields.forEach((f, i) => {
      if (f.kind === 'select' && (f.options?.length ?? 0) === 0) fail(['accountFields', i, 'options'], 'a select field needs options')
      if (f.kind !== 'select' && f.options) fail(['accountFields', i, 'options'], 'only a select field has options')
    })
    if (new Set(m.accountFields.map((f) => f.key)).size !== m.accountFields.length) fail(['accountFields'], 'account field keys must be unique')
  })

export type CapabilityManifest = z.infer<typeof capabilityManifestSchema>

/** Does the manifest declare the operation? The single gate the core uses. */
export const supportsOperation = (manifest: Pick<CapabilityManifest, 'operations'>, operation: AdapterOperation): boolean =>
  manifest.operations.includes(operation)

export type ManifestParse = { readonly ok: true; readonly manifest: CapabilityManifest } | { readonly ok: false; readonly problems: readonly string[] }

/** Validates unknown data (for example a stored `capabilities` object) without throwing. */
export function parseManifest(input: unknown): ManifestParse {
  const parsed = capabilityManifestSchema.safeParse(input)
  if (parsed.success) return { ok: true, manifest: parsed.data }
  return { ok: false, problems: parsed.error.issues.map((i) => `${i.path.join('.') || '$'}: ${i.message}`) }
}

/** The manifest as plain JSON (what is stored and sent to the UI). It is already serialisable; this deep-clones. */
export const manifestToJSON = (manifest: CapabilityManifest): unknown => JSON.parse(JSON.stringify(manifest))
