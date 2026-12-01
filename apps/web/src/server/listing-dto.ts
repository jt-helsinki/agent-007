// Wire shapes of the listing matrix, channel and command server functions (docs/ui-data-contract.md, task M04). Pure: types and mappers
// only. Money is `{ minor: "<decimal string>", currency }`, dates are ISO strings, and every state or error is a stable CODE (the UI
// maps codes to text): no provider text, token or buyer detail is ever part of a DTO.
import { moneyToJSON, type CellAction, type CellState, type ChannelField, type LocalValidation, type ListingCommand, type MoneyJson } from '@marketplace/domain'
import type {
  AccountColumn, ApproveResult, BatchResultRow, CellView, ChannelView, FlatResult, MatrixResult, PrepareResult, RevisionSnapshot, RevisionSummary, TargetResult,
} from '@marketplace/db'
import { errorCode } from '@marketplace/db'
import { pageCount, toListItemDto, type Json, type ProductListItemDto, type ProductDto, toProductDto } from './product-dto'

export type AccountColumnDto = {
  id: string
  providerKey: string
  /** The owner's label of the account. */
  displayName: string
  region: string | null
  environment: string
  health: string
  enabled: boolean
  lastSyncAt: string | null
  /** What the stored manifest copy says about the provider. `known: false`: none stored, every provider action is unavailable (`manifest_unavailable`). */
  provider: {
    known: boolean
    name: string | null
    version: string | null
    operations: string[]
    modes: string[]
    requiresCategory: boolean
    requiresCondition: boolean
    policyKinds: string[]
    nativeIdempotency: boolean
    inventoryUpdate: boolean
    limits: { titleMaxLength: number | null; descriptionMaxLength: number | null; quantityMin: number | null; quantityMax: number | null; currencies: string[] | null; imagesMax: number | null }
  }
  /** Payload fields the account requires (`category`, `condition`, ...). */
  requiredFields: string[]
  /** Can the adapter carry out the command at all? (Per-listing reasons are in each cell's `actions`.) */
  supports: { publish: boolean; update: boolean; delist: boolean }
}

export type ValidationIssueDto = { code: string; field: string | null; severity: 'error' | 'warning'; phase: 'content' | 'publish'; limit?: number }
export type ValidationDto = { ok: boolean; approvable: boolean; errorCount: number; warningCount: number; requiredFields: string[]; issues: ValidationIssueDto[] }
export type CellActionDto = { action: CellAction['action']; allowed: boolean; reasons: string[]; fields?: string[]; command?: ListingCommand }

export type CellDto = {
  productId: string
  accountId: string
  /** null: the product was never prepared on this account (state `not_listed`, only `prepare` is possible). */
  listingId: string | null
  /** Send it back as `expectedVersion` when editing the channel overrides. */
  listingVersion: number | null
  state: CellState
  desiredState: 'active' | 'inactive' | null
  /** The owner's intent differs from what the marketplace shows: show `desiredState` next to `observedState`. */
  desiredDiffers: boolean
  observedState: 'unknown' | 'draft' | 'active' | 'inactive' | 'sold' | null
  operationState: 'idle' | 'publishing' | 'updating' | 'delisting' | 'failed' | null
  drift: boolean
  /** Task S04: the open reconciliation difference behind the drift flag (open it with `previewReconciliation`, or list with `listReconciliation({ listingId })`); null: the flag has no open record. */
  driftDifferenceId: string | null
  /** A stable code (`stale_revision`, `rate_limited`...), never provider text. */
  lastError: string | null
  /** When the remote state was last confirmed; null: never. */
  lastObservedAt: string | null
  /** The price that would be published (channel override, else the product's default). */
  price: MoneyJson | null
  priceOverridden: boolean
  quantity: { offered: number; observed: number | null }
  externalListingId: string | null
  /** http(s) only. */
  externalUrl: string | null
  publishedAt: string | null
  overriddenFields: ChannelField[]
  approval: {
    status: 'none' | 'not_approved' | 'valid' | 'stale'
    revisionId: string | null
    revisionNumber: number | null
    approvedAt: string | null
    productVersion: number | null
    /** Send it as `expectedPayloadHash` when approving. */
    currentPayloadHash: string
    isPublished: boolean
  }
  validation: ValidationDto
  lastIntent: { command: ListingCommand; status: string; code: string | null; completedAt: string | null } | null
  actions: CellActionDto[]
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString())
const safeUrl = (url: string | null): string | null => (url !== null && /^https?:\/\/[^\s]{1,2000}$/i.test(url) ? url : null)

export function toAccountColumnDto(c: AccountColumn): AccountColumnDto {
  const p = c.capabilities
  return {
    id: c.id, providerKey: c.providerKey, displayName: c.displayName, region: c.region, environment: c.environment, health: c.health, enabled: c.enabled, lastSyncAt: iso(c.lastSyncAt),
    provider: {
      known: p.known, name: p.displayName, version: p.providerVersion, operations: [...p.operations], modes: [...p.modes], requiresCategory: p.requiresCategory, requiresCondition: p.requiresCondition,
      policyKinds: [...p.policyKinds], nativeIdempotency: p.nativeIdempotency, inventoryUpdate: p.inventoryUpdate,
      limits: { ...p.limits, currencies: p.limits.currencies ? [...p.limits.currencies] : null },
    },
    requiredFields: [...c.requiredFields],
    supports: { ...c.supports },
  }
}

export const toValidationDto = (v: LocalValidation): ValidationDto => ({
  ok: v.ok, approvable: v.approvable, errorCount: v.errorCount, warningCount: v.warningCount, requiredFields: [...v.requiredFields],
  issues: v.issues.map((i) => ({ code: i.code, field: i.field, severity: i.severity, phase: i.phase, ...(i.limit === undefined ? {} : { limit: i.limit }) })),
})

export function toCellDto(c: CellView): CellDto {
  return {
    productId: c.productId, accountId: c.accountId, listingId: c.listingId, listingVersion: c.listingVersion, state: c.state, desiredState: c.desiredState, desiredDiffers: c.desiredDiffers,
    observedState: c.observedState, operationState: c.operationState, drift: c.drift, driftDifferenceId: c.driftDifferenceId, lastError: c.lastError, lastObservedAt: iso(c.lastObservedAt),
    price: c.price ? moneyToJSON(c.price) : null, priceOverridden: c.priceOverridden, quantity: { ...c.quantity }, externalListingId: c.externalListingId, externalUrl: safeUrl(c.externalUrl),
    publishedAt: iso(c.publishedAt), overriddenFields: [...c.overriddenFields],
    approval: { ...c.approval, approvedAt: iso(c.approval.approvedAt) },
    validation: toValidationDto(c.validation),
    lastIntent: c.lastIntent ? { command: c.lastIntent.command, status: c.lastIntent.status, code: c.lastIntent.code, completedAt: iso(c.lastIntent.completedAt) } : null,
    actions: c.actions.map((a) => ({ action: a.action, allowed: a.allowed, reasons: [...a.reasons], ...(a.fields ? { fields: [...a.fields] } : {}), ...(a.command ? { command: a.command } : {}) })),
  }
}

export type MatrixRowDto = { product: ProductListItemDto; /** Aligned with `columns`. */ cells: CellDto[] }
export type ListingMatrixDto = {
  columns: AccountColumnDto[]
  rows: MatrixRowDto[]
  total: number
  page: number
  pageSize: number
  pageCount: number
  /** Many enabled accounts: show the flat table (`listListings`). */
  flatSuggested: boolean
  /** Live listings on disabled accounts (no column): show a notice. */
  hiddenLiveListings: number
}

export const toMatrixDto = (m: MatrixResult): ListingMatrixDto => ({
  columns: m.columns.map(toAccountColumnDto),
  rows: m.rows.map((r) => ({ product: toListItemDto({ ...r.product.product, primaryImageId: r.product.primaryImageId, imageCount: r.product.imageCount }), cells: r.cells.map(toCellDto) })),
  total: m.total, page: m.page, pageSize: m.pageSize, pageCount: pageCount(m.total, m.pageSize), flatSuggested: m.flatSuggested, hiddenLiveListings: m.hiddenLiveListings,
})

export type FlatListingDto = { product: ProductListItemDto; account: AccountColumnDto; cell: CellDto }
export type FlatListingsDto = { items: FlatListingDto[]; total: number; page: number; pageSize: number; pageCount: number }
export const toFlatDto = (f: FlatResult): FlatListingsDto => ({
  items: f.rows.map((r) => ({ product: toListItemDto({ ...r.product.product, primaryImageId: r.product.primaryImageId, imageCount: r.product.imageCount }), account: toAccountColumnDto(r.account), cell: toCellDto(r.cell) })),
  total: f.total, page: f.page, pageSize: f.pageSize, pageCount: pageCount(f.total, f.pageSize),
})

// ------------------------------------------------------------------------------------------------------------------ channel

export type ChannelFieldDto = {
  field: ChannelField
  /** The product's shared value (price as Money JSON; `null` when none; `shipping` and `policies` have no product value). */
  inherited: Json
  /** The channel's own value; null while inherited. */
  override: Json
  /** What would be published (attributes: product attributes with the override merged key by key). */
  effective: Json
  overridden: boolean
}
export type RevisionSummaryDto = {
  id: string
  revisionNumber: number
  productVersion: number
  payloadHash: string
  approvedAt: string | null
  approvedBy: string | null
  /** The newest approved revision shows its status today (`valid` or `stale`); older ones are `superseded`. */
  status: RevisionSummary['status']
  isPublished: boolean
  validation: { ok: boolean; errorCount: number; warningCount: number } | null
}
export type ChannelDto = {
  listing: { id: string; version: number; productId: string; accountId: string }
  product: ProductDto
  account: AccountColumnDto
  cell: CellDto
  fields: ChannelFieldDto[]
  /** Keys of the overrides this screen does not manage (provider-specific fields): read-only. */
  otherOverrideKeys: string[]
  shippingProfiles: { id: string; name: string }[]
  /** Newest first, at most 10. */
  revisions: RevisionSummaryDto[]
}

export const toChannelDto = (v: ChannelView): ChannelDto => ({
  listing: { id: v.listing.id, version: v.listing.version, productId: v.listing.productId, accountId: v.listing.accountId },
  product: toProductDto(v.product),
  account: toAccountColumnDto(v.account),
  cell: toCellDto(v.cell),
  fields: v.fields.map((f) => ({ field: f.field, inherited: f.inherited as Json, override: (f.override ?? null) as Json, effective: f.effective as Json, overridden: f.overridden })),
  otherOverrideKeys: [...v.otherOverrideKeys],
  shippingProfiles: v.shippingProfiles.map((p) => ({ id: p.id, name: p.name })),
  revisions: v.revisions.map((r) => ({ id: r.id, revisionNumber: r.revisionNumber, productVersion: r.productVersion, payloadHash: r.payloadHash, approvedAt: iso(r.approvedAt), approvedBy: r.approvedBy, status: r.status, isPublished: r.isPublished, validation: r.validation })),
})

export type UpdateOverridesResultDto =
  | { ok: true; unchanged: boolean; changedFields: ChannelField[]; approval: { before: 'none' | 'not_approved' | 'valid' | 'stale'; after: 'none' | 'not_approved' | 'valid' | 'stale'; invalidatesApproval: boolean } | null; channel: ChannelDto }
  | { ok: false; code: 'version_conflict'; latest: ChannelDto }
  | { ok: false; code: 'invalid_override'; issues: { field: string; code: string }[] }

export type RevisionSnapshotDto = {
  id: string
  listingId: string
  revisionNumber: number
  productVersion: number
  /** The payload exactly as approved (`schemaVersion`, title, description, keywords, category, condition, attributes, price, images, overrides). */
  payload: Json
  payloadHash: string
  approvedAt: string | null
  approvedBy: string | null
  /** The local validation as it was at approval (null for a revision made before M04). */
  validationSnapshot: Json
}
export const toRevisionSnapshotDto = (r: RevisionSnapshot): RevisionSnapshotDto => ({
  id: r.id, listingId: r.listingId, revisionNumber: r.revisionNumber, productVersion: r.productVersion, payload: r.payload as Json, payloadHash: r.payloadHash,
  approvedAt: iso(r.approvedAt), approvedBy: r.approvedBy, validationSnapshot: (r.validationSnapshot ?? null) as Json,
})

// ------------------------------------------------------------------------------------------------------------------ prepare, validate, approve

export type PrepareResultDto = { accountId: string; decision: PrepareResult['decision']; listingId: string | null; code: string | null }
export type ApproveResultDto = {
  listingId: string
  decision: ApproveResult['decision']
  revisionId: string | null
  revisionNumber: number | null
  code: string | null
  currentPayloadHash: string | null
  issues: ValidationIssueDto[]
}
export const toApproveResultDto = (r: ApproveResult): ApproveResultDto => ({
  listingId: r.listingId, decision: r.decision, revisionId: r.revisionId, revisionNumber: r.revisionNumber, code: r.code, currentPayloadHash: r.currentPayloadHash,
  issues: r.issues.map((i) => ({ code: i.code, field: i.field, severity: i.severity, phase: i.phase, ...(i.limit === undefined ? {} : { limit: i.limit }) })),
})

// ------------------------------------------------------------------------------------------------------------------ commands

export type CommandTargetResultDto = {
  listingId: string
  productId: string | null
  accountId: string | null
  /** `would_queue` (preview), `queued`, `already_requested` (the same command is open: nothing new was created), `refused`. */
  decision: TargetResult['decision']
  /** The remote action a `would_queue` or `queued` command means: `create`, `relist`, `update` or `end`. */
  action: TargetResult['action']
  /** Every reason when `refused` (`COMMAND_BLOCK_CODES`), with the blank payload `fields` for `missing_channel_fields`. */
  blocks: { code: string; fields?: string[] }[]
  revisionId: string | null
  intentId: string | null
}
export const toCommandTargetResultDto = (r: TargetResult): CommandTargetResultDto => ({
  listingId: r.listingId, productId: r.productId, accountId: r.accountId, decision: r.decision, action: r.action,
  blocks: r.blocks.map((b) => ({ code: b.code, ...(b.fields ? { fields: [...b.fields] } : {}) })), revisionId: r.revisionId, intentId: r.intentId,
})

export type BatchItemDto = { intentId: string; listingId: string | null; command: ListingCommand | null; status: string; code: string | null; attempts: number; completedAt: string | null }
export type BatchResultsDto = {
  batchId: string
  items: BatchItemDto[]
  /** Count per intent status (`pending`, `in_progress`, `succeeded`, `failed`, `uncertain`, `cancelled`). */
  counts: Record<string, number>
  /** Every intent is settled (`succeeded`, `failed` or `cancelled`): stop polling. */
  done: boolean
}
export function toBatchResultsDto(batchId: string, rows: readonly BatchResultRow[]): BatchResultsDto {
  const counts: Record<string, number> = {}
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1
  return {
    batchId,
    items: rows.map((r) => ({ intentId: r.intentId, listingId: r.listingId, command: r.command, status: r.status, code: errorCode(r.code), attempts: r.attempts, completedAt: iso(r.completedAt) })),
    counts,
    done: rows.every((r) => r.status === 'succeeded' || r.status === 'failed' || r.status === 'cancelled'),
  }
}
