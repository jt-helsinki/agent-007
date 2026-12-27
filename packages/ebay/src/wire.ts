// eBay response shapes (task E02): ONLY the fields the adapter reads, from the official OpenAPI contracts (schema names in docs/ebay-adapter.md). Lenient: the
// contracts mark nothing required on responses, so what the adapter needs is checked where it is used. The inventory item and the offer are `looseObject`s
// because createOrReplaceInventoryItem and updateOffer REPLACE the whole record ([D]): the adapter reads, changes what it owns and writes the rest back untouched.
import { z } from 'zod'

const int = z.number().int()
const str = z.string().nullish()

export const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: int.min(1).max(31_536_000),
  refresh_token: z.string().min(1).nullish(),
  refresh_token_expires_in: int.nullish(),
  scope: z.string().nullish(),
})

export const userSchema = z.object({ userId: z.string().regex(/^[\x21-\x7e]{1,200}$/) })

export const amountSchema = z.object({ currency: z.string().min(3).max(3), value: z.string().regex(/^-?\d{1,15}(\.\d{1,8})?$/) })
export type EbayAmount = z.infer<typeof amountSchema>

export const itemSchema = z.looseObject({
  sku: str,
  locale: str,
  condition: str,
  availability: z.looseObject({
    shipToLocationAvailability: z.looseObject({ quantity: int.nullish() }).nullish(),
  }).nullish(),
  product: z.looseObject({
    title: str,
    description: str,
    aspects: z.record(z.string(), z.array(z.string())).nullish(),
    imageUrls: z.array(z.string()).nullish(),
  }).nullish(),
})
export type EbayItem = z.infer<typeof itemSchema>
export const itemsSchema = z.object({ inventoryItems: z.array(itemSchema).nullish(), total: int.nullish() })

/** An offer id goes into URL paths: digits only (the contract's examples are numeric strings, [U] the real charset), so `../x`, `?` and `#` can never reach a path. */
export const offerIdSchema = z.string().regex(/^[0-9]{1,30}$/)

export const offerSchema = z.looseObject({
  offerId: offerIdSchema,
  sku: str,
  marketplaceId: str,
  format: str,
  status: str,
  categoryId: str,
  listingDescription: str,
  listingDuration: str,
  merchantLocationKey: str,
  availableQuantity: int.nullish(),
  listingPolicies: z.looseObject({ paymentPolicyId: str, fulfillmentPolicyId: str, returnPolicyId: str }).nullish(),
  pricingSummary: z.looseObject({ price: amountSchema.nullish() }).nullish(),
  listing: z.looseObject({ listingId: str, listingStatus: str, soldQuantity: int.nullish() }).nullish(),
})
export type EbayOffer = z.infer<typeof offerSchema>
export const offersSchema = z.object({ offers: z.array(offerSchema).nullish(), total: int.nullish() })

export const offerCreatedSchema = z.object({ offerId: offerIdSchema })
export const mediaSchema = z.object({ imageUrl: z.string().url().max(2000).startsWith('https://') })

export const categoryTreeIdSchema = z.object({ categoryTreeId: z.string().regex(/^[0-9A-Za-z_-]{1,40}$/) })
const categoryNode = z.object({ categoryId: z.string().min(1).max(40), categoryName: z.string().min(1) })
export type CategoryRef = z.infer<typeof categoryNode>
export const suggestionsSchema = z.object({
  categorySuggestions: z.array(z.object({ category: categoryNode, categoryTreeNodeAncestors: z.array(categoryNode).nullish() })).nullish(),
})
type TreeNode = { category: CategoryRef; leafCategoryTreeNode?: boolean | null | undefined; childCategoryTreeNodes?: TreeNode[] | null | undefined; parentCategoryTreeNodeHref?: string | null | undefined }
const treeNode: z.ZodType<TreeNode> = z.lazy(() => z.object({
  category: categoryNode,
  leafCategoryTreeNode: z.boolean().nullish(),
  childCategoryTreeNodes: z.array(treeNode).nullish(),
  parentCategoryTreeNodeHref: str,
}))
export const subtreeSchema = z.object({ categorySubtreeNode: treeNode })

export const aspectsSchema = z.object({
  aspects: z.array(z.object({
    localizedAspectName: z.string().min(1),
    aspectConstraint: z.object({
      aspectRequired: z.boolean().nullish(),
      aspectDataType: str,
      aspectMode: str,
      itemToAspectCardinality: str,
      aspectMaxLength: int.nullish(),
    }).nullish(),
    aspectValues: z.array(z.object({ localizedValue: z.string() })).nullish(),
  })).nullish(),
})
export type EbayAspect = NonNullable<z.infer<typeof aspectsSchema>['aspects']>[number]

const policyBase = { name: str, marketplaceId: str }
export const paymentPoliciesSchema = z.object({ paymentPolicies: z.array(z.object({ paymentPolicyId: z.string().min(1), ...policyBase })).nullish() })
export const fulfillmentPoliciesSchema = z.object({ fulfillmentPolicies: z.array(z.object({ fulfillmentPolicyId: z.string().min(1), ...policyBase })).nullish() })
export const returnPoliciesSchema = z.object({ returnPolicies: z.array(z.object({ returnPolicyId: z.string().min(1), ...policyBase })).nullish() })
export const locationsSchema = z.object({ locations: z.array(z.object({ merchantLocationKey: z.string().min(1), name: str })).nullish() })
export const programsSchema = z.object({ programs: z.array(z.object({ programType: str })).nullish() })

const address = z.object({ countryCode: str }).nullish()
export const orderSchema = z.object({
  orderId: z.string().min(1),
  creationDate: z.string().nullish(),
  lastModifiedDate: z.string().nullish(),
  orderPaymentStatus: str,
  orderFulfillmentStatus: str,
  cancelStatus: z.object({ cancelState: str }).nullish(),
  buyer: z.object({ username: str, buyerRegistrationAddress: z.object({ contactAddress: address }).nullish() }).nullish(),
  fulfillmentStartInstructions: z.array(z.object({ shippingStep: z.object({ shipTo: z.object({ contactAddress: address }).nullish() }).nullish() })).nullish(),
  pricingSummary: z.object({ total: amountSchema.nullish() }).nullish(),
  paymentSummary: z.object({ payments: z.array(z.object({ paymentDate: str })).nullish() }).nullish(),
  lineItems: z.array(z.object({
    lineItemId: z.string().min(1),
    legacyItemId: str,
    sku: str,
    title: str,
    quantity: int,
    lineItemCost: amountSchema.nullish(),
  })).nullish(),
})
export type EbayOrder = z.infer<typeof orderSchema>
export const ordersSchema = z.object({ orders: z.array(orderSchema).nullish(), total: int.nullish() })
