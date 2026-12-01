// Reconcile (task M01): fetch the OBSERVED remote state of a bounded set of listings and orders so the core can compare it with the
// desired state, resolve `timeout_after_write` outcomes and detect drift. Per-item errors do not fail the batch.
import { z } from 'zod'
import { isoTimestampSchema, remoteIdSchema } from './common.ts'
import { adapterErrorSchema } from './errors.ts'
import { remoteListingSchema, remoteRefSchema } from './listings.ts'
import { orderSchema } from './orders.ts'

export const MAX_RECONCILE_ITEMS = 100

export const reconcileListingsInputSchema = z.strictObject({ refs: z.array(remoteRefSchema).min(1).max(MAX_RECONCILE_ITEMS) })
export const reconcileOrdersInputSchema = z.strictObject({ externalOrderIds: z.array(remoteIdSchema).min(1).max(MAX_RECONCILE_ITEMS) })

const itemError = adapterErrorSchema
export const reconciledListingSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('found'), ref: remoteRefSchema, listing: remoteListingSchema }),
  z.strictObject({ outcome: z.literal('missing'), ref: remoteRefSchema }),
  z.strictObject({ outcome: z.literal('error'), ref: remoteRefSchema, error: itemError }),
])
export const reconciledOrderSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('found'), externalOrderId: remoteIdSchema, order: orderSchema }),
  z.strictObject({ outcome: z.literal('missing'), externalOrderId: remoteIdSchema }),
  z.strictObject({ outcome: z.literal('error'), externalOrderId: remoteIdSchema, error: itemError }),
])

export const reconcileListingsResultSchema = z.strictObject({ observedAt: isoTimestampSchema, items: z.array(reconciledListingSchema).max(MAX_RECONCILE_ITEMS) })
export const reconcileOrdersResultSchema = z.strictObject({ observedAt: isoTimestampSchema, items: z.array(reconciledOrderSchema).max(MAX_RECONCILE_ITEMS) })
export type ReconcileListingsResult = z.infer<typeof reconcileListingsResultSchema>
export type ReconcileOrdersResult = z.infer<typeof reconcileOrdersResultSchema>
