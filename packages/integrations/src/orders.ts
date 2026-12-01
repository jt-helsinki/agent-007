// Orders (task M01): list and get with cursor pagination. Normalised statuses reuse the domain vocabularies (payment, cancellation,
// fulfilment). Buyer data is MINIMISED: no name, address, email or phone ever enters the contract (the schemas are strict, so an
// extra field is refused, not stored). Shipping details a seller needs to fulfil an order stay at the provider.
import { CANCELLATION_STATES, FULFILMENT_STATES, PAYMENT_STATES } from '@marketplace/domain'
import { z } from 'zod'
import { countryCodeSchema, isoTimestampSchema, moneySchema, pageRequestSchema, pageSchema, remoteIdSchema } from './common.ts'

export const listOrdersInputSchema = z.strictObject({
  page: pageRequestSchema.optional(),
  /** Only orders changed at or after this instant (the caller applies its overlap window). */
  updatedSince: isoTimestampSchema.optional(),
})
export const getOrderInputSchema = z.strictObject({ externalOrderId: remoteIdSchema })

export const orderLineSchema = z.strictObject({
  externalLineId: remoteIdSchema,
  externalListingId: remoteIdSchema.nullable(),
  sku: z.string().min(1).max(100).nullable(),
  title: z.string().max(500),
  quantity: z.number().int().min(1).max(1_000_000),
  unitPrice: moneySchema,
})

export const orderBuyerSchema = z.strictObject({
  /** Opaque buyer reference or public handle, for grouping repeat orders. Never a real name or contact detail. */
  ref: z.string().min(1).max(100).regex(/^[A-Za-z0-9_.:-]+$/).nullable(),
  countryCode: countryCodeSchema.nullable(),
})

export const orderSchema = z
  .strictObject({
    externalOrderId: remoteIdSchema,
    payment: z.enum(PAYMENT_STATES),
    cancellation: z.enum(CANCELLATION_STATES),
    fulfilment: z.enum(FULFILMENT_STATES),
    placedAt: isoTimestampSchema,
    paidAt: isoTimestampSchema.nullable(),
    updatedAt: isoTimestampSchema,
    total: moneySchema,
    lines: z.array(orderLineSchema).min(1).max(200),
    buyer: orderBuyerSchema,
  })
  .refine((o) => new Set(o.lines.map((l) => l.externalLineId)).size === o.lines.length, { message: 'line ids must be unique within an order', path: ['lines'] })
  .refine((o) => o.payment === 'pending' || o.payment === 'failed' || o.paidAt !== null, { message: 'a paid order needs paidAt', path: ['paidAt'] })
export type NormalizedOrder = z.infer<typeof orderSchema>
export const orderPageSchema = pageSchema(orderSchema)
