// The normalised listing draft: the provider-neutral shape the core hands an adapter (derived from an approved listing revision).
// Provider-specific fields travel in `providerFields` (schema-driven, see the manifest) and in `attributes`; the core never
// interprets them. Media is referenced by image id: the adapter reads bytes through a media reader it is constructed with.
import { z } from 'zod'
import { machineCodeSchema, moneySchema, remoteIdSchema } from './common.ts'
import { LISTING_MODES, POLICY_KINDS } from './manifest.ts'

const attributeValue = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.array(z.string().max(500)).max(50)])

export const draftMediaSchema = z.strictObject({
  imageId: z.uuid(),
  mimeType: z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/),
  bytes: z.number().int().min(1).max(2 ** 40),
  width: z.number().int().min(1).max(100_000).optional(),
  height: z.number().int().min(1).max(100_000).optional(),
})
export type DraftMedia = z.infer<typeof draftMediaSchema>

export const listingDraftSchema = z.strictObject({
  productId: z.uuid(),
  sku: z.string().min(1).max(100).regex(/^[\x21-\x7e]+$/),
  mode: z.enum(LISTING_MODES),
  title: z.string().max(500),
  description: z.string().max(100_000),
  price: moneySchema,
  quantity: z.number().int().min(0).max(1_000_000),
  categoryId: remoteIdSchema.nullable(),
  /** Normalised condition code from the provider's `getConditions` (null: none chosen). */
  condition: machineCodeSchema.or(remoteIdSchema).nullable(),
  attributes: z.record(z.string().min(1).max(100), attributeValue),
  /** Business policy ids by kind (shipping, returns, ...), from `getPolicies`. */
  policies: z.partialRecord(z.enum(POLICY_KINDS), remoteIdSchema),
  images: z.array(draftMediaSchema).max(100),
  video: z.array(draftMediaSchema).max(10),
  providerFields: z.record(z.string().min(1).max(100), z.json()),
})
export type ListingDraft = z.infer<typeof listingDraftSchema>

/** A partial change of a draft (everything but identity). */
export const listingPatchSchema = z
  .strictObject({
    mode: listingDraftSchema.shape.mode,
    title: listingDraftSchema.shape.title,
    description: listingDraftSchema.shape.description,
    price: listingDraftSchema.shape.price,
    quantity: listingDraftSchema.shape.quantity,
    categoryId: listingDraftSchema.shape.categoryId,
    condition: listingDraftSchema.shape.condition,
    attributes: listingDraftSchema.shape.attributes,
    policies: listingDraftSchema.shape.policies,
    images: listingDraftSchema.shape.images,
    video: listingDraftSchema.shape.video,
    providerFields: listingDraftSchema.shape.providerFields,
  })
  .partial()
  .refine((p) => Object.keys(p).length > 0, 'a patch must change something')
export type ListingPatch = z.infer<typeof listingPatchSchema>
