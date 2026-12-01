// Input schemas of the listing matrix, channel and command server functions (task M04). Imported by the server-function file, and so by the
// browser bundle: only zod and the PURE domain package may be imported here, never the database or Node modules. No schema carries a
// workspace id (the workspace is `context.workspace`).
import { CELL_STATES, CHANNEL_FIELDS, LISTING_COMMANDS, PRODUCT_STATUSES } from '@marketplace/domain'
import { z } from 'zod'

const uuid = z.uuid()
const ids = (max: number) => z.array(uuid).min(1).max(max)

/** Same list as `END_REASONS` in `@marketplace/db` (a test keeps them equal). */
export const END_REASON_VALUES = ['sold_elsewhere', 'out_of_stock', 'owner_request', 'other'] as const

const listingFilters = {
  accountIds: z.array(uuid).max(50).optional(),
  providerKeys: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/).max(40)).max(20).optional(),
  statuses: z.array(z.enum(PRODUCT_STATUSES)).max(3).optional(),
  categories: z.array(z.string().max(100)).max(20).optional(),
  conditions: z.array(z.string().max(60)).max(20).optional(),
  archived: z.enum(['exclude', 'only', 'include']).optional(),
  search: z.string().trim().max(200).optional(),
  listingStates: z.array(z.enum(CELL_STATES)).max(CELL_STATES.length).optional(),
  drift: z.enum(['any', 'drifted', 'clean']).optional(),
  direction: z.enum(['asc', 'desc']).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
}

export const listingMatrixInput = z.strictObject({
  ...listingFilters,
  sort: z.enum(['sku', 'title', 'created', 'updated']).optional(),
  pageSize: z.number().int().min(1).max(50).optional(),
})

export const flatListingsInput = z.strictObject({
  ...listingFilters,
  includeDisabledAccounts: z.boolean().optional(),
  sort: z.enum(['sku', 'title', 'updated', 'account']).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
})

export const listingIdInput = z.strictObject({ listingId: uuid })
export const revisionIdInput = z.strictObject({ revisionId: uuid })
export const batchIdInput = z.strictObject({ batchId: uuid })
export const listingIdsInput = z.strictObject({ listingIds: ids(200) })

export const prepareListingsInput = z.strictObject({ productId: uuid, accountIds: ids(50) })

/** The patch is `{ <channel field>: value | null }`; the domain (`normalizeOverridePatch`) validates every value and names unknown fields, so a wrong value comes back as a result, not a thrown error. */
export const updateOverridesInput = z.strictObject({
  listingId: uuid,
  expectedVersion: z.number().int().min(1).max(2_000_000_000),
  patch: z.record(z.string().max(40), z.unknown()).refine((p) => { const n = Object.keys(p).length; return n >= 1 && n <= CHANNEL_FIELDS.length + 5 }, 'invalid_patch'),
})

export const approveRevisionsInput = z.strictObject({
  targets: z.array(z.strictObject({ listingId: uuid, expectedPayloadHash: z.string().regex(/^[0-9a-fA-F]{64}$/) })).min(1).max(200),
})

const commandTargets = z.array(z.strictObject({ listingId: uuid, revisionId: uuid.optional() })).min(1).max(200)
export const previewCommandsInput = z.strictObject({ command: z.enum(LISTING_COMMANDS), targets: commandTargets })
export const requestCommandsInput = z.strictObject({
  command: z.enum(LISTING_COMMANDS),
  targets: commandTargets,
  /** Delist only; default `owner_request`. */
  reason: z.enum(END_REASON_VALUES).optional(),
  /** Optional: a client-generated uuid makes a retried HTTP call return the same batch (the intents are idempotent anyway). */
  batchId: uuid.optional(),
})
