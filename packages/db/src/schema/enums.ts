import { pgEnum } from 'drizzle-orm/pg-core'

// Closed state machines of docs/architecture.md section 6 are Postgres enums. Everything else with a fixed set of values is
// text plus a named CHECK constraint: a CHECK can be replaced in an ordinary migration transaction, whereas an enum value
// can be added but never removed, and ALTER TYPE ... ADD VALUE cannot be used in the transaction that adds it.
export const productStatus = pgEnum('product_status', ['UNLISTED', 'LISTED', 'SOLD'])
export const listingDesiredState = pgEnum('listing_desired_state', ['active', 'inactive'])
export const listingObservedState = pgEnum('listing_observed_state', ['unknown', 'draft', 'active', 'inactive', 'sold'])
export const listingOperationState = pgEnum('listing_operation_state', ['idle', 'publishing', 'updating', 'delisting', 'failed'])
