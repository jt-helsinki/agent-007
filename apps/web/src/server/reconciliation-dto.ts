// Reconciliation DTOs (task S04): what the browser receives. Fixed codes, ids, counts, ISO timestamps and the owner's own listing values; never a
// provider message, a token, a credential reference or buyer data. Pure mapping.
import type { DifferenceRow, PreviewResult, ResolveResult, RunStatusRow } from '@marketplace/db'
import { ALLOWED_CHOICES, type DifferenceKind, type DifferenceStatus, type ResolutionChoice } from '@marketplace/domain'
import { readBaseline, readRemote } from '@marketplace/db'

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString())
const FIXED = /^[a-z][a-z0-9_]{0,63}$/

export type ListingValuesDto = {
  state: 'unknown' | 'draft' | 'active' | 'inactive' | 'sold'
  quantity: number | null
  /** The owner's listing title as shown at the marketplace (or expected locally); null: not known. */
  title: string | null
  price: { minor: string; currency: string } | null
  /** The provider's revision token (opaque). */
  revision: string | null
}

export type DifferenceDto = {
  id: string
  accountId: string
  accountName: string
  providerKey: string
  /** The local listing; null for an orphan until it is adopted. */
  listingId: string | null
  productId: string | null
  productSku: string | null
  productTitle: string | null
  externalListingId: string
  kind: DifferenceKind
  status: DifferenceStatus
  /** Which fields differ (`title`, `price`, `quantity`, `state`, `revision`, `drift_flag`); empty for missing, orphan and unknown. */
  fields: string[]
  /** What the marketplace shows (null for missing and unknown). */
  remote: ListingValuesDto | null
  /** What we last observed or published, when the difference was found (null for an orphan). */
  local: (ListingValuesDto & { desiredState: 'active' | 'inactive' }) | null
  /** `unknown` only: the adapter's closed error code. */
  detailCode: string | null
  firstSeenAt: string
  lastSeenAt: string
  resolvedAt: string | null
  resolution: string | null
  ignoreReason: string | null
  reopenCount: number
  /** Send it back as `expectedVersion`: a resolution against an older version is refused. */
  version: number
  /** The choices the owner may preview now (empty unless open). */
  choices: ResolutionChoice[]
}

export type DifferenceRowWithContext = DifferenceRow & { productId: string | null; productSku: string | null; productTitle: string | null; accountName: string; providerKey: string }

export function toDifferenceDto(row: DifferenceRowWithContext): DifferenceDto {
  const kind = row.kind as DifferenceKind
  const remote = readRemote(row.remote)
  const base = readBaseline(row.baseline)
  const hasRemote = kind === 'external_edit' || kind === 'state_mismatch' || kind === 'orphan_remote'
  const hasLocal = kind === 'external_edit' || kind === 'state_mismatch' || kind === 'remote_missing'
  return {
    id: row.id, accountId: row.accountId, accountName: row.accountName, providerKey: row.providerKey, listingId: row.listingId, productId: row.productId, productSku: row.productSku,
    productTitle: row.productTitle, externalListingId: row.externalListingId, kind, status: row.status as DifferenceStatus, fields: Array.isArray(row.fields) ? (row.fields as string[]) : [],
    remote: hasRemote ? { state: remote.state, quantity: remote.quantity, title: remote.title, price: remote.priceMinor !== null && remote.currency !== null ? { minor: remote.priceMinor, currency: remote.currency } : null, revision: remote.revision || null } : null,
    local: hasLocal ? { state: base.state, desiredState: base.desiredState, quantity: base.quantity, title: base.title, price: base.priceMinor !== null && base.currency !== null ? { minor: base.priceMinor, currency: base.currency } : null, revision: base.revision } : null,
    detailCode: row.detailCode !== null && FIXED.test(row.detailCode) ? row.detailCode : null,
    firstSeenAt: row.firstSeenAt.toISOString(), lastSeenAt: row.lastSeenAt.toISOString(), resolvedAt: iso(row.resolvedAt), resolution: row.resolution, ignoreReason: row.ignoreReason,
    reopenCount: row.reopenCount, version: row.version, choices: row.status === 'open' ? [...ALLOWED_CHOICES[kind]] : [],
  }
}

export type ReconciliationListDto = { items: DifferenceDto[]; total: number; page: number; pageSize: number; pageCount: number }

export type RunStatusDto = {
  accountId: string
  accountName: string
  providerKey: string
  enabled: boolean
  /** `idle` (never ran), `running`, `succeeded`, `partial`, `failed`, `skipped`. */
  status: string
  /** Fixed code of the last run (`ok`, `partial`, `list_unsupported`, `rate_limited`, ...); null: never ran. */
  lastCode: string | null
  lastStartedAt: string | null
  lastFinishedAt: string | null
  lastSuccessAt: string | null
  running: boolean
  /** An on-demand run was requested and has not started yet. */
  requested: boolean
  openDifferences: number
  /** Counts of the last run (remote, local, orphans, missing, unknown, differences, created, resolved, raced...). */
  counts: Record<string, number>
}

export const toRunStatusDto = (r: RunStatusRow): RunStatusDto => ({
  accountId: r.accountId, accountName: r.accountName, providerKey: r.providerKey, enabled: r.enabled, status: r.status, lastCode: r.lastCode, lastStartedAt: iso(r.lastStartedAt), lastFinishedAt: iso(r.lastFinishedAt),
  lastSuccessAt: iso(r.lastSuccessAt), running: r.running, requested: r.requestedAt !== null && !r.running, openDifferences: r.openDifferences, counts: { ...r.counts },
})

export type PreviewDto = Omit<Extract<PreviewResult, { found: true }>, 'found' | 'blocks'> & { blocks: string[] }

export function toPreviewDto(p: Extract<PreviewResult, { found: true }>): PreviewDto {
  const { found: _found, blocks, ...rest } = p
  return { ...rest, blocks: blocks.map((b) => b.code), warnings: [...p.warnings] } as PreviewDto
}

export type ResolveTargetResultDto = {
  differenceId: string
  /** `resolved`, `already_resolved` (a repeat: nothing changed) or `refused`. */
  outcome: ResolveResult['outcome']
  code: string | null
  /** The listing command machinery's own block codes when it refused the queued write. */
  blocks: string[]
  listingId: string | null
  /** The operation intent of a queued write (`getListingBatchResults` shows it settle through the intent's listing). */
  intentId: string | null
  warnings: string[]
}

export const toResolveDto = (r: ResolveResult): ResolveTargetResultDto => ({
  differenceId: r.differenceId, outcome: r.outcome, code: r.code, blocks: r.blocks.map((b) => b.code), listingId: r.listingId, intentId: r.intentId, warnings: [...r.warnings],
})
