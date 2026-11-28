// Input schemas of the product server functions. Imported by the server-function files (and so by the browser bundle, which keeps the
// validator): only zod and the PURE domain package may be imported here, never the database or Node modules.
import { canonicalJson, moneyFromJSON, PRODUCT_STATUSES, REVIEW_STATUSES, type Money } from '@marketplace/domain'
import { z } from 'zod'

const text = (max: number) => z.string().trim().min(1).max(max)
/** Optional text: absent = unchanged/none, empty or blank = null. */
const optionalText = (max: number) =>
  z.string().trim().max(max).transform((v) => (v === '' ? null : v)).nullable().optional()

/** Wire money `{ minor: "1234", currency: "EUR" }`: decimal string (never a number), known currency, int64, not negative. */
export const moneyInput = z
  .strictObject({ minor: z.string().max(25), currency: z.string().length(3) })
  .transform((value, ctx): Money => {
    try {
      const parsed = moneyFromJSON(value)
      if (parsed.minor < 0n) throw new Error('negative')
      return parsed
    } catch {
      ctx.addIssue({ code: 'custom', message: 'invalid_money' })
      return z.NEVER
    }
  })

/** Attributes are canonical-JSON compatible (strings, booleans, safe integers, null, arrays, objects: NO floats), at most 16 KiB. */
export const attributesInput = z
  .record(z.string().min(1).max(60), z.unknown())
  .superRefine((value, ctx) => {
    try {
      canonicalJson(value)
      if (JSON.stringify(value).length > 16 * 1024) throw new Error('too_large')
      if (Object.keys(value).length > 50) throw new Error('too_many')
    } catch {
      ctx.addIssue({ code: 'custom', message: 'invalid_attributes' })
    }
  })

const keywordsInput = z
  .array(text(60))
  .max(50)
  .transform((list) => [...new Set(list)])

const currencyInput = z.string().regex(/^[A-Z]{3}$/)
const uuid = z.uuid()

export const skuInput = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)

export const listProductsInput = z.strictObject({
  search: z.string().trim().max(200).optional(),
  statuses: z.array(z.enum(PRODUCT_STATUSES)).max(3).optional(),
  categories: z.array(z.string().max(100)).max(20).optional(),
  conditions: z.array(z.string().max(60)).max(20).optional(),
  reviewStatuses: z.array(z.enum(REVIEW_STATUSES)).max(3).optional(),
  archived: z.enum(['exclude', 'only', 'include']).optional(),
  sort: z.enum(['created', 'updated', 'sku', 'title', 'price', 'stock']).optional(),
  direction: z.enum(['asc', 'desc']).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
})
export type ListProductsInput = z.input<typeof listProductsInput>

export const productIdInput = z.strictObject({ id: uuid })

export const createProductInput = z.strictObject({
  sku: skuInput.optional(),
  originalTitle: text(200),
  title: optionalText(200),
  description: optionalText(10_000),
  keywords: keywordsInput.optional(),
  category: optionalText(100),
  condition: optionalText(60),
  attributes: attributesInput.optional(),
  cost: moneyInput.nullable().optional(),
  defaultPrice: moneyInput.nullable().optional(),
  currency: currencyInput.optional(),
  location: optionalText(100),
  initialStock: z.number().int().min(0).max(1_000_000).optional(),
})
export type CreateProductInput = z.input<typeof createProductInput>

export const productPatchInput = z
  .strictObject({
    originalTitle: text(200),
    title: optionalText(200),
    description: optionalText(10_000),
    keywords: keywordsInput,
    category: optionalText(100),
    condition: optionalText(60),
    attributes: attributesInput,
    cost: moneyInput.nullable(),
    defaultPrice: moneyInput.nullable(),
    currency: currencyInput,
    location: optionalText(100),
  })
  .partial()
  .refine((patch) => Object.values(patch).some((v) => v !== undefined), { message: 'empty_patch' })

export const updateProductInput = z.strictObject({
  id: uuid,
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  patch: productPatchInput,
})
export type UpdateProductInput = z.input<typeof updateProductInput>

export const auditListInput = z.strictObject({
  productId: uuid,
  page: z.number().int().min(1).max(100_000).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
})

export const reorderImagesInput = z.strictObject({ productId: uuid, orderedImageIds: z.array(uuid).max(24) })
export const imageRefInput = z.strictObject({ productId: uuid, imageId: uuid })
export const productImagesInput = z.strictObject({ productId: uuid })
