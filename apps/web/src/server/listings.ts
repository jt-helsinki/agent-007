import { createServerFn } from '@tanstack/react-start'
import { getDb, type WorkspaceInfo } from '@marketplace/db'
import { requireAuth } from './auth-middleware'
import { mapErrors } from './fn-errors'
import * as L from './listings.core'
import {
  approveRevisionsInput, batchIdInput, flatListingsInput, listingIdInput, listingIdsInput, listingMatrixInput, prepareListingsInput, previewCommandsInput, requestCommandsInput,
  revisionIdInput, updateOverridesInput,
} from './listing-schemas'
import { requireWorkspace } from './workspace-middleware'

// Listing matrix, channel overrides and listing commands (task M04). Contract: docs/ui-data-contract.md. EVERY function lists requireAuth AND
// requireWorkspace (test/server-fn-guard.test.ts fails otherwise); the workspace is `context.workspace`, never input. None of them calls a
// marketplace: the commands only QUEUE work for the worker (M05).

const ctxOf = (context: { user: { id: string }; workspace: WorkspaceInfo }) => ({ userId: context.user.id, workspace: context.workspace })

/** The matrix page: account columns from the enabled accounts and their stored manifests, a cell for every product and column. */
export const getListingMatrix = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listingMatrixInput)
  .handler(({ data, context }) => mapErrors('getListingMatrix', async () => L.getListingMatrixCore(getDb(), ctxOf(context), data)))

/** One row per listing (many accounts). */
export const listListings = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(flatListingsInput)
  .handler(({ data, context }) => mapErrors('listListings', async () => L.listListingsCore(getDb(), ctxOf(context), data)))

/** The channel override panel of one listing: inherited vs overridden fields, validation, approval, revisions. */
export const getListingChannel = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listingIdInput)
  .handler(({ data, context }) => mapErrors('getListingChannel', async () => L.getListingChannelCore(getDb(), ctxOf(context), data.listingId)))

/** One approved revision exactly as it was approved, with its validation snapshot. */
export const getListingRevision = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(revisionIdInput)
  .handler(({ data, context }) => mapErrors('getListingRevision', async () => L.getRevisionSnapshotCore(getDb(), ctxOf(context), data.revisionId)))

/** Creates the empty listing of a product on each named account (idempotent). */
export const prepareListings = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(prepareListingsInput)
  .handler(({ data, context }) => mapErrors('prepareListings', async () => L.prepareListingsCore(getDb(), ctxOf(context), data)))

/** Version-checked edit of the channel overrides: `{ ok: false, code: 'version_conflict', latest }` or `{ ok: false, code: 'invalid_override', issues }` instead of a write. */
export const updateListingOverrides = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(updateOverridesInput)
  .handler(({ data, context }) => mapErrors('updateListingOverrides', async () => L.updateListingOverridesCore(getDb(), ctxOf(context), data)))

/** Live local validation (nothing is stored) of the named listings: issues, approval status and available actions. */
export const validateListings = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(listingIdsInput)
  .handler(({ data, context }) => mapErrors('validateListings', async () => L.validateListingsCore(getDb(), ctxOf(context), data.listingIds)))

/** Approves the current payload of each named listing as an immutable revision with its validation snapshot. */
export const approveListingRevisions = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(approveRevisionsInput)
  .handler(({ data, context }) => mapErrors('approveListingRevisions', async () => L.approveRevisionsCore(getDb(), ctxOf(context), data)))

/** Bulk preview: per target what publish, update or delist would do and why not. Writes nothing. */
export const previewListingCommands = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(previewCommandsInput)
  .handler(({ data, context }) => mapErrors('previewListingCommands', async () => L.previewCommandsCore(getDb(), ctxOf(context), data)))

/** Queues publish, update or delist for the explicitly selected listings; the answer is per target, `batchId` reads the outcomes later. */
export const requestListingCommands = createServerFn({ method: 'POST' })
  .middleware([requireAuth, requireWorkspace])
  .validator(requestCommandsInput)
  .handler(({ data, context }) => mapErrors('requestListingCommands', async () => L.requestCommandsCore(getDb(), ctxOf(context), data)))

/** Per-target outcomes of a batch (poll until `done`). */
export const getListingBatchResults = createServerFn({ method: 'GET' })
  .middleware([requireAuth, requireWorkspace])
  .validator(batchIdInput)
  .handler(({ data, context }) => mapErrors('getListingBatchResults', async () => L.getBatchResultsCore(getDb(), ctxOf(context), data.batchId)))
