// A SAMPLE adapter for docs/writing-an-adapter.md (task M06): the smallest useful provider. It is compiled by `tsc` and run through the
// reusable contract suite by test/sample-adapter.test.ts, so the guide cannot drift from the contract. It talks to nothing: a real
// adapter replaces the `Map` with HTTP calls to the provider (through an injected client) and keeps everything else.
import { canonicalJson } from '@marketplace/domain'
import { buildReport, checkDraftAgainstManifest, err, ok, type AccountContext, type CapabilityManifest, type ListingDraft, type MarketplaceAdapter, type RemoteListing } from '../src/index.ts'

export const SAMPLE_KEY = 'sample_shop'

// 1. Describe the provider. Declare ONLY what it can do: the registry refuses a mismatch with the methods below.
export const SAMPLE_MANIFEST: CapabilityManifest = {
  schemaVersion: 1,
  key: SAMPLE_KEY,
  version: '0.1.0',
  displayName: 'Sample shop',
  operations: ['auth.health', 'listing.validate', 'listing.create', 'listing.get'],
  environments: ['mock'],
  regions: [],
  requiresRegion: false,
  accountFields: [],
  auth: { methods: ['api_key'], scopes: [], refreshableTokens: false },
  listing: { modes: ['fixed_price'], requiresCategory: false, requiresCondition: false, nativeIdempotency: false, inventoryUpdate: false },
  limits: {
    titleMaxLength: 40,
    descriptionMaxLength: 500,
    quantityMin: 1,
    quantityMax: 10,
    currencies: ['EUR'],
    images: { max: 1, maxBytes: 1_000_000, mimeTypes: ['image/jpeg'] },
    video: { max: 0, maxBytes: 1, mimeTypes: [] },
  },
  taxonomy: { lookup: 'none', requiredAttributes: false, conditions: false, policyKinds: [] },
  orders: { polling: false, webhookTopics: [], maxPageSize: 1, buyerData: 'none' },
  rateLimits: {},
}

type Stored = { listing: RemoteListing; fingerprint: string }

// 2. Implement exactly those operations. Return a Result (never throw for provider or user problems); use err(code) so flags and text are right.
export function createSampleAdapter(now: () => Date = () => new Date(0)): MarketplaceAdapter & { readonly size: () => number } {
  const listings = new Map<string, RemoteListing>()
  const keys = new Map<string, Stored>()
  let next = 0
  return {
    manifest: SAMPLE_MANIFEST,
    size: () => listings.size,
    async checkHealth() {
      return ok({ status: 'healthy' as const, checkedAt: now().toISOString(), accessExpiresAt: null, missingScopes: [], reason: null })
    },
    async validateListing(_ctx: AccountContext, draft: ListingDraft) {
      return ok(buildReport(checkDraftAgainstManifest(SAMPLE_MANIFEST, draft), now().toISOString()))
    },
    async createListing(_ctx, input) {
      // Idempotency: the same key and the same input returns the recorded outcome; the same key with other input is refused.
      const fingerprint = canonicalJson({ draft: input.draft, publish: input.publish })
      const known = keys.get(input.idempotencyKey)
      if (known) return known.fingerprint === fingerprint ? ok({ listing: known.listing, replayed: true }) : err('conflict', { message: 'The idempotency key was used for a different request.' })
      const problems = checkDraftAgainstManifest(SAMPLE_MANIFEST, input.draft).filter((i) => i.severity === 'error')
      if (problems.length > 0) return err('validation_rejected', { issues: problems })
      next += 1
      const listing: RemoteListing = {
        ref: { listingId: `S-${next}`, offerId: null },
        state: input.publish ? 'active' : 'draft',
        remoteRevision: `s${next}`,
        url: null,
        title: input.draft.title,
        price: input.draft.price,
        quantity: input.draft.quantity,
        categoryId: null,
        publishedAt: input.publish ? now().toISOString() : null,
        endedAt: null,
        observedAt: now().toISOString(),
      }
      listings.set(listing.ref.listingId, listing)
      keys.set(input.idempotencyKey, { listing, fingerprint })
      return ok({ listing, replayed: false })
    },
    async getListing(_ctx, input) {
      const found = listings.get(input.ref.listingId)
      return found ? ok(found) : err('not_found', { message: 'The listing does not exist.' })
    },
  }
}

export function sampleContext(overrides: Partial<AccountContext['scope']> = {}): AccountContext {
  return { accountId: '00000000-0000-4000-8000-0000000000c1', scope: { providerKey: SAMPLE_KEY, externalAccountId: 'sample-1', region: null, environment: 'mock', credentialRef: 'sample-vault:sample-1:v1', grantedScopes: [], ...overrides } }
}

export function sampleDraft(n: number): ListingDraft {
  return {
    productId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    sku: `SM-${n}`,
    mode: 'fixed_price',
    title: `Sample item ${n}`,
    description: 'A sample listing.',
    price: { minor: '999', currency: 'EUR' },
    quantity: 1,
    categoryId: null,
    condition: null,
    attributes: {},
    policies: {},
    images: [],
    video: [],
    providerFields: {},
  }
}
