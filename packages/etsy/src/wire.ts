// Etsy response shapes (task E04): ONLY the fields the adapter reads, from the official OpenAPI spec (docs/etsy-adapter.md lists the schema
// names). Everything is optional and lenient (unknown fields are ignored) because the spec marks no field required on responses; what the
// adapter needs is checked where it is used, and a missing field is `internal`, never a guess.
import { z } from 'zod'

const int = z.number().int()
export const moneySchema = z.object({ amount: int, divisor: int.min(1), currency_code: z.string().min(3).max(3) })
export type EtsyMoney = z.infer<typeof moneySchema>

export const LISTING_STATES = ['active', 'inactive', 'sold_out', 'draft', 'removed', 'expired'] as const

export const listingSchema = z.object({
  listing_id: int,
  state: z.string(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  quantity: int.nullish(),
  price: moneySchema.nullish(),
  url: z.string().nullish(),
  taxonomy_id: int.nullish(),
  shop_id: int.nullish(),
  shipping_profile_id: int.nullish(),
  return_policy_id: int.nullish(),
  readiness_state_id: int.nullish(),
  who_made: z.string().nullish(),
  when_made: z.string().nullish(),
  is_supply: z.boolean().nullish(),
  tags: z.array(z.string()).nullish(),
  materials: z.array(z.string()).nullish(),
  skus: z.array(z.string()).nullish(),
  created_timestamp: int.nullish(),
  creation_timestamp: int.nullish(),
  updated_timestamp: int.nullish(),
  last_modified_timestamp: int.nullish(),
  state_timestamp: int.nullish(),
  original_creation_timestamp: int.nullish(),
  ending_timestamp: int.nullish(),
})
export type EtsyListing = z.infer<typeof listingSchema>
export const listingsSchema = z.object({ count: int.nullish(), results: z.array(listingSchema) })

export const offeringSchema = z.object({
  offering_id: int.nullish(),
  quantity: int,
  is_enabled: z.boolean(),
  is_deleted: z.boolean().nullish(),
  price: moneySchema,
  readiness_state_id: int.nullish(),
})
export const propertyValueSchema = z.object({
  property_id: int,
  property_name: z.string().nullish(),
  scale_id: int.nullish(),
  scale_name: z.string().nullish(),
  value_ids: z.array(int),
  values: z.array(z.string()),
})
export const productSchema = z.object({
  product_id: int.nullish(),
  sku: z.string().nullish(),
  is_deleted: z.boolean().nullish(),
  offerings: z.array(offeringSchema),
  property_values: z.array(propertyValueSchema),
})
export const inventorySchema = z.object({
  products: z.array(productSchema),
  price_on_property: z.array(int).nullish(),
  quantity_on_property: z.array(int).nullish(),
  sku_on_property: z.array(int).nullish(),
  readiness_state_on_property: z.array(int).nullish(),
})
export type EtsyInventory = z.infer<typeof inventorySchema>

export const imageSchema = z.object({ listing_image_id: int, rank: int.nullish() })
export const imagesSchema = z.object({ count: int.nullish(), results: z.array(imageSchema) })

export const selfSchema = z.object({ user_id: int, shop_id: int })
export const shopSchema = z.object({ shop_id: int, shop_name: z.string().nullish(), currency_code: z.string().nullish(), user_id: int.nullish() })

export const taxonomyNodeSchema: z.ZodType<TaxonomyNode> = z.lazy(() =>
  z.object({ id: int, level: int.nullish(), name: z.string(), parent_id: int.nullish(), children: z.array(taxonomyNodeSchema).nullish() }),
)
export type TaxonomyNode = { id: number; level?: number | null | undefined; name: string; parent_id?: number | null | undefined; children?: TaxonomyNode[] | null | undefined }
export const taxonomyNodesSchema = z.object({ count: int.nullish(), results: z.array(taxonomyNodeSchema) })

export const taxonomyPropertySchema = z.object({
  property_id: int,
  name: z.string().nullish(),
  display_name: z.string().nullish(),
  is_required: z.boolean(),
  supports_attributes: z.boolean().nullish(),
  is_multivalued: z.boolean().nullish(),
  possible_values: z.array(z.object({ value_id: int.nullish(), name: z.string() })).nullish(),
})
export type TaxonomyProperty = z.infer<typeof taxonomyPropertySchema>
export const taxonomyPropertiesSchema = z.object({ count: int.nullish(), results: z.array(taxonomyPropertySchema) })

export const shippingProfilesSchema = z.object({ results: z.array(z.object({ shipping_profile_id: int, title: z.string().nullish() })) })
export const processingProfilesSchema = z.object({
  results: z.array(z.object({ readiness_state_id: int, readiness_state: z.string().nullish(), min_processing_days: int.nullish(), max_processing_days: int.nullish(), processing_days_display_label: z.string().nullish() })),
})
export const returnPoliciesSchema = z.object({
  results: z.array(z.object({ return_policy_id: int, accepts_returns: z.boolean().nullish(), accepts_exchanges: z.boolean().nullish(), return_deadline: int.nullish() })),
})

export const transactionSchema = z.object({
  transaction_id: int,
  title: z.string().nullish(),
  quantity: int,
  listing_id: int.nullish(),
  sku: z.string().nullish(),
  price: moneySchema,
  paid_timestamp: int.nullish(),
})
export const receiptSchema = z.object({
  receipt_id: int,
  status: z.string(),
  is_paid: z.boolean(),
  is_shipped: z.boolean().nullish(),
  buyer_user_id: int.nullish(),
  country_iso: z.string().nullish(),
  create_timestamp: int.nullish(),
  created_timestamp: int.nullish(),
  update_timestamp: int.nullish(),
  updated_timestamp: int.nullish(),
  grandtotal: moneySchema,
  transactions: z.array(transactionSchema),
  refunds: z.array(z.object({ amount: moneySchema.nullish() })).nullish(),
})
export type EtsyReceipt = z.infer<typeof receiptSchema>
export const receiptsSchema = z.object({ count: int.nullish(), results: z.array(receiptSchema) })

export const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: int.min(1),
  token_type: z.string().nullish(),
  scope: z.string().nullish(),
})
