// The server functions the Listings screens call, as one injectable object (type only; no server import here, so DOM tests run the
// real components against a fake). The browser wiring is `listings-api.browser.ts`.
import type {
  ApproveResultDto, BatchResultsDto, CellDto, ChannelDto, CommandTargetResultDto, FlatListingsDto, ListingMatrixDto, PrepareResultDto, RevisionSnapshotDto, UpdateOverridesResultDto,
} from '@/server/listing-dto'
import type { flatListingsInput, listingMatrixInput } from '@/server/listing-schemas'
import type { z } from 'zod'
import type { ListingCommand } from '@marketplace/domain'

export type EndReasonValue = 'sold_elsewhere' | 'out_of_stock' | 'owner_request' | 'other'

export type ListingsApi = {
  matrix: (input: z.input<typeof listingMatrixInput>) => Promise<ListingMatrixDto>
  flat: (input: z.input<typeof flatListingsInput>) => Promise<FlatListingsDto>
  channel: (listingId: string) => Promise<ChannelDto>
  revision: (revisionId: string) => Promise<RevisionSnapshotDto>
  prepare: (input: { productId: string; accountIds: string[] }) => Promise<{ results: PrepareResultDto[] }>
  updateOverrides: (input: { listingId: string; expectedVersion: number; patch: Record<string, unknown> }) => Promise<UpdateOverridesResultDto>
  validate: (listingIds: string[]) => Promise<{ items: CellDto[] }>
  approve: (targets: { listingId: string; expectedPayloadHash: string }[]) => Promise<{ results: ApproveResultDto[] }>
  preview: (input: { command: ListingCommand; targets: { listingId: string }[] }) => Promise<{ results: CommandTargetResultDto[] }>
  request: (input: { command: ListingCommand; targets: { listingId: string }[]; reason?: EndReasonValue; batchId: string }) => Promise<{ batchId: string; results: CommandTargetResultDto[] }>
  batch: (batchId: string) => Promise<BatchResultsDto>
}
