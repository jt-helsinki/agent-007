// Public wording for the stable CODES of the listing matrix, channel panel and commands (docs/ui-data-contract.md, task M04).
// The server sends codes only (never provider text); every code the DTOs can carry has a sentence here, and a test fails when a code
// is added to the domain lists, the adapter error list or the worker without one. An unknown code gets the generic sentence below:
// the raw value is never shown.
import { ACTION_REASON_CODES, COMMAND_BLOCK_CODES, VALIDATION_ISSUE_CODES, type ChannelField } from '@marketplace/domain'
import type { ValidationIssueDto } from '@/server/listing-dto'

export const CHANNEL_FIELD_LABEL: Record<ChannelField, string> = {
  title: 'Title', description: 'Description', price: 'Price', category: 'Category', condition: 'Condition', attributes: 'Attributes', keywords: 'Keywords',
  shipping: 'Shipping profile', policies: 'Policies',
}

/** A payload field name from the server (`category`, `shipping`, a provider-specific one) as words. */
export function fieldLabel(field: string | null | undefined): string {
  if (!field) return 'A field'
  if (Object.hasOwn(CHANNEL_FIELD_LABEL, field)) return CHANNEL_FIELD_LABEL[field as ChannelField]
  return /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(field) ? field.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/^./, (c) => c.toUpperCase()) : 'A field'
}

const list = (fields: readonly string[] | undefined) => (fields && fields.length > 0 ? fields.map((f) => fieldLabel(f).toLowerCase()).join(', ') : 'some required fields')

/** Why an action or command is not possible: one sentence per code (`COMMAND_BLOCK_CODES` and `ACTION_REASON_CODES`). */
const REASONS: Record<string, string | ((fields?: readonly string[]) => string)> = {
  product_archived: 'The product is archived.',
  product_sold: 'The product is sold.',
  no_stock_available: 'No stock is available to offer.',
  account_disabled: 'The account is turned off.',
  revision_not_approved: 'The content has not been approved yet. Approve it first.',
  approval_stale: 'The approval is out of date: the content or the channel overrides changed after it. Approve again.',
  revision_payload_corrupt: 'The approved revision could not be read. Approve the content again.',
  missing_channel_fields: (fields) => `These fields are blank: ${list(fields)}. Fill them in the channel panel.`,
  listing_not_found: 'This listing no longer exists.',
  no_revision: 'There is no approved revision yet. Approve the content first.',
  revision_not_for_listing: 'The chosen revision belongs to another listing.',
  operation_in_progress: 'Another operation on this listing is still running.',
  already_active: 'The listing is already active on the marketplace.',
  not_active: 'The listing is not active on the marketplace, so there is nothing to change or end.',
  revision_already_published: 'This revision is already published. Change the content and approve again to update.',
  relist_needs_published_revision: 'Relisting needs a revision that was published before. Approve and publish again.',
  remote_state_unknown: 'What the marketplace shows is unknown, so nothing can be changed until it is confirmed.',
  remote_sold: 'The marketplace shows this item as sold.',
  drift_unresolved: 'The marketplace differs from what was last published. Resolve the difference first.',
  account_reauth_required: 'The account must be reconnected before anything can be sent.',
  request_failed: 'The request could not be completed. Try again.',
  operation_unsupported: 'This marketplace does not support this operation.',
  manifest_unavailable: 'Nothing is known about what this marketplace supports, so provider actions are unavailable.',
  not_prepared: 'Prepare the listing on this account first.',
  validation_failed: 'The content has errors. Fix them first (see Checks in the channel panel).',
  approval_current: 'Already approved: nothing changed since the approval.',
  no_external_url: 'There is no link to the marketplace listing yet.',
  nothing_failed: 'Nothing has failed.',
  no_retry_command: 'There is no failed operation to repeat.',
  already_prepared: 'The listing is already prepared on this account.',
}

/** Reasons that only say an action does not apply (the state badge already says why; nothing for the owner to fix): the cell leaves such an action out. The channel panel still lists them. */
export const STRUCTURAL_REASONS: ReadonlySet<string> = new Set(['not_prepared', 'already_prepared', 'approval_current', 'no_external_url', 'nothing_failed', 'no_retry_command', 'already_active', 'not_active', 'revision_already_published'])

const GENERIC = 'This is not possible right now.'
export function reasonText(code: string, fields?: readonly string[]): string {
  const entry = Object.hasOwn(REASONS, code) ? REASONS[code] : undefined
  return typeof entry === 'function' ? entry(fields) : (entry ?? GENERIC)
}
export const REASON_CODES: readonly string[] = [...COMMAND_BLOCK_CODES, ...ACTION_REASON_CODES]
export const hasReasonText = (code: string) => Object.hasOwn(REASONS, code)

/** What went wrong on the marketplace or in the worker (a cell's `lastError`, a batch item's `code`). Fixed codes only. */
const ERRORS: Record<string, string> = {
  // adapter errors (packages/integrations ADAPTER_ERROR_CODES)
  auth_expired: 'The account sign-in expired. Reconnect the account.',
  rate_limited: 'The marketplace asked us to slow down. The request is retried later.',
  validation_rejected: 'The marketplace rejected the content. Check the channel panel and the marketplace requirements.',
  not_found: 'The marketplace could not find the listing.',
  conflict: 'The marketplace reported a conflict with its current state.',
  stale_revision: 'The marketplace holds a newer version than the one sent. Check it before updating.',
  duplicate: 'The marketplace already has this listing.',
  timeout_after_write: 'The marketplace did not answer after the request was sent. The outcome is being checked.',
  unavailable: 'The marketplace is unavailable. Try again later.',
  unsupported_capability: 'The marketplace does not support this operation.',
  internal: 'The marketplace reported an internal error.',
  // worker outcomes (apps/worker/src/listings)
  adapter_unavailable: 'No connection to this marketplace is set up in this installation.',
  reconcile_required: 'The outcome is unknown and has to be checked against the marketplace.',
  reconcile_failed: 'Checking the outcome failed. It will be tried again.',
  remote_revision_unknown: 'The version on the marketplace is not known, so it cannot be updated safely.',
  remote_changed_unknown_outcome: 'The marketplace changed and the outcome of the last request is unknown.',
  reconcile_not_applied: 'The marketplace had not applied the last request. It is being sent again.',
  already_gone: 'The listing was already gone from the marketplace.',
  remote_changed: 'The marketplace changed while the last request was in doubt. It is asked again.',
  quantity_below_minimum: 'The marketplace cannot show this small a quantity. The listing is left as it is.',
  superseded: 'A newer request replaced this one.',
  price_missing: 'There is no price to publish.',
  refused: 'The command was refused.',
  unknown_error: 'An error was recorded that this screen does not recognise.',
}
export const ERROR_CODES: readonly string[] = Object.keys(ERRORS)

const ERROR_GENERIC = 'The marketplace or the worker reported a problem this screen does not recognise.'
/** The sentence for a recorded error code: marketplace and worker codes first, then the command block codes. Never the raw code. */
export function errorText(code: string | null | undefined): string {
  if (!code) return ERROR_GENERIC
  if (Object.hasOwn(ERRORS, code)) return ERRORS[code]!
  if (hasReasonText(code)) return reasonText(code)
  return ERROR_GENERIC
}

const ISSUES: Record<(typeof VALIDATION_ISSUE_CODES)[number], (issue: ValidationIssueDto) => string> = {
  title_required: () => 'A title is required.',
  price_required: () => 'A price is required.',
  price_not_positive: () => 'The price must be above zero.',
  required_field_missing: (i) => `${fieldLabel(i.field)} is required by this marketplace.`,
  title_too_long: (i) => `The title is longer than the ${i.limit ?? 'allowed'} characters this marketplace accepts.`,
  description_too_long: (i) => `The description is longer than the ${i.limit ?? 'allowed'} characters this marketplace accepts.`,
  currency_unsupported: () => 'This marketplace does not accept the currency of the price.',
  quantity_out_of_range: (i) => `The quantity is outside what this marketplace accepts${i.limit === undefined ? '' : ` (limit ${i.limit})`}.`,
  too_many_images: (i) => `There are more photos than this marketplace accepts${i.limit === undefined ? '' : ` (at most ${i.limit})`}.`,
  no_photos: () => 'The product has no photos yet.',
  mode_unsupported: () => 'The listing mode is not supported by this marketplace.',
  shipping_profile_unknown: () => 'The shipping profile is not one of the profiles loaded for this account.',
  product_archived: () => 'The product is archived.',
  product_sold: () => 'The product is sold.',
  no_stock_available: () => 'No stock is available to offer, so it cannot be published or updated.',
  account_disabled: () => 'The account is turned off.',
  account_reauth_required: () => 'The account must be reconnected.',
  account_unhealthy: () => 'The account is not healthy: publishing may fail.',
  manifest_unavailable: () => 'Nothing is known about what this marketplace supports.',
}
export const hasIssueText = (code: string) => Object.hasOwn(ISSUES, code)
export function issueText(issue: ValidationIssueDto): string {
  const f = Object.hasOwn(ISSUES, issue.code) ? ISSUES[issue.code as keyof typeof ISSUES] : undefined
  return f ? f(issue) : 'This check found a problem this screen does not recognise.'
}

/** `updateListingOverrides` `invalid_override` issue codes. */
export const OVERRIDE_ISSUES: Record<'unknown_field' | 'invalid_value' | 'too_long' | 'too_many' | 'negative_price', string> = {
  unknown_field: 'This field cannot be overridden here.',
  invalid_value: 'This value is not accepted. Check the format.',
  too_long: 'This value is too long.',
  too_many: 'There are too many entries.',
  negative_price: 'The price cannot be negative.',
}
export const overrideIssueText = (code: string): string => (Object.hasOwn(OVERRIDE_ISSUES, code) ? OVERRIDE_ISSUES[code as keyof typeof OVERRIDE_ISSUES] : 'This value is not accepted.')

export const INTENT_STATUS_LABEL: Record<string, { label: string; settled: boolean }> = {
  pending: { label: 'Queued', settled: false },
  in_progress: { label: 'In progress', settled: false },
  succeeded: { label: 'Done', settled: true },
  failed: { label: 'Failed', settled: true },
  uncertain: { label: 'Checking the outcome', settled: false },
  cancelled: { label: 'Cancelled', settled: true },
}
/** A status from a newer server reads "Not confirmed" (a warning in the dialog), never a quiet gray. */
export const intentLabel = (status: string): string => (Object.hasOwn(INTENT_STATUS_LABEL, status) ? INTENT_STATUS_LABEL[status]!.label : 'Not confirmed')
export type BadgeTone = 'gray' | 'brand' | 'success' | 'warning' | 'error'
const INTENT_TONE: Record<string, BadgeTone> = { pending: 'gray', in_progress: 'brand', succeeded: 'success', failed: 'error', uncertain: 'warning', cancelled: 'gray' }
export const intentTone = (status: string): BadgeTone => (Object.hasOwn(INTENT_TONE, status) ? INTENT_TONE[status]! : 'warning')

export const DECISION_LABEL: Record<string, string> = {
  would_queue: 'Will be queued', queued: 'Queued', already_requested: 'Already requested', refused: 'Not possible',
}
export const decisionLabel = (d: string): string => (Object.hasOwn(DECISION_LABEL, d) ? DECISION_LABEL[d]! : 'Not confirmed')
const DECISION_TONE: Record<string, BadgeTone> = { would_queue: 'success', queued: 'gray', already_requested: 'gray', refused: 'error' }
export const decisionTone = (d: string): BadgeTone => (Object.hasOwn(DECISION_TONE, d) ? DECISION_TONE[d]! : 'warning')

export const COMMAND_LABEL = { publish: 'Publish', update: 'Update', delist: 'Delist' } as const
/** A command from a newer server (a cell's last operation) as words; never a crash. */
export const commandLabel = (command: string): string => (Object.hasOwn(COMMAND_LABEL, command) ? COMMAND_LABEL[command as keyof typeof COMMAND_LABEL] : 'An operation')
export const COMMAND_ACTION_TEXT: Record<string, string> = {
  create: 'put a new listing on the marketplace', relist: 'put the ended listing back on the marketplace', update: 'change the live listing to the approved content', end: 'end the live listing on the marketplace',
}
