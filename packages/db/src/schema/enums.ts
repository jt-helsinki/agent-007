import { pgEnum } from 'drizzle-orm/pg-core'
import { LISTING_DESIRED_STATES, LISTING_OBSERVED_STATES, LISTING_OPERATION_STATES, PRODUCT_STATUSES } from '@marketplace/domain'

// Closed state machines of docs/architecture.md section 6 are Postgres enums. Everything else with a fixed set of values is
// text plus a named CHECK constraint: a CHECK can be replaced in an ordinary migration transaction, whereas an enum value
// can be added but never removed, and ALTER TYPE ... ADD VALUE cannot be used in the transaction that adds it.
export const productStatus = pgEnum('product_status', PRODUCT_STATUSES)
export const listingDesiredState = pgEnum('listing_desired_state', LISTING_DESIRED_STATES)
export const listingObservedState = pgEnum('listing_observed_state', LISTING_OBSERVED_STATES)
export const listingOperationState = pgEnum('listing_operation_state', LISTING_OPERATION_STATES)
