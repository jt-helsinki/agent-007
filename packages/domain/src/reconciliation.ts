// Reconciliation rules (task S04). Pure: compare what a marketplace shows (OBSERVED) with what we last observed or published (the local
// BASELINE) and say WHAT differs, never which side is right: that is always the owner's explicit choice (`describeResolution` only lists
// the effect and the risk of each choice). No I/O, no clock. Provider text never appears here: kinds, fields, choices, effects and
// warnings are fixed codes.
import type { ListingDesiredState, ListingObservedState } from './values.ts'

export const DIFFERENCE_KINDS = ['external_edit', 'remote_missing', 'orphan_remote', 'state_mismatch', 'unknown'] as const
export type DifferenceKind = (typeof DIFFERENCE_KINDS)[number]
export const DIFFERENCE_STATUSES = ['open', 'resolved', 'ignored'] as const
export type DifferenceStatus = (typeof DIFFERENCE_STATUSES)[number]
/** `drift_flag`: the listing carries the drift flag (set by a stale-revision read, task M05) but no field differs any more: the flag itself needs the owner's decision. */
export const DIFFERENCE_FIELDS = ['title', 'price', 'quantity', 'state', 'revision', 'drift_flag'] as const
export type DifferenceField = (typeof DIFFERENCE_FIELDS)[number]
export const RESOLUTION_CHOICES = ['adopt', 'push_local', 'withdraw', 'ignore', 'mark_missing'] as const
export type ResolutionChoice = (typeof RESOLUTION_CHOICES)[number]
export const IGNORE_REASONS = ['not_mine', 'handled_elsewhere', 'decide_later', 'other'] as const
export type IgnoreReason = (typeof IGNORE_REASONS)[number]
/** How a difference ended: the owner's choice, or `no_longer_differs` (the run found both sides equal again; nothing was changed to get there). */
export type ResolutionCode = ResolutionChoice | 'no_longer_differs'

export type MoneyView = { readonly minor: string; readonly currency: string }

/** What a marketplace listing shows. */
export type RemoteView = {
  readonly listingId: string
  readonly offerId: string | null
  readonly state: ListingObservedState
  readonly remoteRevision: string
  readonly title: string | null
  readonly price: MoneyView | null
  readonly quantity: number | null
}

/** What we last observed or published of one local listing (the baseline the remote is compared with). */
export type LocalBaseline = {
  readonly desiredState: ListingDesiredState
  readonly observedState: ListingObservedState
  readonly remoteRevision: string | null
  readonly quantity: number | null
  /** The title we expect on the marketplace (an accepted baseline, else the published revision's); null: unknown, not compared. */
  readonly title: string | null
  readonly price: MoneyView | null
  readonly drift: boolean
}

export type CompareOptions = { readonly titleMaxLength: number | null }

const squash = (s: string): string => s.normalize('NFC').replace(/\s+/g, ' ').trim()

/** A provider may shorten or tidy a title; equal after whitespace tidy-up, and after cutting ours to the provider's limit. */
export function titlesMatch(expected: string, observed: string, maxLength: number | null): boolean {
  const a = squash(expected)
  const b = squash(observed)
  if (a === b) return true
  return maxLength !== null && [...a].slice(0, maxLength).join('').trim() === b
}

export const pricesMatch = (a: MoneyView, b: MoneyView): boolean => a.currency === b.currency && a.minor === b.minor

export type Comparison = { readonly kind: 'external_edit' | 'state_mismatch'; readonly fields: readonly DifferenceField[] } | null

/**
 * Field by field. External edit: the revision token moved, or a field the provider reports differs from the baseline (a field either side
 * does not know is not compared). Otherwise a state mismatch: nothing was edited, but the remote state contradicts the DESIRED state (we
 * want it live and it is not, or the other way round). The caller skips a listing with an operation in flight and never compares an
 * unreadable remote (`unknown` is its own kind, never an empty comparison).
 */
export function compareListing(local: LocalBaseline, remote: RemoteView, options: CompareOptions): Comparison {
  const fields: DifferenceField[] = []
  if (local.remoteRevision !== null && local.remoteRevision !== remote.remoteRevision) fields.push('revision')
  if (local.observedState !== 'unknown' && local.observedState !== remote.state) fields.push('state')
  if (local.quantity !== null && remote.quantity !== null && local.quantity !== remote.quantity) fields.push('quantity')
  if (local.title !== null && remote.title !== null && !titlesMatch(local.title, remote.title, options.titleMaxLength)) fields.push('title')
  if (local.price !== null && remote.price !== null && !pricesMatch(local.price, remote.price)) fields.push('price')
  if (fields.length > 0) return { kind: 'external_edit', fields: DIFFERENCE_FIELDS.filter((f) => fields.includes(f)) }
  const wantsLive = local.desiredState === 'active'
  if ((wantsLive && remote.state !== 'active') || (!wantsLive && remote.state === 'active')) return { kind: 'state_mismatch', fields: ['state'] }
  return null
}

/** A local listing that the provider no longer knows is a difference only while we think it is, or want it to be, live. */
export const missingMatters = (local: Pick<LocalBaseline, 'desiredState' | 'observedState'>): boolean =>
  local.desiredState === 'active' || local.observedState === 'active' || local.observedState === 'draft'

/** Choices the owner may make per kind. Nothing is ever chosen automatically. */
export const ALLOWED_CHOICES: { readonly [K in DifferenceKind]: readonly ResolutionChoice[] } = {
  external_edit: ['adopt', 'push_local', 'withdraw', 'ignore'],
  state_mismatch: ['adopt', 'push_local', 'withdraw', 'ignore'],
  orphan_remote: ['adopt', 'withdraw', 'ignore'],
  remote_missing: ['mark_missing', 'ignore'],
  unknown: ['ignore'],
}

export type ResolutionEffect =
  | 'local_takes_remote_values'
  | 'create_local_listing_from_remote'
  | 'queue_update_to_latest_revision'
  | 'queue_delist'
  | 'create_local_listing_then_delist'
  | 'mark_listing_inactive_locally'
  | 'record_ignore'
export type ResolutionRisk = 'none' | 'low' | 'medium' | 'high'
export type ResolutionWarning = 'duplicate_exposure' | 'no_stock_available' | 'overwrites_remote_edit' | 'ends_live_listing' | 'listing_goes_live_locally'

export type ResolutionPreview = {
  readonly allowed: boolean
  /** Why not (a fixed code) when `allowed` is false. */
  readonly refusal: 'choice_not_allowed' | null
  readonly effect: ResolutionEffect | null
  /** True when a marketplace write is queued (through the listing command machinery: never a blind write). */
  readonly remoteWrite: boolean
  /** Product stock and the product's inventory are NEVER changed by a resolution. */
  readonly touchesStock: false
  readonly risk: ResolutionRisk
  /** Needs a product chosen by the owner (an orphan has none). */
  readonly needsProduct: boolean
}

/** What a choice does, in fixed codes. Pure; the database side adds the live warnings (duplicate exposure, stock) and the command blocks. */
export function describeResolution(kind: DifferenceKind, choice: ResolutionChoice): ResolutionPreview {
  const denied: ResolutionPreview = { allowed: false, refusal: 'choice_not_allowed', effect: null, remoteWrite: false, touchesStock: false, risk: 'none', needsProduct: false }
  if (!ALLOWED_CHOICES[kind].includes(choice)) return denied
  const base = { allowed: true, refusal: null, touchesStock: false } as const
  const orphan = kind === 'orphan_remote'
  switch (choice) {
    case 'adopt': return { ...base, effect: orphan ? 'create_local_listing_from_remote' : 'local_takes_remote_values', remoteWrite: false, risk: orphan ? 'medium' : 'low', needsProduct: orphan }
    case 'push_local': return { ...base, effect: 'queue_update_to_latest_revision', remoteWrite: true, risk: 'high', needsProduct: false }
    case 'withdraw': return { ...base, effect: orphan ? 'create_local_listing_then_delist' : 'queue_delist', remoteWrite: true, risk: 'medium', needsProduct: orphan }
    case 'mark_missing': return { ...base, effect: 'mark_listing_inactive_locally', remoteWrite: false, risk: 'low', needsProduct: false }
    case 'ignore': return { ...base, effect: 'record_ignore', remoteWrite: false, risk: 'none', needsProduct: false }
  }
}

/**
 * An ignored difference comes back only when the remote changed again (its revision token differs from the one that was ignored), and
 * only then.
 */
export const ignoreExpired = (ignoredRevision: string | null, currentRevision: string | null): boolean => ignoredRevision !== currentRevision

/** Closed vocabulary of the fixed codes a run or a resolution can end with. */
export const RECONCILE_RUN_CODES = [
  'ok', 'partial', 'list_unsupported', 'adapter_unavailable', 'account_not_ready', 'account_not_found', 'busy', 'rate_limited', 'cursor_expired', 'too_many_listings',
  'provider_error', 'auth_failed', 'aborted',
] as const
export type ReconcileRunCode = (typeof RECONCILE_RUN_CODES)[number]

export const RESOLVE_REFUSALS = [
  'not_found', 'stale_difference', 'not_open', 'choice_not_allowed', 'product_required', 'product_not_found', 'listing_not_found', 'listing_busy', 'listing_exists', 'duplicate_exposure_unacknowledged',
  'nothing_to_push', 'remote_changed', 'command_refused', 'ignore_reason_required', 'failed',
] as const
export type ResolveRefusal = (typeof RESOLVE_REFUSALS)[number]
