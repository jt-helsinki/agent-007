import { z } from 'zod'

// The shape of ONE element of `product_images.variants` (jsonb array), written by the upload path (task I05) and by the derivative
// worker (C03), read by the image route. Documented in docs/storage.md. It lives here, not in @marketplace/domain, because the
// domain package may not depend on Zod (a purity test enforces that); the TypeScript type is inferred from the schema.
//
// `variant` is an open name (`thumb-320`, `web-1600`, later ones) so a new variant needs no schema change; `key` is the storage key of
// the derivative; `bytes` is the SIZE of the file in bytes (like product_images.bytes), never content; `recipe` says how the bytes were
// made (see deriveImage), so stale derivatives can be found after a codec upgrade.
export const imageVariantSchema = z.strictObject({
  variant: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  key: z.string().min(1).max(512),
  mime: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  width: z.number().int().min(1).max(12000),
  height: z.number().int().min(1).max(12000),
  bytes: z.number().int().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  recipe: z.string().min(1).max(200),
})
export type ImageVariant = z.infer<typeof imageVariantSchema>

export const imageVariantsSchema = z
  .array(imageVariantSchema)
  .max(8)
  .refine((list) => new Set(list.map((v) => v.variant)).size === list.length, { message: 'duplicate variant name' })

/** Parses the jsonb of a row. A row whose variants do not match the schema is treated as having none (never trusted for a key). */
export function parseImageVariants(value: unknown): ImageVariant[] {
  const parsed = imageVariantsSchema.safeParse(value)
  return parsed.success ? parsed.data : []
}
