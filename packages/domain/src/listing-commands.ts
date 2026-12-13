// Listing commands (task M05): publish, update and delist one listing on one marketplace account. Pure rules: no I/O, no clock, no
// randomness. The database layer (packages/db `listing-commands.ts`) loads the snapshot and writes the result; the worker
// (apps/worker/src/listings) makes the remote call. Architecture section 6 steps 4 and 5; docs/marketplace-adapters.md (*Commands*).
//
// THE RULES IN ONE PLACE
//  - Every command targets ONE listing (one product on one account). A bulk command is a list of targets, each decided, queued and
//    settled on its own: one refusal or failure never changes another target's outcome.
//  - The decision (`planListingCommand`) runs twice: when the command is requested (the preview and the queueing) and again by the worker
//    right before the remote call, with fresh data. The second run is the one that protects the marketplace.
//  - ZERO STOCK (decision recorded in M05, docs say: "Publication is disabled for zero stock"): publish and update of a listing whose product
//    has no available stock (on_hand - reserved <= 0) are REFUSED with `no_stock_available`; they never end a listing by themselves. A delist
//    never looks at stock (it is the remedy). A publish or update that was already in flight when the last unit sold is confirmed remotely
//    and then immediately followed by a delist (`needsImmediateDelist`): "late publish completion must be reconciled and withdrawn".
//  - STALE REVISION: the listing keeps the provider revision token it last observed or wrote; every write on an existing remote listing
//    sends it as `expectedRemoteRevision`. A `stale_revision` answer is never overwritten: the intent fails, the listing is flagged as
//    drifted and the worker re-reads the remote state. A listing already flagged as drifted refuses publish and update until reconciled.
//  - OUTCOME UNKNOWN (`timeout_after_write`, an unexpected failure of a write): the intent becomes `uncertain`, the listing's observed
//    state `unknown`; the next attempt READS the remote state first and only then writes again, with the SAME idempotency key.
//  - IDEMPOTENCY: the key is built from command, listing, revision and a cycle number (`listingCommandKey`): a redelivered job or a
//    double click gives the same key and therefore the same intent; a later, separate command gets a new one.
import { operationIntentKey } from './idempotency.ts'
import { canPublish, type PublishAccount, type PublishBlock, type PublishProduct, type RevisionRecord } from './revision.ts'
import type { ACCOUNT_HEALTH, IntentStatus, ListingDesiredState, ListingObservedState, ListingOperationState } from './values.ts'

type AccountHealth = (typeof ACCOUNT_HEALTH)[number]

export const LISTING_COMMANDS = ['publish', 'update', 'delist'] as const
export type ListingCommand = (typeof LISTING_COMMANDS)[number]
export const isListingCommand = (value: unknown): value is ListingCommand => (LISTING_COMMANDS as readonly unknown[]).includes(value)

/** `operation_intents.operation_type` (open vocabulary) and the Graphile task name of each command. */
export const LISTING_COMMAND_TYPES: { readonly [C in ListingCommand]: `listing.${C}` } = {
  publish: 'listing.publish',
  update: 'listing.update',
  delist: 'listing.delist',
}

/** An intent in one of these states is open: it blocks any other command on the same listing. `uncertain` stays open until reconciled. */
export const OPEN_INTENT_STATUSES = ['pending', 'in_progress', 'uncertain'] as const satisfies readonly IntentStatus[]
export const isOpenIntentStatus = (status: string): boolean => (OPEN_INTENT_STATUSES as readonly string[]).includes(status)

/** The remote action a command turns into. `create` makes a new remote listing, `relist` revives an ended one, `end` withdraws. */
export type CommandAction = 'create' | 'relist' | 'update' | 'end'

/** Why a target is refused. The vocabulary is closed and the codes are stable (the UI maps them to text; they never carry data). */
export const COMMAND_BLOCK_CODES = [
  // from `canPublish` (publish and update)
  'product_archived', 'product_sold', 'no_stock_available', 'account_disabled', 'revision_not_approved', 'approval_stale',
  'revision_payload_corrupt', 'missing_channel_fields',
  // M05
  'listing_not_found', 'no_revision', 'revision_not_for_listing', 'operation_in_progress', 'already_active', 'not_active', 'revision_already_published',
  'relist_needs_published_revision', 'remote_state_unknown', 'remote_sold', 'drift_unresolved', 'account_reauth_required', 'request_failed',
  // M04: refused by the web layer from the account's stored capability manifest (the worker refuses the same way, `unsupported_capability`)
  'operation_unsupported', 'manifest_unavailable',
] as const
export type CommandBlockCode = (typeof COMMAND_BLOCK_CODES)[number]
export type CommandBlock = { readonly code: CommandBlockCode; readonly fields?: readonly string[] }

export type CommandSnapshot = {
  readonly listing: {
    readonly desiredState: ListingDesiredState
    readonly observedState: ListingObservedState
    readonly operationState: ListingOperationState
    readonly externalListingId: string | null
    readonly remoteRevision: string | null
    readonly publishedRevisionId: string | null
    readonly drift: boolean
  }
  readonly account: PublishAccount & { readonly health: AccountHealth }
  readonly product: PublishProduct
  /** The revision to publish or update to (publish and update only). */
  readonly revision: (RevisionRecord & { readonly id: string }) | null
}

export type CommandPlan =
  | { readonly ok: true; readonly action: CommandAction }
  | { readonly ok: false; readonly blocks: readonly CommandBlock[] }

/**
 * May this command run on this listing right now, and what remote action does it mean? Collects EVERY blocking reason. Pure.
 *
 *  publish: needs an approved, current revision (`canPublish`), stock, an enabled and connected account, no drift, and a remote state that
 *           is known and not live. No remote id yet -> `create`. An ended remote listing -> `relist`, which republishes the remote content
 *           as it stands, so it is allowed only for the revision that was last published (publish that one, then update).
 *  update:  the listing is observed active, the revision differs from the published one, same checks as publish.
 *  delist:  something may be live: observed active, or unknown/draft with a remote id (a withdrawal is the safe attempt). Nothing to
 *           do for ended, sold or never-published listings. No stock, health or approval checks: a delist is always allowed.
 */
export function planListingCommand(command: ListingCommand, snapshot: CommandSnapshot): CommandPlan {
  const { listing, account, product, revision } = snapshot
  const blocks: CommandBlock[] = []
  const has = (code: CommandBlockCode): boolean => blocks.some((b) => b.code === code)
  const add = (code: CommandBlockCode): void => {
    if (!has(code)) blocks.push({ code })
  }

  if (command === 'delist') {
    const live = listing.observedState === 'active' || ((listing.observedState === 'unknown' || listing.observedState === 'draft') && listing.externalListingId !== null)
    if (!live) add('not_active')
    return blocks.length > 0 ? { ok: false, blocks } : { ok: true, action: 'end' }
  }

  if (account.health === 'reauth_required') add('account_reauth_required')
  if (listing.observedState === 'sold') add('remote_sold')
  if (listing.drift) add('drift_unresolved')
  if (revision === null) {
    // No revision to judge, but the product and account reasons still apply (the UI shows them all).
    add('no_revision')
    if (product.archived) add('product_archived')
    if (product.status === 'SOLD') add('product_sold')
    if (product.available <= 0) add('no_stock_available')
    if (!account.enabled) add('account_disabled')
  } else {
    const decision = canPublish(revision, product, account)
    if (!decision.ok) for (const block of decision.blocks as readonly PublishBlock[]) blocks.push(block.code === 'missing_channel_fields' ? { code: block.code, fields: block.fields } : { code: block.code })
  }

  let action: CommandAction = command === 'update' ? 'update' : 'create'
  if (command === 'publish') {
    if (listing.observedState === 'active') add('already_active')
    else if (listing.externalListingId !== null) {
      if (listing.observedState === 'inactive') {
        action = 'relist'
        if (revision !== null && revision.id !== listing.publishedRevisionId) add('relist_needs_published_revision')
      } else if (listing.observedState !== 'sold') add('remote_state_unknown')
    }
  } else {
    if (listing.observedState === 'unknown' || listing.observedState === 'draft') add('remote_state_unknown')
    else if (listing.observedState === 'inactive') add('not_active')
    if (revision !== null && revision.id === listing.publishedRevisionId) add('revision_already_published')
    if (listing.externalListingId === null) add('not_active')
  }
  return blocks.length > 0 ? { ok: false, blocks } : { ok: true, action }
}

/**
 * The idempotency key of one command on one listing (`operation_intents.operation_key`, also the provider idempotency key and the job key).
 * `subject` is the revision id for publish and update, the published revision id (or `none`) for delist. `cycle` is the number of
 * intents of the listing that already SUCCEEDED: a request repeated before the first one finished (double click, redelivery) builds the
 * same key, while the same command after other work completed (publish, delist, publish again) builds a new one.
 */
export function listingCommandKey(input: { readonly command: ListingCommand; readonly listingId: string; readonly subject: string | null; readonly cycle: number }): string {
  if (!Number.isSafeInteger(input.cycle) || input.cycle < 0) throw new RangeError('cycle must be a non-negative integer')
  return operationIntentKey({ operationType: LISTING_COMMAND_TYPES[input.command], targetType: 'listing', targetId: input.listingId, discriminator: `${input.subject ?? 'none'}.c${input.cycle}` })
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Settlement: what the outcome of the remote call does to the intent and the listing.

/** What the marketplace reported about the remote listing (already validated by the contract's schemas). */
export type RemoteObservation = {
  readonly state: ListingObservedState
  readonly remoteRevision: string
  readonly listingId: string
  readonly offerId: string | null
  readonly quantity: number | null
  readonly url: string | null
  readonly publishedAt: string | null
}

export type CommandOutcome =
  | { readonly kind: 'success'; readonly remote: RemoteObservation }
  /** Refused by the second `planListingCommand` run (or for lack of an adapter); no remote call was made. */
  | { readonly kind: 'refused'; readonly code: string; /** The refusal follows an UNKNOWN outcome of a create that cannot be read back: a remote listing may exist, so the listing is flagged as drifted for the reconciliation (task S03). */ readonly flagDrift?: boolean }
  | { readonly kind: 'adapter_error'; readonly code: string; readonly retryable: boolean; readonly outcomeUnknown: boolean; readonly retryAfterSeconds?: number }

/** What the worker does next after settling. */
export type NextStep = 'none' | 'retry_later' | 'reconcile' | 'read_remote'

export type Settlement = {
  readonly intentStatus: Extract<IntentStatus, 'succeeded' | 'failed' | 'uncertain' | 'pending'>
  /** A fixed code (a block code, an adapter code or one of ours); never provider text. */
  readonly code: string | null
  readonly next: NextStep
  readonly listing: {
    /** `idle` and `failed` end the in-flight state; null keeps the current in-flight state (publishing, updating, delisting). */
    readonly operationState: 'idle' | 'failed' | null
    /** `revert` puts the desired state back to what it was before the request; `keep` leaves it. (On success the desired state is applied.) */
    readonly desired: 'revert' | 'keep'
    readonly observedState: ListingObservedState | null
    readonly drift: boolean | null
    readonly lastError: string | null
  }
}

/** The code of a delist that found nothing to withdraw (the remote listing is gone): a success. */
export const ALREADY_GONE = 'already_gone'

const EXPECTED_STATES: { readonly [C in ListingCommand]: readonly ListingObservedState[] } = { publish: ['active'], update: ['active'], delist: ['inactive', 'sold'] }

/**
 * The outcome mapped onto the intent and the listing, per `actionForError` of the contract: `timeout_after_write` and every other unknown
 * outcome -> reconcile first; `stale_revision` -> never overwrite, re-read; rate limit and unavailability -> retry later (the last attempt
 * fails the intent); everything else is a definitive failure the owner must act on. `lastAttempt` is true on the job's final try.
 */
export function settleCommand(command: ListingCommand, outcome: CommandOutcome, lastAttempt: boolean): Settlement {
  const failed = (code: string, extra: Partial<Settlement['listing']> = {}, next: NextStep = 'none'): Settlement => ({
    intentStatus: 'failed', code, next, listing: { operationState: 'failed', desired: 'revert', observedState: null, drift: null, lastError: code, ...extra },
  })
  if (outcome.kind === 'success') {
    if (!EXPECTED_STATES[command].includes(outcome.remote.state)) return failed('unexpected_remote_state', { observedState: outcome.remote.state, drift: true })
    return { intentStatus: 'succeeded', code: null, next: 'none', listing: { operationState: 'idle', desired: 'keep', observedState: outcome.remote.state, drift: false, lastError: null } }
  }
  if (outcome.kind === 'refused') return failed(outcome.code, outcome.flagDrift === true ? { drift: true } : {})
  // adapter error
  if (outcome.outcomeUnknown) {
    return { intentStatus: 'uncertain', code: outcome.code, next: 'reconcile', listing: { operationState: null, desired: 'keep', observedState: 'unknown', drift: null, lastError: null } }
  }
  switch (outcome.code) {
    case 'stale_revision':
      // Task S03: a delist (the remedy for an oversell, usually queued by a SALE with nobody watching) re-reads the remote and tries again with the fresh revision, on the
      // same intent and key (the provider refused the stale call, so it recorded nothing). The last attempt fails it for the owner like any other command.
      if (command === 'delist' && !lastAttempt) return { intentStatus: 'pending', code: 'stale_revision', next: 'read_remote', listing: { operationState: null, desired: 'keep', observedState: null, drift: true, lastError: null } }
      return failed('stale_revision', { operationState: 'idle', drift: true }, 'read_remote')
    case 'not_found':
      // Task S03: a withdrawal of a listing the marketplace does not know (or has archived) is ALREADY DONE: nothing is live there. Settle it as confirmed inactive.
      if (command === 'delist') return { intentStatus: 'succeeded', code: ALREADY_GONE, next: 'none', listing: { operationState: 'idle', desired: 'keep', observedState: 'inactive', drift: false, lastError: null } }
      return failed('not_found', { observedState: 'unknown', drift: true })
    case 'rate_limited':
    case 'unavailable':
      // A delist is the remedy for an oversell: a rate-limited or unavailable provider never ends it (the worker backs off, `delistBackoffMs`); other commands give up on the last attempt.
      if (lastAttempt && command !== 'delist') return failed(outcome.code)
      return { intentStatus: 'pending', code: outcome.code, next: 'retry_later', listing: { operationState: null, desired: 'keep', observedState: null, drift: null, lastError: null } }
    case 'duplicate':
      // Decision #143: a create answered `duplicate` (e.g. after a restart lost the adapter's marker) may be OUR listing or a foreign one with the same SKU: never adopt or retry it.
      // The listing is flagged as drifted so the S04 reconciliation offers it to the owner as an orphan to adopt (with its duplicate-exposure warning).
      return failed('duplicate', { drift: true })
    default:
      return failed(outcome.code)
  }
}

/** After a confirmed publish or update: did the last unit sell while the call was in flight? Then the worker queues a delist at once. */
export const needsImmediateDelist = (command: ListingCommand, availableNow: number): boolean => command !== 'delist' && availableNow <= 0

/** A delist that keeps being deferred (attempts beyond the normal budget) waits at least 15 minutes between tries: it never stops, it just stops hammering. */
export const DELIST_SLOW_RETRY_MS = 15 * 60_000
export const delistBackoffMs = (attempts: number, normalAttempts: number, hintMs: number): number => (attempts >= normalAttempts ? Math.max(hintMs, DELIST_SLOW_RETRY_MS) : hintMs)

/** Retry delay of a rate-limited or unavailable provider: its hint, bounded to 10 s .. 1 h; 60 s without a hint. */
export function retryDelayMs(retryAfterSeconds: number | undefined): number {
  const seconds = retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : 60
  return Math.min(3_600_000, Math.max(10_000, Math.round(seconds * 1000)))
}

/**
 * After an outcome-unknown write, the remote listing was READ. What does it say about the write? Only meaningful for a write on an
 * existing remote listing (a create without a remote id cannot be read: see the worker, native idempotency).
 *  - `applied`: the remote already shows the target state: settle as success, write nothing.
 *  - `not_applied`: nothing changed (revision still the one we expected, state not the target): repeating the write with the SAME key is safe.
 *  - `changed`: the revision moved but the target state is not there: someone else (or an earlier attempt, if the key is remembered by the
 *    provider) changed it; repeat only when the provider deduplicates by key (`nativeIdempotency`), otherwise it is drift.
 */
export function judgeUnknownWrite(
  command: ListingCommand,
  expectedRevision: string | null,
  remote: { readonly state: ListingObservedState; readonly remoteRevision: string },
): 'applied' | 'not_applied' | 'changed' {
  if (command === 'delist' && (remote.state === 'inactive' || remote.state === 'sold')) return 'applied'
  if (command === 'publish' && remote.state === 'active') return 'applied'
  return expectedRevision !== null && remote.remoteRevision === expectedRevision ? 'not_applied' : 'changed'
}
