// Reconciliation (task S04): the database side of comparing a marketplace account's remote listings with the local ones. The worker reads the
// provider (`apps/worker/src/reconcile/`) and hands the FINDINGS here; this file records them as difference records (`reconciliation_differences`),
// keeps the per-account run lease and status (`reconciliation_runs`), and reads both for the server functions. It calls no adapter and no network.
// Resolutions (explicit, preview first) are in `reconciliation-resolve.ts`.
//
// What a run may write: difference records, the run row, the listing's `drift` flag (set while a difference is open, cleared when it
// disappears or is resolved) and `last_observed_at`. It NEVER changes a listing's content, observed state, remote revision, desired state,
// the product's stock or status, and it never enqueues a provider write. The comparison baseline (observed state, quantity, remote revision,
// published title and price) therefore stays as it was until the owner decides, which is what keeps a difference visible from run to run.
// Every listing is applied in its OWN transaction under the listing row lock, after a re-check that nothing moved since the worker read it
// (version, no operation in flight); a listing that moved is skipped (counted `raced`) and looked at again next run.
import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { MANUAL_PROVIDER_KEY, effectiveChannelContent, ignoreExpired, moneyToJSON, type DifferenceField, type DifferenceKind, type DifferenceStatus, type ReconcileRunCode } from '@marketplace/domain'
import type { Db, DbOrTx, Tx } from './client.ts'
import { recordAudit, type AuditActor } from './audit.ts'
import { enqueueJob } from './jobs/enqueue.ts'
import { payloadOfRevision } from './listing-commands.ts'
import { listingExternalRefs, listingRevisions, listings, marketplaceAccounts, products, reconciliationDifferences, reconciliationRuns } from './schema/index.ts'

export const RECONCILE_LEASE_MS = 15 * 60_000
export const RECONCILE_MAX_PAGE_SIZE = 100
export const reconcileQueueName = (accountId: string): string => `recon:${accountId}`
export const reconcileJobKey = (accountId: string): string => `reconcile:${accountId}`
export const RECONCILE_SCHEDULE_JOB_KEY = 'reconcile-schedule'

export type DifferenceRow = typeof reconciliationDifferences.$inferSelect
export type RunRow = typeof reconciliationRuns.$inferSelect

/** What the marketplace shows of one listing, as stored in a difference record. Minimal on purpose: no description, no URL, no buyer data. */
export type RemoteSnapshot = {
  readonly state: 'unknown' | 'draft' | 'active' | 'inactive' | 'sold'
  readonly revision: string
  readonly quantity: number | null
  readonly title: string | null
  readonly priceMinor: string | null
  readonly currency: string | null
  readonly offerId: string | null
}
/** What we last observed or published of the local listing when the difference was found. */
export type BaselineSnapshot = {
  readonly state: 'unknown' | 'draft' | 'active' | 'inactive' | 'sold'
  readonly desiredState: 'active' | 'inactive'
  readonly revision: string | null
  readonly quantity: number | null
  readonly title: string | null
  readonly priceMinor: string | null
  readonly currency: string | null
}

const TITLE_MAX = 200
export const clipTitle = (t: string | null): string | null => (t === null ? null : [...t].slice(0, TITLE_MAX).join(''))

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const STATES = ['unknown', 'draft', 'active', 'inactive', 'sold'] as const
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null)
export function readRemote(json: unknown): RemoteSnapshot {
  const o = isRecord(json) ? json : {}
  const state = (STATES as readonly unknown[]).includes(o.state) ? (o.state as RemoteSnapshot['state']) : 'unknown'
  return { state, revision: str(o.revision) ?? '', quantity: num(o.quantity), title: str(o.title), priceMinor: str(o.priceMinor), currency: str(o.currency), offerId: str(o.offerId) }
}
export function readBaseline(json: unknown): BaselineSnapshot {
  const o = isRecord(json) ? json : {}
  const state = (STATES as readonly unknown[]).includes(o.state) ? (o.state as BaselineSnapshot['state']) : 'unknown'
  return { state, desiredState: o.desiredState === 'active' ? 'active' : 'inactive', revision: str(o.revision), quantity: num(o.quantity), title: str(o.title), priceMinor: str(o.priceMinor), currency: str(o.currency) }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The run lease and status

export type ClaimRun = { readonly kind: 'claimed'; readonly claim: string; readonly requested: boolean } | { readonly kind: 'busy' } | { readonly kind: 'not_found' }

/**
 * Takes the account's reconciliation lease: ONE run per account at a time, across processes. A lease older than `leaseMs` (a crashed run) is
 * taken over. The row is created on first use. `requested` says an on-demand request was waiting (it is consumed here).
 */
export async function claimReconcileRun(db: Db, input: { workspaceId: string; accountId: string; leaseMs?: number }): Promise<ClaimRun> {
  const leaseMs = input.leaseMs ?? RECONCILE_LEASE_MS
  return db.transaction(async (tx) => {
    const [account] = await tx.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId)))
    if (!account) return { kind: 'not_found' }
    await tx.insert(reconciliationRuns).values({ workspaceId: input.workspaceId, accountId: input.accountId }).onConflictDoNothing()
    const claim = randomUUID()
    const [row] = await tx.update(reconciliationRuns)
      .set({ claim, claimedAt: sql`clock_timestamp()`, status: 'running', lastStartedAt: sql`clock_timestamp()`, version: sql`${reconciliationRuns.version} + 1` })
      .where(and(
        eq(reconciliationRuns.accountId, input.accountId), eq(reconciliationRuns.workspaceId, input.workspaceId),
        sql`(${reconciliationRuns.claim} is null or ${reconciliationRuns.claimedAt} < clock_timestamp() - (${leaseMs} * interval '1 millisecond'))`,
      )).returning({ requestedAt: reconciliationRuns.requestedAt })
    if (!row) return { kind: 'busy' }
    return { kind: 'claimed', claim, requested: row.requestedAt !== null }
  })
}

export type FinishRun = {
  readonly workspaceId: string
  readonly accountId: string
  readonly claim: string
  readonly status: 'succeeded' | 'partial' | 'failed' | 'skipped'
  readonly code: ReconcileRunCode
  readonly counts: Record<string, number>
}

/** Ends the run, conditional on the claim (a run whose lease was taken over writes nothing). Clears the on-demand request that was consumed. */
export async function finishReconcileRun(db: Db, input: FinishRun): Promise<boolean> {
  const [row] = await db.update(reconciliationRuns)
    .set({
      claim: null, claimedAt: null, status: input.status, lastCode: input.code, counts: input.counts, lastFinishedAt: sql`now()`, requestedAt: null,
      ...(input.status === 'succeeded' ? { lastSuccessAt: sql`now()` } : {}), runCount: sql`${reconciliationRuns.runCount} + 1`, version: sql`${reconciliationRuns.version} + 1`,
    })
    .where(and(eq(reconciliationRuns.accountId, input.accountId), eq(reconciliationRuns.workspaceId, input.workspaceId), eq(reconciliationRuns.claim, input.claim)))
    .returning({ id: reconciliationRuns.id })
  return row !== undefined
}

export type RequestReconcileResult = { readonly outcome: 'queued'; readonly alreadyRunning: boolean } | { readonly outcome: 'account_not_found' }

/**
 * On-demand run: stamps the request and queues ONE job for the account (job key per account, so a repeat before it runs updates the same job;
 * a run in progress is not doubled: the lease makes a second job exit as `busy`). One audit event.
 */
export async function requestReconcileRun(db: Db, input: { workspaceId: string; accountId: string; actor: AuditActor }): Promise<RequestReconcileResult> {
  return db.transaction(async (tx) => {
    const [account] = await tx.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, input.accountId), eq(marketplaceAccounts.workspaceId, input.workspaceId))).for('update')
    if (!account) return { outcome: 'account_not_found' }
    await tx.insert(reconciliationRuns).values({ workspaceId: input.workspaceId, accountId: input.accountId }).onConflictDoNothing()
    const [run] = await tx.update(reconciliationRuns).set({ requestedAt: sql`now()` }).where(and(eq(reconciliationRuns.accountId, input.accountId), eq(reconciliationRuns.workspaceId, input.workspaceId)))
      .returning({ running: sql<boolean>`${reconciliationRuns.claim} is not null and ${reconciliationRuns.claimedAt} > clock_timestamp() - (${RECONCILE_LEASE_MS} * interval '1 millisecond')` })
    await enqueueJob(tx, {
      workspaceId: input.workspaceId, task: 'listing.reconcile_account', payload: { workspaceId: input.workspaceId, accountId: input.accountId }, jobKey: reconcileJobKey(input.accountId),
      queueName: reconcileQueueName(input.accountId), entity: { type: 'marketplace_account', id: input.accountId },
    })
    await recordAudit(tx, { workspaceId: input.workspaceId, actor: input.actor, source: input.actor.type === 'user' ? 'ui' : 'worker', action: 'reconciliation.requested', targetType: 'marketplace_account', targetId: input.accountId, change: { alreadyRunning: run?.running === true } })
    return { outcome: 'queued', alreadyRunning: run?.running === true }
  })
}

/** Accounts a scheduled run covers: enabled and connected. */
export async function listReconcilableAccounts(db: DbOrTx, workspaceId: string): Promise<{ id: string }[]> {
  return db.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.workspaceId, workspaceId), eq(marketplaceAccounts.enabled, true), sql`${marketplaceAccounts.credentialRef} is not null`, sql`${marketplaceAccounts.disconnectedAt} is null`))
    .orderBy(asc(marketplaceAccounts.createdAt), asc(marketplaceAccounts.id))
}

// ---------------------------------------------------------------------------------------------------------------------------------
// What the worker needs to compare

export type LocalListingFacts = {
  readonly id: string
  readonly productId: string
  readonly externalListingId: string
  readonly externalOfferId: string | null
  readonly desiredState: 'active' | 'inactive'
  readonly observedState: 'unknown' | 'draft' | 'active' | 'inactive' | 'sold'
  readonly operationState: string
  readonly remoteRevision: string | null
  readonly observedQuantity: number | null
  readonly drift: boolean
  readonly version: number
  /** Title and price we expect at the marketplace: the adopted baseline while it belongs to the current revision token, else the published revision's (with channel overrides). Null: unknown. */
  readonly expectedTitle: string | null
  readonly expectedPrice: { readonly minor: string; readonly currency: string } | null
  /** The difference record of this listing that is not resolved (open or ignored), if any. */
  readonly existing: { readonly kind: DifferenceKind; readonly status: DifferenceStatus; readonly fields: readonly DifferenceField[] } | null
}

export type ReconcileSubject = {
  readonly account: typeof marketplaceAccounts.$inferSelect
  readonly listings: readonly LocalListingFacts[]
  /** Every external id (listing or offer id, current or retired) the account's local listings answer to: a remote listing under one of them is not an orphan. */
  readonly knownExternalIds: ReadonlySet<string>
}

/** Loads the account and every local listing that has a remote id, with the baseline to compare against. Read only. Null: no such account in the workspace. */
export async function loadReconcileSubject(db: DbOrTx, workspaceId: string, accountId: string): Promise<ReconcileSubject | null> {
  const [account] = await db.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, accountId), eq(marketplaceAccounts.workspaceId, workspaceId)))
  if (!account) return null
  const rows = await db.select().from(listings).where(and(eq(listings.workspaceId, workspaceId), eq(listings.accountId, accountId), sql`${listings.externalListingId} is not null`)).orderBy(asc(listings.id))
  const revisionIds = [...new Set(rows.flatMap((r) => (r.publishedRevisionId ? [r.publishedRevisionId] : [])))]
  const revisions = revisionIds.length === 0 ? [] : await db.select({ id: listingRevisions.id, payload: listingRevisions.payload }).from(listingRevisions).where(and(eq(listingRevisions.workspaceId, workspaceId), inArray(listingRevisions.id, revisionIds)))
  const payloads = new Map(revisions.map((r) => [r.id, payloadOfRevision(r.payload)]))
  const open = await db.select().from(reconciliationDifferences).where(and(eq(reconciliationDifferences.workspaceId, workspaceId), eq(reconciliationDifferences.accountId, accountId), ne(reconciliationDifferences.status, 'resolved')))
  const byListing = new Map(open.flatMap((d) => (d.listingId ? [[d.listingId, d] as const] : [])))
  const refs = await db.select({ reference: listingExternalRefs.reference }).from(listingExternalRefs).where(and(eq(listingExternalRefs.workspaceId, workspaceId), eq(listingExternalRefs.accountId, accountId)))
  const known = new Set<string>(refs.map((r) => r.reference))
  const facts = rows.map((r): LocalListingFacts => {
    let expectedTitle: string | null = null
    let expectedPrice: LocalListingFacts['expectedPrice'] = null
    const base = isRecord(r.reconciledBaseline) ? r.reconciledBaseline : null
    if (base && r.remoteRevision !== null && base.revision === r.remoteRevision) {
      expectedTitle = str(base.title)
      const minor = str(base.priceMinor)
      const currency = str(base.currency)
      expectedPrice = minor !== null && currency !== null ? { minor, currency } : null
    } else {
      const payload = r.publishedRevisionId ? payloads.get(r.publishedRevisionId) : undefined
      if (payload) {
        const effective = effectiveChannelContent(payload, payload.overrides)
        expectedTitle = effective.title
        expectedPrice = effective.price ? moneyToJSON(effective.price) : null
      }
    }
    const existing = byListing.get(r.id)
    known.add(r.externalListingId as string)
    if (r.externalOfferId) known.add(r.externalOfferId)
    return {
      id: r.id, productId: r.productId, externalListingId: r.externalListingId as string, externalOfferId: r.externalOfferId, desiredState: r.desiredState, observedState: r.observedState,
      operationState: r.operationState, remoteRevision: r.remoteRevision, observedQuantity: r.observedQuantity, drift: r.drift, version: r.version, expectedTitle, expectedPrice,
      existing: existing ? { kind: existing.kind as DifferenceKind, status: existing.status as DifferenceStatus, fields: (Array.isArray(existing.fields) ? existing.fields : []) as DifferenceField[] } : null,
    }
  })
  return { account, listings: facts, knownExternalIds: known }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Recording findings

export type Finding =
  | { readonly type: 'difference'; readonly kind: 'external_edit' | 'state_mismatch'; readonly listingId: string; readonly listingVersion: number; readonly externalListingId: string; readonly fields: readonly DifferenceField[]; readonly remote: RemoteSnapshot; readonly baseline: BaselineSnapshot }
  | { readonly type: 'missing'; readonly listingId: string; readonly listingVersion: number; readonly externalListingId: string; readonly baseline: BaselineSnapshot }
  | { readonly type: 'unknown'; readonly listingId: string; readonly listingVersion: number; readonly externalListingId: string; readonly detailCode: string }
  | { readonly type: 'orphan'; readonly externalListingId: string; readonly remote: RemoteSnapshot }
  /** Compared and equal. `found`: the remote listing was read (the observed time is refreshed). */
  | { readonly type: 'consistent'; readonly listingId: string; readonly listingVersion: number; readonly externalListingId: string; readonly found: boolean }

export type ApplyCounts = { created: number; updated: number; reopened: number; resolved: number; kept: number; raced: number; failed: number }
export const emptyCounts = (): ApplyCounts => ({ created: 0, updated: 0, reopened: 0, resolved: 0, kept: 0, raced: 0, failed: 0 })

/** jsonb does not keep key order: compare with sorted keys. */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (isRecord(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x))
const same = (a: unknown, b: unknown): boolean => canon(a) === canon(b)

type Candidate = { kind: DifferenceKind; fields: readonly DifferenceField[]; remote: object; baseline: object; remoteRevision: string | null; detailCode: string | null; listingId: string | null; externalListingId: string }

function candidateOf(f: Exclude<Finding, { type: 'consistent' }>): Candidate {
  switch (f.type) {
    case 'difference': return { kind: f.kind, fields: f.fields, remote: f.remote, baseline: f.baseline, remoteRevision: f.remote.revision, detailCode: null, listingId: f.listingId, externalListingId: f.externalListingId }
    case 'missing': return { kind: 'remote_missing', fields: [], remote: {}, baseline: f.baseline, remoteRevision: null, detailCode: null, listingId: f.listingId, externalListingId: f.externalListingId }
    case 'unknown': return { kind: 'unknown', fields: [], remote: {}, baseline: {}, remoteRevision: null, detailCode: f.detailCode, listingId: f.listingId, externalListingId: f.externalListingId }
    case 'orphan': return { kind: 'orphan_remote', fields: [], remote: f.remote, baseline: {}, remoteRevision: f.remote.revision, detailCode: null, listingId: null, externalListingId: f.externalListingId }
  }
}

const setsDrift = (c: Candidate): boolean => c.kind === 'external_edit' || c.kind === 'state_mismatch' || c.kind === 'remote_missing'

async function applyOne(tx: Tx, workspaceId: string, accountId: string, f: Finding): Promise<keyof ApplyCounts> {
  let listing: typeof listings.$inferSelect | undefined
  if ('listingId' in f) {
    ;[listing] = await tx.select().from(listings).where(and(eq(listings.id, f.listingId), eq(listings.workspaceId, workspaceId), eq(listings.accountId, accountId))).for('update')
    if (!listing || listing.version !== f.listingVersion || listing.operationState !== 'idle' || listing.externalListingId !== f.externalListingId) return 'raced'
  } else {
    const [local] = await tx.select({ id: listings.id }).from(listings).where(and(eq(listings.accountId, accountId), eq(listings.externalListingId, f.externalListingId)))
    if (local) return 'raced'
  }
  const [existing] = await tx.select().from(reconciliationDifferences).where(and(eq(reconciliationDifferences.accountId, accountId), eq(reconciliationDifferences.externalListingId, f.externalListingId), eq(reconciliationDifferences.workspaceId, workspaceId))).for('update')

  if (f.type === 'consistent') {
    if (f.found) await tx.update(listings).set({ lastObservedAt: sql`now()` }).where(eq(listings.id, f.listingId))
    if (!existing || existing.status === 'resolved') return 'kept'
    await tx.update(reconciliationDifferences).set({ status: 'resolved', resolution: 'no_longer_differs', resolvedAt: sql`now()`, lastSeenAt: sql`now()`, version: sql`${reconciliationDifferences.version} + 1` }).where(eq(reconciliationDifferences.id, existing.id))
    if (listing?.drift && existing.kind !== 'unknown') await tx.update(listings).set({ drift: false, version: sql`${listings.version} + 1` }).where(eq(listings.id, listing.id))
    await recordAudit(tx, { workspaceId, actor: { type: 'worker' }, source: 'worker', action: 'reconciliation.resolved', targetType: 'listing', targetId: listing?.id ?? existing.id, change: { differenceId: existing.id, kind: existing.kind, resolution: 'no_longer_differs' } })
    return 'resolved'
  }

  const c = candidateOf(f)
  const content = { kind: c.kind, fields: c.fields, remote: c.remote, baseline: c.baseline, remoteRevision: c.remoteRevision, detailCode: c.detailCode, listingId: c.listingId }
  let outcome: keyof ApplyCounts
  let differenceId: string
  if (!existing) {
    const [created] = await tx.insert(reconciliationDifferences).values({ workspaceId, accountId, externalListingId: c.externalListingId, status: 'open', ...content, fields: [...c.fields] }).returning({ id: reconciliationDifferences.id })
    differenceId = created!.id
    outcome = 'created'
  } else if (existing.status === 'ignored' && !ignoreExpired(existing.ignoredRevision, c.remoteRevision)) {
    await tx.update(reconciliationDifferences).set({ lastSeenAt: sql`now()` }).where(eq(reconciliationDifferences.id, existing.id))
    return 'kept'
  } else if (existing.status === 'open') {
    differenceId = existing.id
    const unchanged = existing.kind === c.kind && same(existing.fields, c.fields) && same(existing.remote, c.remote) && same(existing.baseline, c.baseline) && existing.remoteRevision === c.remoteRevision && existing.detailCode === c.detailCode && existing.listingId === c.listingId
    if (unchanged) {
      await tx.update(reconciliationDifferences).set({ lastSeenAt: sql`now()` }).where(eq(reconciliationDifferences.id, existing.id))
      outcome = 'kept'
    } else {
      await tx.update(reconciliationDifferences).set({ ...content, fields: [...c.fields], lastSeenAt: sql`now()`, version: sql`${reconciliationDifferences.version} + 1` }).where(eq(reconciliationDifferences.id, existing.id))
      outcome = 'updated'
    }
  } else {
    // resolved, or ignored for an older remote revision: it came back
    differenceId = existing.id
    await tx.update(reconciliationDifferences).set({
      ...content, fields: [...c.fields], status: 'open', resolvedAt: null, resolution: null, ignoreReason: null, ignoredRevision: null, lastSeenAt: sql`now()`,
      reopenCount: sql`${reconciliationDifferences.reopenCount} + 1`, version: sql`${reconciliationDifferences.version} + 1`,
    }).where(eq(reconciliationDifferences.id, existing.id))
    outcome = 'reopened'
  }
  if (listing) {
    const drift = setsDrift(c) ? true : listing.drift
    await tx.update(listings).set({ lastObservedAt: c.kind === 'external_edit' || c.kind === 'state_mismatch' ? sql`now()` : listing.lastObservedAt, ...(drift !== listing.drift ? { drift, version: sql`${listings.version} + 1` } : {}) }).where(eq(listings.id, listing.id))
  }
  if (outcome !== 'kept') {
    await recordAudit(tx, { workspaceId, actor: { type: 'worker' }, source: 'worker', action: `reconciliation.${outcome === 'created' ? 'detected' : outcome === 'reopened' ? 'reopened' : 'changed'}`, targetType: listing ? 'listing' : 'marketplace_account', targetId: listing?.id ?? accountId, change: { differenceId, kind: c.kind, fields: [...c.fields] } })
  }
  return outcome
}

/**
 * Records one run's findings, each listing in its own transaction (a failure on one is counted and does not touch another). Afterwards, local
 * housekeeping: an unresolved record whose listing no longer has that remote id is closed, and, when `remoteIds` is given (the enumeration
 * was COMPLETE) an unresolved orphan record whose remote listing is no longer there is closed as `no_longer_differs`. A run that did not
 * finish passes `remoteIds: null` and never closes or creates a "not there" conclusion.
 */
export async function applyReconcileFindings(db: Db, input: { workspaceId: string; accountId: string; findings: readonly Finding[]; remoteIds: ReadonlySet<string> | null }): Promise<ApplyCounts> {
  const counts = emptyCounts()
  for (const f of input.findings) {
    try {
      counts[await db.transaction((tx) => applyOne(tx, input.workspaceId, input.accountId, f))] += 1
    } catch {
      counts.failed += 1
    }
  }
  try {
    counts.resolved += await db.transaction(async (tx) => {
      const stale = await tx.select({ id: reconciliationDifferences.id, kind: reconciliationDifferences.kind, external: reconciliationDifferences.externalListingId, listingExternal: listings.externalListingId })
        .from(reconciliationDifferences).leftJoin(listings, eq(listings.id, reconciliationDifferences.listingId))
        .where(and(eq(reconciliationDifferences.workspaceId, input.workspaceId), eq(reconciliationDifferences.accountId, input.accountId), ne(reconciliationDifferences.status, 'resolved')))
      const close = stale.filter((d) => (d.kind === 'orphan_remote' ? input.remoteIds !== null && !input.remoteIds.has(d.external) : d.listingExternal !== d.external)).map((d) => d.id)
      if (close.length === 0) return 0
      await tx.update(reconciliationDifferences).set({ status: 'resolved', resolution: 'no_longer_differs', resolvedAt: sql`now()`, version: sql`${reconciliationDifferences.version} + 1` }).where(inArray(reconciliationDifferences.id, close))
      return close.length
    })
  } catch {
    counts.failed += 1
  }
  return counts
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Reads for the server functions

export type DifferenceQuery = { workspaceId: string; accountId?: string; kind?: DifferenceKind; status?: DifferenceStatus; listingId?: string; limit: number; offset: number }

export async function listDifferences(db: DbOrTx, q: DifferenceQuery): Promise<{ rows: (DifferenceRow & { productId: string | null; productSku: string | null; productTitle: string | null; accountName: string; providerKey: string })[]; total: number }> {
  const where = and(
    eq(reconciliationDifferences.workspaceId, q.workspaceId),
    q.accountId ? eq(reconciliationDifferences.accountId, q.accountId) : undefined,
    q.kind ? eq(reconciliationDifferences.kind, q.kind) : undefined,
    q.status ? eq(reconciliationDifferences.status, q.status) : undefined,
    q.listingId ? eq(reconciliationDifferences.listingId, q.listingId) : undefined,
  )
  const [total] = await db.select({ n: sql<number>`count(*)::int` }).from(reconciliationDifferences).where(where)
  const rows = await db
    .select({ d: reconciliationDifferences, productId: products.id, productSku: products.sku, productTitle: products.title, accountName: marketplaceAccounts.displayName, providerKey: marketplaceAccounts.providerKey })
    .from(reconciliationDifferences)
    .innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, reconciliationDifferences.accountId))
    .leftJoin(listings, eq(listings.id, reconciliationDifferences.listingId))
    .leftJoin(products, eq(products.id, listings.productId))
    .where(where)
    .orderBy(sql`case ${reconciliationDifferences.status} when 'open' then 0 when 'ignored' then 1 else 2 end`, desc(reconciliationDifferences.lastSeenAt), asc(reconciliationDifferences.id))
    .limit(q.limit).offset(q.offset)
  return { total: total?.n ?? 0, rows: rows.map((r) => ({ ...r.d, productId: r.productId, productSku: r.productSku, productTitle: r.productTitle, accountName: r.accountName, providerKey: r.providerKey })) }
}

export type RunStatusRow = {
  readonly accountId: string
  readonly accountName: string
  readonly providerKey: string
  readonly enabled: boolean
  readonly status: string
  readonly lastCode: string | null
  readonly lastStartedAt: Date | null
  readonly lastFinishedAt: Date | null
  readonly lastSuccessAt: Date | null
  readonly counts: Record<string, number>
  readonly running: boolean
  readonly requestedAt: Date | null
  readonly openDifferences: number
}

/** One row per account of the workspace (also one that never ran): the status of its last run and how many differences are open. */
export async function readRunStatuses(db: DbOrTx, workspaceId: string): Promise<RunStatusRow[]> {
  const accounts = await db.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.workspaceId, workspaceId), ne(marketplaceAccounts.providerKey, MANUAL_PROVIDER_KEY))).orderBy(asc(marketplaceAccounts.createdAt), asc(marketplaceAccounts.id))
  const runs = await db.select().from(reconciliationRuns).where(eq(reconciliationRuns.workspaceId, workspaceId))
  const open = await db.select({ accountId: reconciliationDifferences.accountId, n: sql<number>`count(*)::int` }).from(reconciliationDifferences).where(and(eq(reconciliationDifferences.workspaceId, workspaceId), eq(reconciliationDifferences.status, 'open'))).groupBy(reconciliationDifferences.accountId)
  const runBy = new Map(runs.map((r) => [r.accountId, r]))
  const openBy = new Map(open.map((o) => [o.accountId, o.n]))
  const now = Date.now()
  return accounts.map((a): RunStatusRow => {
    const r = runBy.get(a.id)
    const counts: Record<string, number> = {}
    if (r && isRecord(r.counts)) for (const [k, v] of Object.entries(r.counts)) if (typeof v === 'number') counts[k] = v
    return {
      accountId: a.id, accountName: a.displayName, providerKey: a.providerKey, enabled: a.enabled, status: r?.status ?? 'idle', lastCode: r?.lastCode ?? null, lastStartedAt: r?.lastStartedAt ?? null,
      lastFinishedAt: r?.lastFinishedAt ?? null, lastSuccessAt: r?.lastSuccessAt ?? null, counts, running: r?.claim != null && r.claimedAt != null && now - r.claimedAt.getTime() < RECONCILE_LEASE_MS,
      requestedAt: r?.requestedAt ?? null, openDifferences: openBy.get(a.id) ?? 0,
    }
  })
}

/** Open (unresolved and not ignored) difference per listing, for the matrix drift link. */
export async function openDifferenceIdsByListing(db: DbOrTx, workspaceId: string, listingIds: readonly string[]): Promise<Map<string, string>> {
  if (listingIds.length === 0) return new Map()
  const rows = await db.select({ id: reconciliationDifferences.id, listingId: reconciliationDifferences.listingId }).from(reconciliationDifferences)
    .where(and(eq(reconciliationDifferences.workspaceId, workspaceId), eq(reconciliationDifferences.status, 'open'), inArray(reconciliationDifferences.listingId, [...listingIds])))
  return new Map(rows.flatMap((r) => (r.listingId ? [[r.listingId, r.id] as const] : [])))
}
