// Taxonomy lookups (task M01): normalised shapes for categories, required attributes, conditions and business policies. Identifiers are
// opaque provider strings; the core stores them and echoes them back, never parses them.
import { z } from 'zod'
import { pageRequestSchema, pageSchema, remoteIdSchema } from './common.ts'
import { POLICY_KINDS } from './manifest.ts'

export const searchCategoriesInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(200),
  parentId: remoteIdSchema.nullable().optional(),
  page: pageRequestSchema.optional(),
})
export type SearchCategoriesInput = z.infer<typeof searchCategoriesInputSchema>

export const categorySummarySchema = z.strictObject({
  id: remoteIdSchema,
  name: z.string().min(1).max(200),
  /** Names from the root down to this category. */
  path: z.array(z.string().min(1).max(200)).max(20),
  /** Listings can only be created in a leaf category. */
  leaf: z.boolean(),
})
export type CategorySummary = z.infer<typeof categorySummarySchema>
export const categoryPageSchema = pageSchema(categorySummarySchema)

export const getCategoryInputSchema = z.strictObject({ categoryId: remoteIdSchema })
export const categorySchema = categorySummarySchema.extend({ parentId: remoteIdSchema.nullable(), childIds: z.array(remoteIdSchema).max(500) }).strict()
export type Category = z.infer<typeof categorySchema>

export const ATTRIBUTE_KINDS = ['text', 'number', 'boolean', 'enum'] as const
export const attributeDefinitionSchema = z
  .strictObject({
    key: z.string().min(1).max(100),
    name: z.string().min(1).max(200),
    kind: z.enum(ATTRIBUTE_KINDS),
    required: z.boolean(),
    multiValued: z.boolean(),
    /** Allowed values of an `enum` attribute; for the others empty. A provider that accepts free text on an enum sets `allowCustomValues`. */
    allowedValues: z.array(z.string().min(1).max(500)).max(2000),
    allowCustomValues: z.boolean(),
    maxLength: z.number().int().min(1).max(100_000).nullable(),
  })
  .refine((a) => (a.kind === 'enum') === (a.allowedValues.length > 0 || a.allowCustomValues), { message: 'an enum attribute needs allowed values or custom values; others have none', path: ['allowedValues'] })
export type AttributeDefinition = z.infer<typeof attributeDefinitionSchema>
export const attributeListSchema = z.array(attributeDefinitionSchema).max(500)

export const getConditionsInputSchema = z.strictObject({ categoryId: remoteIdSchema.nullable().optional() })
export const conditionSchema = z.strictObject({ code: remoteIdSchema, label: z.string().min(1).max(200) })
export type Condition = z.infer<typeof conditionSchema>
export const conditionListSchema = z.array(conditionSchema).max(200)

export const getPoliciesInputSchema = z.strictObject({ kind: z.enum(POLICY_KINDS) })
export const policySchema = z.strictObject({
  id: remoteIdSchema,
  kind: z.enum(POLICY_KINDS),
  name: z.string().min(1).max(200),
  isDefault: z.boolean(),
})
export type Policy = z.infer<typeof policySchema>
export const policyListSchema = z.array(policySchema).max(500)
