// The listing matrix cell (task M04): one product on one enabled account. Pure rules for what the cell SAYS (its state, whether the desired
// state differs from the observed one) and what the owner may DO from it (the actions, each with the reasons when it is not possible).
//
// CELL STATE (one vocabulary, also the `listingStates` filter of the matrix; the database filter has the same rule in SQL and a test proves
// both agree for every combination). It is built from the OBSERVED state, overlaid by the operation in flight; the desired state is shown
// next to it only when it differs (`desiredDiffers`), never merged into the label. First rule that matches wins:
//   no listing row                                    not_listed
//   observed sold                                     sold      (a remote fact; nothing outranks it)
//   operation failed                                  failed    (carries the last error CODE)
//   operation publishing / updating / delisting       publishing / updating / delisting
//   observed unknown, never published, desired off    not_listed (a prepared listing nobody has published)
//   observed unknown                                  unknown   (NEVER shown as inactive or delisted)
//   observed draft / active / inactive                draft / active / delisted
// "Never published" = no remote listing id, no published time and no published revision.
import { planListingCommand, type CommandAction, type CommandBlock, type CommandSnapshot, type ListingCommand } from './listing-commands.ts'
import { commandSupport, type AccountCapabilities } from './account-capabilities.ts'
import type { LocalValidation } from './listing-validation.ts'
import type { ApprovalStatus } from './revision.ts'
import type { ListingDesiredState, ListingObservedState, ListingOperationState } from './values.ts'

export const CELL_STATES = ['not_listed', 'draft', 'publishing', 'active', 'updating', 'delisting', 'delisted', 'sold', 'failed', 'unknown'] as const
export type CellState = (typeof CELL_STATES)[number]
export const isCellState = (value: unknown): value is CellState => (CELL_STATES as readonly unknown[]).includes(value)

export type CellDimensions = {
  readonly desiredState: ListingDesiredState
  readonly observedState: ListingObservedState
  readonly operationState: ListingOperationState
  readonly externalListingId: string | null
  readonly publishedAt: Date | null
  readonly publishedRevisionId: string | null
}

export const neverPublished = (l: Pick<CellDimensions, 'externalListingId' | 'publishedAt' | 'publishedRevisionId'>): boolean =>
  l.externalListingId === null && l.publishedAt === null && l.publishedRevisionId === null

/** `null`: there is no listing row for this product and account. */
export function deriveCellState(l: CellDimensions | null): CellState {
  if (l === null) return 'not_listed'
  if (l.observedState === 'sold') return 'sold'
  if (l.operationState === 'failed') return 'failed'
  if (l.operationState === 'publishing' || l.operationState === 'updating' || l.operationState === 'delisting') return l.operationState
  if (l.observedState === 'unknown') return neverPublished(l) && l.desiredState === 'inactive' ? 'not_listed' : 'unknown'
  if (l.observedState === 'draft') return 'draft'
  if (l.observedState === 'active') return 'active'
  return 'delisted'
}

/** Is the owner's intent different from what the marketplace shows? Not for a listing that was only prepared (nothing is wanted yet). */
export function desiredDiffers(l: CellDimensions | null): boolean {
  if (l === null || deriveCellState(l) === 'not_listed') return false
  return l.desiredState === 'active' ? l.observedState !== 'active' : l.observedState === 'active'
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Actions

export const CELL_ACTIONS = ['prepare', 'validate', 'approve', 'publish', 'update', 'delist', 'retry', 'open'] as const
export type CellActionName = (typeof CELL_ACTIONS)[number]

/** Reasons an action is not possible besides the command block codes. */
export const ACTION_REASON_CODES = ['not_prepared', 'validation_failed', 'approval_current', 'no_external_url', 'nothing_failed', 'no_retry_command', 'already_prepared'] as const

export type CellAction = {
  readonly action: CellActionName
  readonly allowed: boolean
  /** Why not (empty when allowed): command block codes (`COMMAND_BLOCK_CODES`) and `ACTION_REASON_CODES`, all of them. */
  readonly reasons: readonly string[]
  /** `missing_channel_fields`: the payload fields that are blank. */
  readonly fields?: readonly string[]
  /** `retry` only: the command the retry would repeat. */
  readonly command?: ListingCommand
}

export type CellActionsInput = {
  readonly listing: (CellDimensions & { readonly drift: boolean; readonly remoteRevision: string | null; readonly externalUrl: string | null }) | null
  readonly account: CommandSnapshot['account']
  readonly caps: AccountCapabilities
  readonly product: CommandSnapshot['product']
  /** The latest APPROVED revision of the listing (what publish and update would send), null when none. */
  readonly revision: CommandSnapshot['revision']
  readonly approval: ApprovalStatus | 'none'
  readonly validation: LocalValidation
  /** The listing's newest command intent (any status), for `retry`. */
  readonly lastIntent: { readonly command: ListingCommand; readonly status: string } | null
}

type Blocks = { readonly reasons: string[]; readonly fields?: readonly string[] }

function commandBlocks(command: ListingCommand, input: CellActionsInput): { ok: true; action: CommandAction } | { ok: false; blocks: Blocks } {
  const { listing, caps } = input
  if (listing === null) return { ok: false, blocks: { reasons: ['not_prepared'] } }
  const snapshot: CommandSnapshot = {
    listing: {
      desiredState: listing.desiredState, observedState: listing.observedState, operationState: listing.operationState, externalListingId: listing.externalListingId,
      remoteRevision: listing.remoteRevision, publishedRevisionId: listing.publishedRevisionId, drift: listing.drift,
    },
    account: input.account, product: input.product, revision: input.revision,
  }
  const plan = planListingCommand(command, snapshot)
  const reasons: string[] = []
  let fields: readonly string[] | undefined
  if (listing.operationState === 'publishing' || listing.operationState === 'updating' || listing.operationState === 'delisting') reasons.push('operation_in_progress')
  if (!plan.ok) {
    for (const block of plan.blocks as readonly CommandBlock[]) {
      if (!reasons.includes(block.code)) reasons.push(block.code)
      if (block.fields) fields = block.fields
    }
  }
  const support = commandSupport(caps, command, plan.ok ? plan.action : null)
  if (!support.ok) reasons.push(support.code)
  if (reasons.length > 0) return { ok: false, blocks: fields ? { reasons, fields } : { reasons } }
  return { ok: true, action: (plan as Extract<typeof plan, { ok: true }>).action }
}

/**
 * What the owner may do from this cell, in the fixed order of `CELL_ACTIONS`. Pure. `publish`, `update` and `delist` use the SAME rule the
 * command uses (`planListingCommand`) plus the account's declared operations, so a cell never offers what the request would refuse.
 * `retry` repeats the listing's newest command when the listing is in the failed state. `open` needs a stored marketplace URL.
 * Sync and reconcile are not actions of this task (see docs/ui-data-contract.md).
 */
export function cellActions(input: CellActionsInput): CellAction[] {
  const { listing } = input
  const out: CellAction[] = []

  const prepareReasons: string[] = []
  if (listing !== null) prepareReasons.push('already_prepared')
  if (!input.account.enabled) prepareReasons.push('account_disabled')
  if (input.account.health === 'reauth_required') prepareReasons.push('account_reauth_required')
  if (!input.caps.known) prepareReasons.push('manifest_unavailable')
  if (input.product.archived) prepareReasons.push('product_archived')
  out.push({ action: 'prepare', allowed: prepareReasons.length === 0, reasons: prepareReasons })

  out.push({ action: 'validate', allowed: listing !== null, reasons: listing === null ? ['not_prepared'] : [] })

  const approveReasons: string[] = []
  if (listing === null) approveReasons.push('not_prepared')
  else {
    if (!input.validation.approvable) approveReasons.push('validation_failed')
    if (input.approval === 'valid') approveReasons.push('approval_current')
  }
  out.push({ action: 'approve', allowed: approveReasons.length === 0, reasons: approveReasons })

  for (const command of ['publish', 'update', 'delist'] as const) {
    const r = commandBlocks(command, input)
    out.push(r.ok ? { action: command, allowed: true, reasons: [] } : { action: command, allowed: false, reasons: r.blocks.reasons, ...(r.blocks.fields ? { fields: r.blocks.fields } : {}) })
  }

  if (listing === null || deriveCellState(listing) !== 'failed') out.push({ action: 'retry', allowed: false, reasons: [listing === null ? 'not_prepared' : 'nothing_failed'] })
  else if (input.lastIntent === null) out.push({ action: 'retry', allowed: false, reasons: ['no_retry_command'] })
  else {
    const r = commandBlocks(input.lastIntent.command, input)
    // The listing is in the failed operation state, which is not a reason to refuse the retry itself: it is cleared by the new request.
    out.push(r.ok ? { action: 'retry', allowed: true, reasons: [], command: input.lastIntent.command } : { action: 'retry', allowed: false, reasons: r.blocks.reasons, command: input.lastIntent.command, ...(r.blocks.fields ? { fields: r.blocks.fields } : {}) })
  }

  const open = listing?.externalUrl != null
  out.push({ action: 'open', allowed: open, reasons: open ? [] : [listing === null ? 'not_prepared' : 'no_external_url'] })
  return out
}
