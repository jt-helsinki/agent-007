// Closed value lists. The single owner of every fixed set of values: packages/db imports these tuples for its pgEnum and CHECK
// definitions (dependency direction db -> domain, never the reverse), and application code imports them for validation.
// Adding or removing a value here changes the database schema: run `pnpm db:generate` and append a migration.

// Closed state machines (Postgres enums in packages/db).
export const PRODUCT_STATUSES = ['UNLISTED', 'LISTED', 'SOLD'] as const
export const LISTING_DESIRED_STATES = ['active', 'inactive'] as const
export const LISTING_OBSERVED_STATES = ['unknown', 'draft', 'active', 'inactive', 'sold'] as const
export const LISTING_OPERATION_STATES = ['idle', 'publishing', 'updating', 'delisting', 'failed'] as const

// Every other fixed set (text plus a named CHECK in packages/db).
export const MEMBERSHIP_ROLES = ['owner', 'operator', 'viewer'] as const
export const REVIEW_STATUSES = ['draft', 'needs_review', 'approved'] as const
export const UPLOAD_STATES = ['pending', 'uploaded', 'failed'] as const
/** Task C09: what a product_images / telegram_files row holds. Videos are stored as originals only (no variants, no derive job). */
export const MEDIA_KINDS = ['image', 'video'] as const
export type MediaKind = (typeof MEDIA_KINDS)[number]
export const AI_STATUSES = ['pending', 'succeeded', 'failed'] as const
export const ACCOUNT_ENVIRONMENTS = ['mock', 'sandbox', 'production'] as const
export const ACCOUNT_HEALTH = ['unknown', 'healthy', 'degraded', 'failing', 'reauth_required'] as const
export const PAYMENT_STATES = ['pending', 'paid', 'partially_refunded', 'refunded', 'failed'] as const
export const CANCELLATION_STATES = ['none', 'requested', 'cancelled'] as const
export const FULFILMENT_STATES = ['unfulfilled', 'shipped', 'delivered', 'returned'] as const
export const MOVEMENT_REASONS = [
  'initial_stock', 'manual_adjustment', 'reservation', 'reservation_release', 'sale', 'cancellation', 'return_restock', 'correction',
] as const
export const FINANCIAL_ENTRY_TYPES = ['revenue', 'fee', 'refund', 'shipping', 'tax', 'adjustment'] as const
export const COMPLETENESS = ['complete', 'estimated', 'incomplete'] as const
export const EVENT_STATUSES = ['received', 'processing', 'processed', 'failed', 'ignored'] as const
export const CONFLICT_STATUSES = ['open', 'resolved', 'dismissed'] as const
export const SUBMISSION_STATES = ['collecting', 'finalised', 'product_created', 'failed', 'discarded'] as const
export const INTENT_STATUSES = ['pending', 'in_progress', 'succeeded', 'failed', 'uncertain', 'cancelled'] as const
export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const
export const OUTBOX_STATUSES = ['pending', 'dispatched', 'failed'] as const
export const REPORT_RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const
export const ACTOR_TYPES = ['user', 'system', 'worker'] as const
export const SEVERITIES = ['info', 'warning', 'critical'] as const
export const DELIVERY_STATES = ['pending', 'sent', 'failed', 'suppressed'] as const
export const FILE_DOWNLOAD_STATES = ['pending', 'downloaded', 'failed'] as const

export type ProductStatus = (typeof PRODUCT_STATUSES)[number]
export type ListingDesiredState = (typeof LISTING_DESIRED_STATES)[number]
export type ListingObservedState = (typeof LISTING_OBSERVED_STATES)[number]
export type ListingOperationState = (typeof LISTING_OPERATION_STATES)[number]
export type MovementReason = (typeof MOVEMENT_REASONS)[number]
export type IntentStatus = (typeof INTENT_STATUSES)[number]
export type ReviewStatus = (typeof REVIEW_STATUSES)[number]

/** Every closed list above by name: packages/db tests compare each one with its pgEnum or CHECK in the migrated database. */
export const VALUE_LISTS = {
  PRODUCT_STATUSES,
  LISTING_DESIRED_STATES,
  LISTING_OBSERVED_STATES,
  LISTING_OPERATION_STATES,
  MEMBERSHIP_ROLES,
  REVIEW_STATUSES,
  UPLOAD_STATES,
  MEDIA_KINDS,
  AI_STATUSES,
  ACCOUNT_ENVIRONMENTS,
  ACCOUNT_HEALTH,
  PAYMENT_STATES,
  CANCELLATION_STATES,
  FULFILMENT_STATES,
  MOVEMENT_REASONS,
  FINANCIAL_ENTRY_TYPES,
  COMPLETENESS,
  EVENT_STATUSES,
  CONFLICT_STATUSES,
  SUBMISSION_STATES,
  INTENT_STATUSES,
  JOB_STATUSES,
  OUTBOX_STATUSES,
  REPORT_RUN_STATUSES,
  ACTOR_TYPES,
  SEVERITIES,
  DELIVERY_STATES,
  FILE_DOWNLOAD_STATES,
} as const
