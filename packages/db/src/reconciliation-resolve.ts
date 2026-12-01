// Resolving reconciliation differences (task S04): EXPLICIT, PREVIEW FIRST, nothing automatic. Four rules hold for every choice:
//  1. The owner's choice and the difference `version` they previewed come in together; if the remote moved since (the record changed) the resolution is refused (`stale_difference`).
//  2. Product inventory and stock are never touched (an adopted listing changes no quantity of the product; the product's status follows the usual confirmed-event rules).
//  3. A provider write is only ever queued through the listing command machinery (`queueOne`: the M05 plan, an operation intent, the expected remote revision), never made here.
//  4. One transaction per difference: the decision, the change, the audit event and any queued job commit together or not at all.
// The preview and the resolution share `evaluate`, so the preview says what the resolution will do or refuse.
import { randomUUID } from 'node:crypto'
import { and, eq, ne, sql } from 'drizzle-orm'
import {
  describeResolution, planListingCommand, type CommandBlock, type DifferenceKind, type IgnoreReason, type ListingCommand, type ResolutionEffect, type ResolutionRisk, type ResolutionWarning, type ResolveRefusal,
  type ResolutionChoice,
} from '@marketplace/domain'
import type { Db, DbOrTx, Tx } from './client.ts'
import { recordAudit, type AuditActor } from './audit.ts'
import { transitionProductStatus } from './inventory.ts'
import { loadCommandTarget, queueOne } from './listing-commands.ts'
import { readRemote, type DifferenceRow, type RemoteSnapshot } from './reconciliation.ts'
import { listingExternalRefs, listings, products, reconciliationDifferences } from './schema/index.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ResolveInput = {
  workspaceId: string
  differenceId: string
  /** The `version` of the difference the owner previewed. */
  expectedVersion: number
  choice: ResolutionChoice
  /** An orphan has no product: the owner picks the product the adopted or withdrawn listing belongs to. */
  productId?: string
  ignoreReason?: IgnoreReason
  /** Adopting a live listing of a product that is already live elsewhere needs this (preview warning `duplicate_exposure`). */
  acknowledgeDuplicateExposure?: boolean
  actor: AuditActor
}

type Evaluation = {
  readonly difference: DifferenceRow | null
  readonly listing: typeof listings.$inferSelect | null
  readonly product: typeof products.$inferSelect | null
  readonly refusal: ResolveRefusal | null
  readonly alreadyResolved: boolean
  readonly warnings: ResolutionWarning[]
  readonly needsAcknowledgement: boolean
  readonly blocks: CommandBlock[]
}

const refused = (difference: DifferenceRow | null, refusal: ResolveRefusal, over: Partial<Evaluation> = {}): Evaluation => ({
  difference, listing: null, product: null, refusal, alreadyResolved: false, warnings: [], needsAcknowledgement: false, blocks: [], ...over,
})

/** Another listing of the product, on another account, that is live at its marketplace. */
async function liveElsewhere(executor: DbOrTx, workspaceId: string, productId: string, accountId: string): Promise<boolean> {
  const [row] = await executor.select({ n: sql<number>`count(*)::int` }).from(listings)
    .where(and(eq(listings.workspaceId, workspaceId), eq(listings.productId, productId), ne(listings.accountId, accountId), eq(listings.observedState, 'active')))
  return (row?.n ?? 0) > 0
}

async function evaluate(executor: DbOrTx, input: Omit<ResolveInput, 'actor' | 'expectedVersion'> & { expectedVersion?: number }, lock: boolean): Promise<Evaluation> {
  if (!UUID.test(input.differenceId)) return refused(null, 'not_found')
  const [peek] = await executor.select().from(reconciliationDifferences).where(and(eq(reconciliationDifferences.id, input.differenceId), eq(reconciliationDifferences.workspaceId, input.workspaceId)))
  if (!peek) return refused(null, 'not_found')
  // Lock order everywhere: the listing, then the difference.
  let listing: typeof listings.$inferSelect | null = null
  if (peek.listingId) {
    const q = executor.select().from(listings).where(and(eq(listings.id, peek.listingId), eq(listings.workspaceId, input.workspaceId)))
    ;[listing = null] = await (lock ? q.for('update') : q)
  }
  const dq = executor.select().from(reconciliationDifferences).where(and(eq(reconciliationDifferences.id, input.differenceId), eq(reconciliationDifferences.workspaceId, input.workspaceId)))
  const [d] = await (lock ? dq.for('update') : dq)
  if (!d) return refused(null, 'not_found')
  const kind = d.kind as DifferenceKind
  const preview = describeResolution(kind, input.choice)
  if (!preview.allowed) return refused(d, 'choice_not_allowed', { listing })
  if (d.status !== 'open') return refused(d, 'not_open', { listing, alreadyResolved: d.status === 'resolved' && d.resolution === input.choice })
  if (input.expectedVersion !== undefined && input.expectedVersion !== d.version) return refused(d, 'stale_difference', { listing })
  if (input.choice === 'ignore' && input.ignoreReason === undefined) return refused(d, 'ignore_reason_required', { listing })

  const remote = readRemote(d.remote)
  const warnings: ResolutionWarning[] = []
  let product: typeof products.$inferSelect | null = null

  if (kind === 'orphan_remote') {
    if (input.choice !== 'ignore') {
      if (input.productId === undefined) return refused(d, 'product_required')
      if (!UUID.test(input.productId)) return refused(d, 'product_not_found')
      const pq = executor.select().from(products).where(and(eq(products.id, input.productId), eq(products.workspaceId, input.workspaceId)))
      ;[product = null] = await (lock ? pq.for('update') : pq)
      if (!product) return refused(d, 'product_not_found')
      const [clash] = await executor.select({ id: listings.id }).from(listings)
        .where(and(eq(listings.workspaceId, input.workspaceId), eq(listings.accountId, d.accountId), sql`(${listings.productId} = ${product.id} or ${listings.externalListingId} = ${d.externalListingId})`))
      if (clash) return refused(d, 'listing_exists', { product })
    }
  } else if (input.choice !== 'ignore' || listing) {
    if (!listing) return refused(d, 'listing_not_found')
    if (listing.externalListingId !== d.externalListingId) return refused(d, 'stale_difference', { listing })
    if (input.choice !== 'ignore' && listing.operationState !== 'idle') return refused(d, 'listing_busy', { listing })
    const [p] = await executor.select().from(products).where(and(eq(products.id, listing.productId), eq(products.workspaceId, input.workspaceId)))
    product = p ?? null
  }

  let needsAcknowledgement = false
  let blocks: CommandBlock[] = []
  if (input.choice === 'adopt' && product) {
    if (remote.state === 'active') {
      if (await liveElsewhere(executor, input.workspaceId, product.id, d.accountId)) {
        warnings.push('duplicate_exposure')
        needsAcknowledgement = true
      }
      if (product.onHand - product.reserved <= 0) warnings.push('no_stock_available')
      if (!listing || listing.desiredState !== 'active') warnings.push('listing_goes_live_locally')
    }
  }
  if (input.choice === 'push_local' || input.choice === 'withdraw') {
    if (input.choice === 'push_local') warnings.push('overwrites_remote_edit')
    if (input.choice === 'withdraw' && remote.state === 'active') warnings.push('ends_live_listing')
    if (listing) {
      const command: ListingCommand = input.choice === 'withdraw' ? 'delist' : remote.state === 'inactive' ? 'publish' : 'update'
      const loaded = await loadCommandTarget(executor, { workspaceId: input.workspaceId, listingId: listing.id, command })
      if (loaded) {
        const plan = planListingCommand(command, { ...loaded.snapshot, listing: { ...loaded.snapshot.listing, observedState: remote.state, remoteRevision: remote.revision, drift: false } })
        if (!plan.ok) blocks = [...plan.blocks]
      }
    } else if (input.choice === 'withdraw' && remote.state !== 'active' && remote.state !== 'draft') {
      blocks = [{ code: 'not_active' }]
    }
  }
  const nothingToPush = input.choice === 'push_local' && blocks.some((b) => b.code === 'revision_already_published' || b.code === 'no_revision')
  const refusal: ResolveRefusal | null = nothingToPush ? 'nothing_to_push' : blocks.length > 0 ? 'command_refused' : null
  return { difference: d, listing, product, refusal, alreadyResolved: false, warnings, needsAcknowledgement, blocks }
}

export type PreviewResult =
  | { readonly found: false }
  | {
      readonly found: true
      readonly differenceId: string
      readonly version: number
      readonly kind: DifferenceKind
      readonly status: string
      readonly choice: ResolutionChoice
      readonly allowed: boolean
      /** Why the resolution would be refused right now (fixed code); null when it would go ahead. */
      readonly refusal: ResolveRefusal | null
      readonly effect: ResolutionEffect | null
      readonly remoteWrite: boolean
      readonly touchesStock: false
      readonly risk: ResolutionRisk
      readonly needsProduct: boolean
      readonly needsAcknowledgement: boolean
      readonly warnings: readonly ResolutionWarning[]
      /** The command machinery's own block codes for a queued write (push_local, withdraw). */
      readonly blocks: readonly CommandBlock[]
      /** What the local listing becomes when the remote values are adopted. */
      readonly after: { readonly state: RemoteSnapshot['state']; readonly quantity: number | null; readonly priceMinor: string | null; readonly currency: string | null; readonly title: string | null } | null
    }

/** PREVIEW (read only): the exact effect and risk of one choice on one difference, and every reason it would be refused. Writes nothing. */
export async function previewResolution(db: DbOrTx, input: { workspaceId: string; differenceId: string; choice: ResolutionChoice; productId?: string; ignoreReason?: IgnoreReason }): Promise<PreviewResult> {
  const ev = await evaluate(db, input, false)
  const d = ev.difference
  if (!d) return { found: false }
  const kind = d.kind as DifferenceKind
  const description = describeResolution(kind, input.choice)
  const remote = readRemote(d.remote)
  // The preview of an ignore without a reason is not a refusal: the screen asks for the reason next.
  const refusal = ev.refusal === 'ignore_reason_required' ? null : ev.refusal
  return {
    found: true, differenceId: d.id, version: d.version, kind, status: d.status, choice: input.choice, allowed: description.allowed && refusal === null, refusal,
    effect: description.effect, remoteWrite: description.remoteWrite, touchesStock: false, risk: description.risk, needsProduct: description.needsProduct, needsAcknowledgement: ev.needsAcknowledgement,
    warnings: ev.warnings, blocks: ev.blocks,
    after: input.choice === 'adopt' && (kind === 'external_edit' || kind === 'state_mismatch' || kind === 'orphan_remote') ? { state: remote.state, quantity: remote.quantity, priceMinor: remote.priceMinor, currency: remote.currency, title: remote.title } : null,
  }
}

export type ResolveResult = {
  readonly differenceId: string
  readonly outcome: 'resolved' | 'already_resolved' | 'refused'
  readonly code: ResolveRefusal | null
  /** Block codes of the listing command machinery when it refused a queued write. */
  readonly blocks: readonly CommandBlock[]
  readonly listingId: string | null
  /** The operation intent of a queued write (push_local, withdraw). */
  readonly intentId: string | null
  readonly warnings: readonly ResolutionWarning[]
}

class Refuse extends Error {
  readonly code: ResolveRefusal
  readonly blocks: CommandBlock[]
  constructor(code: ResolveRefusal, blocks: CommandBlock[] = []) {
    super(code)
    this.code = code
    this.blocks = blocks
  }
}

/** The listing takes over what the marketplace showed: the observation (state, quantity, offer id, revision token), nothing of the product. */
async function alignObservation(tx: Tx, listing: typeof listings.$inferSelect, remote: RemoteSnapshot, adopt: boolean): Promise<void> {
  const set: Partial<typeof listings.$inferInsert> = {
    remoteRevision: remote.revision, observedState: remote.state, observedQuantity: remote.quantity, drift: false, lastError: null, lastObservedAt: sql`now()` as never, version: sql`${listings.version} + 1` as never,
  }
  if (remote.offerId && !listing.externalOfferId) set.externalOfferId = remote.offerId
  if (adopt) {
    set.desiredState = remote.state === 'active' ? 'active' : 'inactive'
    if (remote.priceMinor !== null && remote.currency !== null) {
      set.priceMinor = BigInt(remote.priceMinor)
      set.currency = remote.currency
    }
    set.reconciledBaseline = { revision: remote.revision, title: remote.title, priceMinor: remote.priceMinor, currency: remote.currency }
  }
  await tx.update(listings).set(set).where(eq(listings.id, listing.id))
}

/** The product follows confirmed remote state like after a command: first live listing -> LISTED; none left live -> UNLISTED. An illegal transition writes nothing. */
async function followProduct(tx: Tx, workspaceId: string, product: typeof products.$inferSelect, listingId: string, live: boolean): Promise<void> {
  if (live) {
    await transitionProductStatus(tx, { workspaceId, productId: product.id, event: { type: 'listing_confirmed_active' } })
    return
  }
  const [other] = await tx.select({ n: sql<number>`count(*)::int` }).from(listings)
    .where(and(eq(listings.workspaceId, workspaceId), eq(listings.productId, product.id), ne(listings.id, listingId), sql`${listings.observedState} in ('active', 'unknown', 'draft')`))
  if ((other?.n ?? 0) > 0) return
  const [stock] = await tx.select({ onHand: products.onHand, reserved: products.reserved }).from(products).where(eq(products.id, product.id))
  await transitionProductStatus(tx, { workspaceId, productId: product.id, event: { type: 'all_listings_confirmed_inactive', stockAvailable: (stock?.onHand ?? 0) - (stock?.reserved ?? 0) > 0 } })
}

async function createListingFromRemote(tx: Tx, workspaceId: string, d: DifferenceRow, product: typeof products.$inferSelect, remote: RemoteSnapshot): Promise<typeof listings.$inferSelect> {
  const [created] = await tx.insert(listings).values({
    workspaceId, productId: product.id, accountId: d.accountId, externalListingId: d.externalListingId, externalOfferId: remote.offerId, remoteRevision: remote.revision,
    desiredState: remote.state === 'active' ? 'active' : 'inactive', observedState: remote.state, operationState: 'idle', observedQuantity: remote.quantity,
    ...(remote.priceMinor !== null && remote.currency !== null ? { priceMinor: BigInt(remote.priceMinor), currency: remote.currency } : {}),
    lastObservedAt: new Date(), drift: false, reconciledBaseline: { revision: remote.revision, title: remote.title, priceMinor: remote.priceMinor, currency: remote.currency },
  }).returning()
  for (const [refType, reference] of [['listing_id', d.externalListingId], ['offer_id', remote.offerId]] as const) {
    if (reference) await tx.insert(listingExternalRefs).values({ workspaceId, listingId: created!.id, accountId: d.accountId, refType, reference }).onConflictDoNothing()
  }
  return created!
}

const closeDifference = (tx: Tx, d: DifferenceRow, set: Partial<typeof reconciliationDifferences.$inferInsert>) =>
  tx.update(reconciliationDifferences).set({ ...set, resolvedAt: sql`now()` as never, version: sql`${reconciliationDifferences.version} + 1` as never }).where(eq(reconciliationDifferences.id, d.id))

async function resolveInTransaction(tx: Tx, input: ResolveInput): Promise<ResolveResult> {
  const ev = await evaluate(tx, input, true)
  const base = { differenceId: input.differenceId, blocks: [] as CommandBlock[], listingId: null, intentId: null, warnings: ev.warnings }
  if (ev.alreadyResolved) return { ...base, outcome: 'already_resolved', code: null, listingId: ev.difference?.listingId ?? null }
  if (ev.refusal || !ev.difference) return { ...base, outcome: 'refused', code: ev.refusal ?? 'not_found', blocks: ev.blocks }
  if (ev.needsAcknowledgement && input.acknowledgeDuplicateExposure !== true) return { ...base, outcome: 'refused', code: 'duplicate_exposure_unacknowledged' }
  const d = ev.difference
  const remote = readRemote(d.remote)
  const workspaceId = input.workspaceId
  const audit = (action: string, targetId: string, change: Record<string, unknown>) =>
    recordAudit(tx, { workspaceId, actor: input.actor, source: input.actor.type === 'user' ? 'ui' : 'worker', action, targetType: 'listing', targetId, change: { differenceId: d.id, kind: d.kind, version: d.version, ...change } })
  let listingId = ev.listing?.id ?? null
  let intentId: string | null = null

  switch (input.choice) {
    case 'ignore': {
      await closeDifference(tx, d, { status: 'ignored', resolution: 'ignore', ignoreReason: input.ignoreReason ?? 'other', ignoredRevision: d.remoteRevision })
      // The owner accepts the difference as it is: the drift flag no longer blocks the listing's commands (a later write still carries the expected remote revision, so a stale one is refused by the provider, never overwritten).
      if (ev.listing?.drift && d.kind !== 'unknown') await tx.update(listings).set({ drift: false, version: sql`${listings.version} + 1` }).where(eq(listings.id, ev.listing.id))
      await audit('reconciliation.ignore', listingId ?? d.accountId, { reason: input.ignoreReason ?? 'other' })
      break
    }
    case 'mark_missing': {
      const listing = ev.listing!
      await tx.update(listings).set({ observedState: 'inactive', desiredState: 'inactive', observedQuantity: null, drift: false, lastObservedAt: sql`now()`, version: sql`${listings.version} + 1` }).where(eq(listings.id, listing.id))
      if (ev.product) await followProduct(tx, workspaceId, ev.product, listing.id, false)
      await closeDifference(tx, d, { status: 'resolved', resolution: 'mark_missing' })
      await audit('reconciliation.mark_missing', listing.id, {})
      break
    }
    case 'adopt': {
      let listing = ev.listing
      if (d.kind === 'orphan_remote') {
        listing = await createListingFromRemote(tx, workspaceId, d, ev.product!, remote)
        listingId = listing.id
        await tx.update(reconciliationDifferences).set({ listingId }).where(eq(reconciliationDifferences.id, d.id))
      } else {
        await alignObservation(tx, listing!, remote, true)
      }
      if (ev.product) await followProduct(tx, workspaceId, ev.product, listing!.id, remote.state === 'active')
      await closeDifference(tx, d, { status: 'resolved', resolution: 'adopt', listingId })
      await audit('reconciliation.adopt', listing!.id, { fields: d.fields, state: remote.state, acknowledgedDuplicateExposure: ev.warnings.includes('duplicate_exposure') })
      break
    }
    case 'push_local':
    case 'withdraw': {
      let listing = ev.listing
      if (d.kind === 'orphan_remote') {
        listing = await createListingFromRemote(tx, workspaceId, d, ev.product!, remote)
        listingId = listing.id
        await tx.update(reconciliationDifferences).set({ listingId }).where(eq(reconciliationDifferences.id, d.id))
      } else {
        // Align the expectation with what was PREVIEWED (the remote revision), so the command's `expectedRemoteRevision` is that one: if the remote moved again the provider refuses it (`stale_revision`).
        await alignObservation(tx, listing!, remote, false)
      }
      const command: ListingCommand = input.choice === 'withdraw' ? 'delist' : remote.state === 'inactive' ? 'publish' : 'update'
      const queued = await queueOne(tx, { workspaceId, command, targets: [], actor: input.actor, reason: 'owner_request', target: { listingId: listing!.id }, batchId: randomUUID() })
      if (queued.decision !== 'queued' && queued.decision !== 'already_requested') {
        const nothing = queued.blocks.some((b) => b.code === 'revision_already_published' || b.code === 'no_revision')
        throw new Refuse(input.choice === 'push_local' && nothing ? 'nothing_to_push' : 'command_refused', [...queued.blocks])
      }
      intentId = queued.intentId
      await closeDifference(tx, d, { status: 'resolved', resolution: input.choice, listingId })
      await audit(`reconciliation.${input.choice}`, listing!.id, { command, intentId })
      break
    }
  }
  return { ...base, outcome: 'resolved', code: null, listingId, intentId }
}

/**
 * EXECUTE one choice on one difference in one transaction. Refusals are returned as codes (never thrown): not found, not open, stale
 * (the difference moved since the preview), choice not allowed, product missing or already linked, a duplicate exposure that was not
 * acknowledged, the listing busy with a command, or the command machinery's own refusal (with its block codes). A repeat of a finished
 * resolution is `already_resolved` (idempotent), never a second effect.
 */
export async function resolveDifference(db: Db, input: ResolveInput): Promise<ResolveResult> {
  try {
    return await db.transaction((tx) => resolveInTransaction(tx, input))
  } catch (error) {
    if (error instanceof Refuse) return { differenceId: input.differenceId, outcome: 'refused', code: error.code, blocks: error.blocks, listingId: null, intentId: null, warnings: [] }
    return { differenceId: input.differenceId, outcome: 'refused', code: 'failed', blocks: [], listingId: null, intentId: null, warnings: [] }
  }
}

