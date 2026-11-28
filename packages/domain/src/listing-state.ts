// Listing display state (docs/architecture.md section 6). A listing has three independent dimensions (desired, observed, operation)
// plus last error, last observed time and a drift flag; the display state is DERIVED, never stored, and never fabricated: what
// the marketplace shows comes only from `observed` (requirement N17).
import type { ListingDesiredState, ListingObservedState, ListingOperationState } from './values.ts'

export const LISTING_DISPLAY_STATES = ['Publishing', 'Active', 'Delisting', 'Delisted', 'Failed', 'Sold', 'Unknown', 'Drift'] as const
export type ListingDisplayState = (typeof LISTING_DISPLAY_STATES)[number]

export type ListingDimensions = {
  readonly desired: ListingDesiredState
  readonly observed: ListingObservedState
  readonly operation: ListingOperationState
  readonly lastError: string | null
  readonly lastObservedAt: Date | null
  readonly drift: boolean
}

export type ListingDisplay = {
  readonly state: ListingDisplayState
  /** Stable machine-readable reason (which precedence rule decided). */
  readonly reason: string
  /** True when the listing is not yet where the owner wants it (an operation is running or owed). */
  readonly converging: boolean
  /** The last error, shown only with `Failed`. */
  readonly error: string | null
  /** When the remote state was last confirmed (null: never). The UI shows it next to Unknown, Drift and stale states. */
  readonly lastObservedAt: Date | null
}

/**
 * PRECEDENCE (first rule that matches wins):
 *  1. observed sold                    -> Sold       (a remote fact; nothing outranks it)
 *  2. operation failed                 -> Failed     (carries lastError; the owner must act)
 *  3. operation publishing / updating  -> Publishing (an update publishes a new revision; there is no separate display state)
 *  4. operation delisting              -> Delisting
 *  5. observed unknown                 -> Unknown    (also when drift is set: drift against an unknown state is meaningless)
 *  6. drift flag                       -> Drift      (the remote state differs from what we last published or expect)
 *  7. idle, so desired against observed decides:
 *       observed active   + desired active   -> Active
 *       observed active   + desired inactive -> Delisting (converging: a removal is owed)
 *       observed inactive/draft + desired active   -> Publishing (converging: a publish is owed)
 *       observed inactive/draft + desired inactive -> Delisted
 * The operation dimension outranks drift so an in-flight job is shown as such; a listing with an unknown remote state is never
 * shown as Active or Delisted.
 */
export function deriveListingDisplay(l: ListingDimensions): ListingDisplay {
  const base = { error: null, lastObservedAt: l.lastObservedAt }
  const out = (state: ListingDisplayState, reason: string, converging: boolean, error: string | null = null): ListingDisplay => ({
    ...base, state, reason, converging, error,
  })
  if (l.observed === 'sold') return out('Sold', 'observed_sold', false)
  if (l.operation === 'failed') return out('Failed', l.lastError ? 'operation_failed' : 'operation_failed_without_error', false, l.lastError)
  if (l.operation === 'publishing' || l.operation === 'updating') return out('Publishing', `operation_${l.operation}`, true)
  if (l.operation === 'delisting') return out('Delisting', 'operation_delisting', true)
  if (l.observed === 'unknown') return out('Unknown', 'observed_unknown', false)
  if (l.drift) return out('Drift', 'drift_flag', false)
  if (l.observed === 'active') {
    return l.desired === 'active' ? out('Active', 'observed_active_desired_active', false) : out('Delisting', 'delist_owed', true)
  }
  // observed is draft or inactive
  return l.desired === 'active' ? out('Publishing', 'publish_owed', true) : out('Delisted', 'not_live_desired_inactive', false)
}
