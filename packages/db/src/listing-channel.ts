// Channel listings (task M04): prepare a listing on an account, read and edit its channel overrides, validate, and approve revisions.
// Free functions over a Db or Tx like the rest of the data layer; every query is scoped by `workspaceId` and every write records ONE audit
// event in its own transaction. Nothing here calls a marketplace. Authorisation is the caller's job (requireAuth + requireWorkspace).
//
// APPROVAL RULES
//  - An approval is a NEW immutable `listing_revisions` row made already approved: payload (`payloadToJson`), its SHA-256 hash, the product
//    version, the approver and time, and the local validation as it was (`validation_snapshot`). The hash is computed from
//    `readMaterialContent` + the listing's overrides, the very function M05 uses to decide whether an approval is still fresh, so a revision
//    made here is current for `canPublish` until the product content or the overrides change.
//  - The caller names the hash it SAW (`expectedPayloadHash`): if the content or the overrides changed since, nothing is approved
//    (`payload_changed`). Content-phase validation errors refuse the approval (`validation_failed`); publish-phase issues (zero stock, account
//    state) do not: they block the publish command, not the approval of the content.
//  - Approving the payload that is already approved and current writes nothing (`unchanged`).
//  - Editing the overrides changes the payload hash, so an approval made before the edit becomes `stale` (reported by `updateListingOverrides`).
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import {
  PAYLOAD_SCHEMA_VERSION, applyOverridePatch, approvalStatus, buildListingPayload, changedOverrideFields, normalizeOverridePatch, payloadHash, payloadToJson, readAccountCapabilities,
  resolveChannelFields, validateListingLocally, type ApprovalStatus, type ChannelField, type ChannelFieldView, type JsonObject, type LocalValidation, type OverrideIssue, type RevisionRecord,
} from '@marketplace/domain'
import type { Db, DbOrTx, Tx } from './client.ts'
import { recordAudit, type AuditActor } from './audit.ts'
import { MAX_COMMAND_TARGETS, payloadOfRevision, readMaterialContent } from './listing-commands.ts'
import { accountColumn, loadCells, type AccountColumn, type AccountRow, type CellView, type ListingRow } from './listing-matrix.ts'
import { listingRevisions, listings, marketplaceAccounts, products, shippingProfiles } from './schema/index.ts'
import type { ProductRow } from './products.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HASH = /^[0-9a-f]{64}$/

export type ListingErrorCode = 'not_found' | 'invalid_input'
export class ListingError extends Error {
  readonly code: ListingErrorCode
  constructor(code: ListingErrorCode) {
    super(code)
    this.name = 'ListingError'
    this.code = code
  }
}

type RevisionRow = typeof listingRevisions.$inferSelect

async function loadListing(executor: DbOrTx, workspaceId: string, listingId: string, lock = false): Promise<{ listing: ListingRow; product: ProductRow; account: AccountRow } | null> {
  if (!UUID.test(listingId)) return null
  const query = executor.select().from(listings).where(and(eq(listings.id, listingId), eq(listings.workspaceId, workspaceId)))
  const [listing] = await (lock ? query.for('update') : query)
  if (!listing) return null
  const [product] = await executor.select().from(products).where(and(eq(products.id, listing.productId), eq(products.workspaceId, workspaceId)))
  const [account] = await executor.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, listing.accountId), eq(marketplaceAccounts.workspaceId, workspaceId)))
  return product && account ? { listing, product, account } : null
}

async function latestApproved(executor: DbOrTx, workspaceId: string, listingId: string): Promise<RevisionRow | null> {
  const [row] = await executor.select().from(listingRevisions)
    .where(and(eq(listingRevisions.workspaceId, workspaceId), eq(listingRevisions.listingId, listingId), sql`${listingRevisions.approvedAt} is not null`))
    .orderBy(desc(listingRevisions.revisionNumber)).limit(1)
  return row ?? null
}

const statusOf = (revision: RevisionRow | null, productVersion: number, hash: string): ApprovalStatus | 'none' => {
  if (!revision) return 'none'
  const record: RevisionRecord = { productVersion: revision.productVersion, payload: payloadOfRevision(revision.payload), payloadHash: revision.payloadHash, approved: revision.approvedAt !== null }
  return approvalStatus(record, { productVersion, payloadHash: hash })
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Prepare

export type PrepareDecision = 'created' | 'exists' | 'refused'
export type PrepareResult = {
  readonly accountId: string
  readonly decision: PrepareDecision
  readonly listingId: string | null
  /** Why not: `account_not_found`, `account_disabled`, `account_reauth_required`, `manifest_unavailable`, `product_archived`, `request_failed`. */
  readonly code: string | null
}

/**
 * Creates the (empty) listing of one product on each named account: desired inactive, observed unknown, never published, which the matrix
 * shows as `not_listed`. Idempotent (the unique product + account pair): an existing listing is returned as `exists`. One transaction and
 * one audit event per account; a refusal for one account never affects another.
 */
export async function prepareListings(db: Db, input: { workspaceId: string; actor: AuditActor; productId: string; accountIds: readonly string[]; correlationId?: string }): Promise<PrepareResult[]> {
  const { workspaceId, productId } = input
  if (!Array.isArray(input.accountIds) || input.accountIds.length === 0 || input.accountIds.length > 50) throw new ListingError('invalid_input')
  const [product] = UUID.test(productId) ? await db.select().from(products).where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId))) : []
  if (!product) throw new ListingError('not_found')
  const out: PrepareResult[] = []
  for (const accountId of [...new Set(input.accountIds.map((a) => a.toLowerCase()))]) {
    try {
      out.push(await db.transaction((tx) => prepareOne(tx, { ...input, accountId })))
    } catch {
      out.push({ accountId, decision: 'refused', listingId: null, code: 'request_failed' })
    }
  }
  return out
}

async function prepareOne(tx: Tx, input: { workspaceId: string; actor: AuditActor; productId: string; accountId: string; correlationId?: string }): Promise<PrepareResult> {
  const { workspaceId, productId, accountId } = input
  const refuse = (code: string): PrepareResult => ({ accountId, decision: 'refused', listingId: null, code })
  const [account] = UUID.test(accountId) ? await tx.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, accountId), eq(marketplaceAccounts.workspaceId, workspaceId))) : []
  if (!account) return refuse('account_not_found')
  const [product] = await tx.select().from(products).where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId))).for('share')
  if (!product) return refuse('product_not_found')
  const [existing] = await tx.select().from(listings).where(and(eq(listings.workspaceId, workspaceId), eq(listings.productId, productId), eq(listings.accountId, accountId)))
  if (existing) return { accountId, decision: 'exists', listingId: existing.id, code: null }
  if (product.archivedAt !== null) return refuse('product_archived')
  if (!account.enabled) return refuse('account_disabled')
  if (account.health === 'reauth_required') return refuse('account_reauth_required')
  if (!readAccountCapabilities(account.capabilities).known) return refuse('manifest_unavailable')
  const [created] = await tx.insert(listings).values({ workspaceId, productId, accountId }).onConflictDoNothing().returning()
  if (!created) {
    const [again] = await tx.select().from(listings).where(and(eq(listings.workspaceId, workspaceId), eq(listings.productId, productId), eq(listings.accountId, accountId)))
    return { accountId, decision: 'exists', listingId: again?.id ?? null, code: null }
  }
  await recordAudit(tx, { workspaceId, actor: input.actor, source: 'ui', action: 'listing.prepare', targetType: 'listing', targetId: created.id, change: { productId, accountId }, correlationId: input.correlationId ?? null })
  return { accountId, decision: 'created', listingId: created.id, code: null }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Read

export type RevisionSummary = {
  readonly id: string
  readonly revisionNumber: number
  readonly productVersion: number
  readonly payloadHash: string
  readonly approvedAt: Date | null
  readonly approvedBy: string | null
  /** The newest approved revision: its approval status today; every older one is `superseded`. */
  readonly status: ApprovalStatus | 'superseded'
  readonly isPublished: boolean
  readonly validation: { readonly ok: boolean; readonly errorCount: number; readonly warningCount: number } | null
}

export type ChannelView = {
  readonly listing: ListingRow
  readonly product: ProductRow
  readonly account: AccountColumn
  readonly cell: CellView
  /** Per channel field: inherited value, override, effective value, overridden flag. */
  readonly fields: readonly ChannelFieldView[]
  /** The unknown keys of `overrides` this task does not manage (`providerFields`...), shown read-only. */
  readonly otherOverrideKeys: readonly string[]
  /** The account's shipping profiles (for the `shipping` choice); empty when none were loaded. */
  readonly shippingProfiles: readonly { readonly id: string; readonly name: string }[]
  readonly revisions: readonly RevisionSummary[]
}

const snapshotSummary = (snapshot: unknown): RevisionSummary['validation'] => {
  const s = snapshot as { ok?: unknown; errorCount?: unknown; warningCount?: unknown } | null
  return s && typeof s === 'object' && typeof s.ok === 'boolean' && Number.isInteger(s.errorCount) && Number.isInteger(s.warningCount)
    ? { ok: s.ok, errorCount: s.errorCount as number, warningCount: s.warningCount as number }
    : null
}

/** Everything the channel override panel shows for one listing. Null: no such listing in this workspace. */
export async function readChannelView(db: DbOrTx, workspaceId: string, listingId: string): Promise<ChannelView | null> {
  const loaded = await loadListing(db, workspaceId, listingId)
  if (!loaded) return null
  const { listing, product, account } = loaded
  const [cell] = await loadCells(db, workspaceId, [{ product, account, listing }])
  const content = await readMaterialContent(db, product)
  const overrides = listing.overrides as JsonObject
  const revisionRows = await db.select().from(listingRevisions).where(and(eq(listingRevisions.workspaceId, workspaceId), eq(listingRevisions.listingId, listing.id)))
    .orderBy(desc(listingRevisions.revisionNumber)).limit(10)
  const newestApproved = revisionRows.find((r) => r.approvedAt !== null)
  const profiles = await db.select({ id: shippingProfiles.externalProfileId, name: shippingProfiles.name }).from(shippingProfiles)
    .where(and(eq(shippingProfiles.workspaceId, workspaceId), eq(shippingProfiles.accountId, account.id))).orderBy(asc(shippingProfiles.name), asc(shippingProfiles.id))
  const known = new Set<string>(resolveChannelFields(content, {}).map((f) => f.field))
  return {
    listing, product, account: accountColumn(account), cell: cell!,
    fields: resolveChannelFields(content, overrides),
    otherOverrideKeys: Object.keys(overrides).filter((k) => !known.has(k)).sort(),
    shippingProfiles: profiles,
    revisions: revisionRows.map((r): RevisionSummary => ({
      id: r.id, revisionNumber: r.revisionNumber, productVersion: r.productVersion, payloadHash: r.payloadHash, approvedAt: r.approvedAt, approvedBy: r.approvedBy,
      status: r.approvedAt === null ? 'not_approved' : r.id === newestApproved?.id ? (cell!.approval.status === 'none' ? 'not_approved' : cell!.approval.status) : 'superseded',
      isPublished: listing.publishedRevisionId === r.id, validation: snapshotSummary(r.validationSnapshot),
    })),
  }
}

/** The cells (state, validation, actions) of the named listings, in input order; unknown ids are skipped. Used by `validateListings` and to refresh after a write. */
export async function readListingCells(db: DbOrTx, workspaceId: string, listingIds: readonly string[]): Promise<CellView[]> {
  const ids = [...new Set(listingIds.filter((id) => UUID.test(id)))]
  if (ids.length === 0) return []
  const rows = await db.select({ listing: listings, product: products, account: marketplaceAccounts }).from(listings)
    .innerJoin(products, eq(products.id, listings.productId)).innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, listings.accountId))
    .where(and(eq(listings.workspaceId, workspaceId), inArray(listings.id, ids)))
  const byId = new Map(rows.map((r) => [r.listing.id, r]))
  const ordered = ids.flatMap((id) => { const r = byId.get(id); return r ? [r] : [] })
  return loadCells(db, workspaceId, ordered)
}

/** The accounts of the named listings (for the capability pre-check of a command), keyed by listing id. */
export async function readListingAccounts(db: DbOrTx, workspaceId: string, listingIds: readonly string[]): Promise<Map<string, AccountRow>> {
  const ids = listingIds.filter((id) => UUID.test(id))
  if (ids.length === 0) return new Map()
  const rows = await db.select({ listingId: listings.id, account: marketplaceAccounts }).from(listings)
    .innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, listings.accountId)).where(and(eq(listings.workspaceId, workspaceId), inArray(listings.id, ids)))
  return new Map(rows.map((r) => [r.listingId, r.account]))
}

export type RevisionSnapshot = {
  readonly id: string
  readonly listingId: string
  readonly revisionNumber: number
  readonly productVersion: number
  readonly payload: unknown
  readonly payloadHash: string
  readonly approvedAt: Date | null
  readonly approvedBy: string | null
  readonly validationSnapshot: unknown
}

/** One revision exactly as it was approved (payload and validation snapshot). Null: not in this workspace. */
export async function readRevisionSnapshot(db: DbOrTx, workspaceId: string, revisionId: string): Promise<RevisionSnapshot | null> {
  if (!UUID.test(revisionId)) return null
  const [r] = await db.select().from(listingRevisions).where(and(eq(listingRevisions.id, revisionId), eq(listingRevisions.workspaceId, workspaceId)))
  return r ? { id: r.id, listingId: r.listingId, revisionNumber: r.revisionNumber, productVersion: r.productVersion, payload: r.payload, payloadHash: r.payloadHash, approvedAt: r.approvedAt, approvedBy: r.approvedBy, validationSnapshot: r.validationSnapshot } : null
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Edit overrides

export type UpdateOverridesResult =
  | { readonly kind: 'conflict'; readonly latest: ListingRow }
  | { readonly kind: 'invalid'; readonly issues: readonly OverrideIssue[] }
  | { readonly kind: 'unchanged'; readonly listing: ListingRow }
  | {
      readonly kind: 'updated'
      readonly listing: ListingRow
      readonly changedFields: readonly ChannelField[]
      /** The newest approved revision against the payload before and after the edit. `invalidatesApproval`: it was valid and no longer is. */
      readonly approval: { readonly before: ApprovalStatus | 'none'; readonly after: ApprovalStatus | 'none'; readonly invalidatesApproval: boolean }
    }

/**
 * Sets or clears channel overrides of ONE listing (`patch`: `{ field: value | null }`; null or blank clears, see `normalizeOverridePatch`).
 * Version-checked on `listings.version`: a stale `expectedVersion` writes nothing and returns the latest row. One audit event
 * (`listing.overrides.update`, field names with before and after) in the same transaction. Overrides are part of the revision payload,
 * so the result says whether the edit made the approval stale. Throws `ListingError('not_found')`.
 */
export async function updateListingOverrides(
  db: Db,
  input: { workspaceId: string; actor: AuditActor; listingId: string; expectedVersion: number; patch: unknown; correlationId?: string },
): Promise<UpdateOverridesResult> {
  const normalised = normalizeOverridePatch(input.patch)
  if (!normalised.ok) return { kind: 'invalid', issues: normalised.issues }
  return db.transaction(async (tx) => {
    const loaded = await loadListing(tx, input.workspaceId, input.listingId, true)
    if (!loaded) throw new ListingError('not_found')
    const { listing, product } = loaded
    if (listing.version !== input.expectedVersion) return { kind: 'conflict', latest: listing }
    const before = listing.overrides as JsonObject
    const after = applyOverridePatch(before, normalised)
    const changedFields = changedOverrideFields(before, after)
    if (changedFields.length === 0) return { kind: 'unchanged', listing }
    const content = await readMaterialContent(tx, product)
    const revision = await latestApproved(tx, input.workspaceId, listing.id)
    const statusBefore = statusOf(revision, product.version, payloadHash(buildListingPayload(content, before)))
    const statusAfter = statusOf(revision, product.version, payloadHash(buildListingPayload(content, after)))
    const [updated] = await tx.update(listings).set({ overrides: after, version: sql`${listings.version} + 1` })
      .where(and(eq(listings.id, listing.id), eq(listings.workspaceId, input.workspaceId), eq(listings.version, input.expectedVersion))).returning()
    if (!updated) throw new ListingError('not_found')
    const invalidatesApproval = statusBefore === 'valid' && statusAfter !== 'valid'
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: input.actor, source: 'ui', action: 'listing.overrides.update', targetType: 'listing', targetId: listing.id,
      change: {
        fields: Object.fromEntries(changedFields.map((f) => [f, { from: before[f] ?? null, to: after[f] ?? null }])),
        versionFrom: listing.version, versionTo: updated.version, invalidatesApproval,
      },
      correlationId: input.correlationId ?? null,
    })
    return { kind: 'updated', listing: updated, changedFields, approval: { before: statusBefore, after: statusAfter, invalidatesApproval } }
  })
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Approve

export type ApproveTarget = { readonly listingId: string; /** The `approval.currentPayloadHash` the owner reviewed. */ readonly expectedPayloadHash: string }
export type ApproveDecision = 'approved' | 'unchanged' | 'refused'
export type ApproveResult = {
  readonly listingId: string
  readonly decision: ApproveDecision
  readonly revisionId: string | null
  readonly revisionNumber: number | null
  /** `listing_not_found`, `payload_changed`, `validation_failed`, `request_failed`. */
  readonly code: string | null
  /** `payload_changed`: the hash as it is now, so the screen can show the difference and ask again. */
  readonly currentPayloadHash: string | null
  /** `validation_failed` (and `approved`: the snapshot's issues, warnings included). */
  readonly issues: LocalValidation['issues']
}

export const VALIDATION_SNAPSHOT_VERSION = 1

/**
 * Approves the CURRENT payload of each listing (content + channel overrides) as a new immutable revision, with its validation snapshot.
 * Each target is its own transaction (listing row locked, one audit event `listing.revision_approved`): a refusal or an error on one
 * never touches another. See the module comment for the rules.
 */
export async function approveListingRevisions(db: Db, input: { workspaceId: string; userId: string; targets: readonly ApproveTarget[]; correlationId?: string }): Promise<ApproveResult[]> {
  const targets = input.targets
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_COMMAND_TARGETS) throw new ListingError('invalid_input')
  const out: ApproveResult[] = []
  const seen = new Set<string>()
  for (const target of targets) {
    if (typeof target?.listingId !== 'string' || typeof target.expectedPayloadHash !== 'string' || !HASH.test(target.expectedPayloadHash)) throw new ListingError('invalid_input')
    const key = target.listingId.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    try {
      out.push(await db.transaction((tx) => approveOne(tx, { ...input, target })))
    } catch {
      out.push(refusedApproval(target.listingId, 'request_failed'))
    }
  }
  return out
}

const refusedApproval = (listingId: string, code: string, extra: Partial<ApproveResult> = {}): ApproveResult => ({ listingId, decision: 'refused', revisionId: null, revisionNumber: null, code, currentPayloadHash: null, issues: [], ...extra })

async function approveOne(tx: Tx, input: { workspaceId: string; userId: string; target: ApproveTarget; correlationId?: string }): Promise<ApproveResult> {
  const { workspaceId, target } = input
  const loaded = await loadListing(tx, workspaceId, target.listingId, true)
  if (!loaded) return refusedApproval(target.listingId, 'listing_not_found')
  const { listing, product, account } = loaded
  const content = await readMaterialContent(tx, product)
  const overrides = listing.overrides as JsonObject
  const payload = buildListingPayload(content, overrides)
  const hash = payloadHash(payload)
  if (hash !== target.expectedPayloadHash.toLowerCase()) return refusedApproval(listing.id, 'payload_changed', { currentPayloadHash: hash })
  const caps = readAccountCapabilities(account.capabilities)
  const profileRows = await tx.select({ id: shippingProfiles.externalProfileId }).from(shippingProfiles).where(and(eq(shippingProfiles.workspaceId, workspaceId), eq(shippingProfiles.accountId, account.id)))
  const validation = validateListingLocally({
    product: { status: product.status, archived: product.archivedAt !== null, available: product.onHand - product.reserved, content },
    account: { enabled: account.enabled, health: account.health as never }, caps, overrides, knownShippingProfiles: profileRows.length > 0 ? profileRows.map((p) => p.id) : null,
  })
  if (!validation.approvable) return refusedApproval(listing.id, 'validation_failed', { currentPayloadHash: hash, issues: validation.issues })

  const newest = await latestApproved(tx, workspaceId, listing.id)
  if (newest && statusOf(newest, product.version, hash) === 'valid' && newest.payloadHash === hash) {
    return { listingId: listing.id, decision: 'unchanged', revisionId: newest.id, revisionNumber: newest.revisionNumber, code: null, currentPayloadHash: hash, issues: validation.issues }
  }
  const [max] = await tx.select({ n: sql<number>`coalesce(max(${listingRevisions.revisionNumber}), 0)::int` }).from(listingRevisions).where(and(eq(listingRevisions.workspaceId, workspaceId), eq(listingRevisions.listingId, listing.id)))
  const revisionNumber = (max?.n ?? 0) + 1
  const snapshot = {
    schemaVersion: VALIDATION_SNAPSHOT_VERSION, checkedAt: new Date().toISOString(), productVersion: product.version, payloadHash: hash,
    ok: validation.ok, approvable: validation.approvable, errorCount: validation.errorCount, warningCount: validation.warningCount, requiredFields: validation.requiredFields,
    issues: validation.issues.map((i) => ({ code: i.code, field: i.field, severity: i.severity, phase: i.phase, ...(i.limit === undefined ? {} : { limit: i.limit }) })),
    account: { providerKey: account.providerKey, health: account.health, enabled: account.enabled, manifestVersion: caps.providerVersion },
    availableUnits: product.onHand - product.reserved,
  }
  const [revision] = await tx.insert(listingRevisions).values({
    workspaceId, listingId: listing.id, revisionNumber, productVersion: product.version, payload: payloadToJson(payload) as never, schemaVersion: PAYLOAD_SCHEMA_VERSION,
    payloadHash: hash, validationSnapshot: snapshot, approvedBy: input.userId, approvedAt: sql`now()` as never,
  }).returning()
  await recordAudit(tx, {
    workspaceId, actor: { type: 'user', userId: input.userId }, source: 'ui', action: 'listing.revision_approved', targetType: 'listing', targetId: listing.id,
    change: { revisionId: revision!.id, revisionNumber, productVersion: product.version, payloadHash: hash, errorCount: validation.errorCount, warningCount: validation.warningCount },
    correlationId: input.correlationId ?? null,
  })
  return { listingId: listing.id, decision: 'approved', revisionId: revision!.id, revisionNumber, code: null, currentPayloadHash: hash, issues: validation.issues }
}
