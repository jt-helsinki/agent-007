// Listing operations (task M01): create, update, end, relist, get, price and quantity. Every write carries an idempotency key and, for
// changes to an existing listing, the remote revision the caller last observed. A repeated key returns the first outcome
// (`replayed: true`) instead of acting twice; a stale revision is refused with `stale_revision`, never overwritten.
import { LISTING_OBSERVED_STATES } from '@marketplace/domain'
import { z } from 'zod'
import { isoTimestampSchema, moneySchema, pageRequestSchema, pageSchema, remoteIdSchema } from './common.ts'
import { listingDraftSchema, listingPatchSchema } from './draft.ts'

/** Idempotency key (see `@marketplace/domain` idempotency): stable for one intended change, reused on every retry. */
export const idempotencyKeySchema = z.string().min(8).max(255).regex(/^[\x21-\x7e]+$/, 'printable ASCII without spaces')

/** Remote identifiers. The offer id is kept separate from the listing id where the provider has both (data-model: external refs). */
export const remoteRefSchema = z.strictObject({ listingId: remoteIdSchema, offerId: remoteIdSchema.nullable() })
export type RemoteRef = z.infer<typeof remoteRefSchema>

/** Provider revision token (an etag, version number or update time) as an opaque string. */
export const remoteRevisionSchema = remoteIdSchema

export const remoteListingSchema = z.strictObject({
  ref: remoteRefSchema,
  /** The observed state vocabulary of the data model: unknown, draft, active, inactive, sold. */
  state: z.enum(LISTING_OBSERVED_STATES),
  remoteRevision: remoteRevisionSchema,
  url: z.url({ protocol: /^https?$/ }).max(2000).nullable(),
  title: z.string().max(500).nullable(),
  price: moneySchema.nullable(),
  quantity: z.number().int().min(0).max(1_000_000_000).nullable(),
  categoryId: remoteIdSchema.nullable(),
  publishedAt: isoTimestampSchema.nullable(),
  endedAt: isoTimestampSchema.nullable(),
  observedAt: isoTimestampSchema,
})
export type RemoteListing = z.infer<typeof remoteListingSchema>

export const listingWriteResultSchema = z.strictObject({
  listing: remoteListingSchema,
  /** True when the key had already been applied and this is its recorded outcome. */
  replayed: z.boolean(),
})
export type ListingWriteResult = z.infer<typeof listingWriteResultSchema>

const write = { idempotencyKey: idempotencyKeySchema }
const existing = { ...write, ref: remoteRefSchema, expectedRemoteRevision: remoteRevisionSchema }

export const createListingInputSchema = z.strictObject({ ...write, draft: listingDraftSchema, /** false: leave it as a draft at the provider. */ publish: z.boolean() })
export const updateListingInputSchema = z.strictObject({ ...existing, patch: listingPatchSchema })
export const endListingInputSchema = z.strictObject({ ...existing, reason: z.enum(['sold_elsewhere', 'out_of_stock', 'owner_request', 'other']) })
export const relistListingInputSchema = z.strictObject({ ...existing })
export const setPriceInputSchema = z.strictObject({ ...existing, price: moneySchema })
export const setQuantityInputSchema = z.strictObject({ ...existing, quantity: z.number().int().min(0).max(1_000_000) })
export const getListingInputSchema = z.strictObject({ ref: remoteRefSchema })

/** Task S04: one page of the account's listings in any state, ordered by listing id (a stable order, so a cursor survives concurrent edits). */
export const listListingsInputSchema = z.strictObject({ page: pageRequestSchema.optional() })
export const remoteListingPageSchema = pageSchema(remoteListingSchema)

export type CreateListingInput = z.infer<typeof createListingInputSchema>
export type UpdateListingInput = z.infer<typeof updateListingInputSchema>
export type EndListingInput = z.infer<typeof endListingInputSchema>
export type RelistListingInput = z.infer<typeof relistListingInputSchema>
export type SetPriceInput = z.infer<typeof setPriceInputSchema>
export type SetQuantityInput = z.infer<typeof setQuantityInputSchema>
export type GetListingInput = z.infer<typeof getListingInputSchema>
export type ListListingsInput = z.infer<typeof listListingsInputSchema>
