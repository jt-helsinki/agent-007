// Handlers of `listing.publish`, `listing.update` and `listing.delist` (task M05). The work is in `../listings/execute.ts`.
import { executeListingCommand } from '../listings/execute.ts'
import type { TaskHandler } from './types.ts'

export const listingPublish: TaskHandler<'listing.publish'> = (payload, context) => executeListingCommand(payload, context)
export const listingUpdate: TaskHandler<'listing.update'> = (payload, context) => executeListingCommand(payload, context)
export const listingDelist: TaskHandler<'listing.delist'> = (payload, context) => executeListingCommand(payload, context)
