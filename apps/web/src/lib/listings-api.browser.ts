import {
  approveListingRevisions, getListingBatchResults, getListingChannel, getListingMatrix, getListingRevision, listListings, prepareListings, previewListingCommands, requestListingCommands,
  updateListingOverrides, validateListings,
} from '../server/listings'
import type { ListingsApi } from './listings-api'

/** The real wiring: each function is a TanStack Start server function (requireAuth + requireWorkspace on the server). */
export const browserListingsApi: ListingsApi = {
  matrix: (data) => getListingMatrix({ data }),
  flat: (data) => listListings({ data }),
  channel: (listingId) => getListingChannel({ data: { listingId } }),
  revision: (revisionId) => getListingRevision({ data: { revisionId } }),
  prepare: (data) => prepareListings({ data }),
  updateOverrides: (data) => updateListingOverrides({ data }),
  validate: (listingIds) => validateListings({ data: { listingIds } }),
  approve: (targets) => approveListingRevisions({ data: { targets } }),
  preview: (data) => previewListingCommands({ data }),
  request: (data) => requestListingCommands({ data }),
  batch: (batchId) => getListingBatchResults({ data: { batchId } }),
}
