// Reconciliation of one account (task S04): `listing.reconcile_account`. READ ONLY toward the provider (`listing.list`, `reconcile.listings`,
// `listing.get`, all through `callOperation`) and toward listing content: the result is DIFFERENCE RECORDS (`@marketplace/db` reconciliation.ts),
// never a write to the marketplace, never an import. Which side is right is the owner's explicit choice later (resolutions, preview first).
//
// A run, in order:
//  1. Take the account's lease (one run per account across processes; a second job exits `busy`). Skip, with a fixed code, an account that is not
//     enabled and connected, one with no adapter, and one whose manifest lacks `listing.list`.
//  2. ENUMERATE the remote listings page by page. A short page, an empty page with a cursor, a repeated item and an expired cursor (restart from the
//     start, at most twice) are handled; a repeated cursor, a rate limit, an auth or provider error, the page cap or the deadline END the run
//     as incomplete: an incomplete enumeration never concludes that anything is missing or orphaned.
//  3. Compare each local listing that has a remote id with what the provider showed (`compareListing`, pure). A listing with an operation in flight
//     is left alone. A listing absent from the enumeration is VERIFIED by `reconcile.listings` before it counts as missing; an item the provider could
//     not read becomes `unknown` (never "missing", never "inactive").
//  4. A remote listing no local listing, offer id or earlier reference answers to is an orphan (only live or draft ones: ended history is not listed).
//  5. Record the findings (one transaction per listing, re-checked under the lock), then the run's status and counts. A failed run keeps its fixed code.
// Logs carry counts and fixed codes only: never a title, a price, a remote id or a provider message.
import { NonRetryableError, applyReconcileFindings, claimReconcileRun, clipTitle, finishReconcileRun, loadReconcileSubject, readRateLimit, type ApplyCounts, type BaselineSnapshot, type Finding, type LocalListingFacts, type RemoteSnapshot } from '@marketplace/db'
import { compareListing, isRateLimited, missingMatters, rateLimitRemainingMs, type DifferenceField, type ReconcileRunCode } from '@marketplace/domain'
import { callOperation, supportsOperation, type AccountContext, type AdapterErrorCode, type MarketplaceAdapter, type RemoteListing } from '@marketplace/integrations'
import type { AccountInfo } from '../listings/resolver.ts'
import { noteProviderAnswered, rateLimitDelayMs } from '../reliability/rate-limit.ts'
import type { TaskContext } from '../tasks/types.ts'

export const RECONCILE_PAGE_SIZE = 100
export const RECONCILE_MAX_PAGES = 100
export const RECONCILE_MAX_CURSOR_RESTARTS = 2
export const RECONCILE_CALL_TIMEOUT_MS = 30_000
export const RECONCILE_DEADLINE_MS = 10 * 60_000
export const RECONCILE_VERIFY_BATCH = 100

type Job = { workspaceId: string; accountId: string }
export type RunOutcome = { readonly code: ReconcileRunCode | 'busy' | 'account_not_found'; readonly status: 'succeeded' | 'partial' | 'failed' | 'skipped' | 'busy' }

const snapshotOf = (l: RemoteListing): RemoteSnapshot => ({
  state: l.state, revision: l.remoteRevision, quantity: l.quantity, title: clipTitle(l.title), priceMinor: l.price?.minor ?? null, currency: l.price?.currency ?? null, offerId: l.ref.offerId,
})
const baselineOf = (l: LocalListingFacts): BaselineSnapshot => ({
  state: l.observedState, desiredState: l.desiredState, revision: l.remoteRevision, quantity: l.observedQuantity, title: clipTitle(l.expectedTitle), priceMinor: l.expectedPrice?.minor ?? null, currency: l.expectedPrice?.currency ?? null,
})

/** Maps an adapter error to the run's fixed code. */
function runCodeOf(code: AdapterErrorCode): ReconcileRunCode {
  if (code === 'rate_limited') return 'rate_limited'
  if (code === 'auth_expired') return 'auth_failed'
  if (code === 'unsupported_capability') return 'list_unsupported'
  return 'provider_error'
}

type Enumeration =
  | { readonly complete: true; readonly remote: Map<string, RemoteListing>; readonly pages: number }
  | { readonly complete: false; readonly code: ReconcileRunCode; readonly pages: number; /** Set when the provider asked us to wait (task S06): the shared rate-limit policy records it. */ readonly limit?: { readonly code: string; readonly hintSeconds: number | undefined } }

async function enumerate(adapter: MarketplaceAdapter, ctxFor: () => AccountContext, context: TaskContext, started: number): Promise<Enumeration> {
  let remote = new Map<string, RemoteListing>()
  let cursor: string | null = null
  let seenCursors = new Set<string>()
  let pages = 0
  let restarts = 0
  for (;;) {
    if (context.abortSignal.aborted) return { complete: false, code: 'aborted', pages }
    if (Date.now() - started > RECONCILE_DEADLINE_MS) return { complete: false, code: 'aborted', pages }
    const res: Awaited<ReturnType<typeof callOperation<'listing.list'>>> = await callOperation(adapter, 'listing.list', ctxFor(), { page: { cursor, limit: RECONCILE_PAGE_SIZE } })
    if (!res.ok) {
      if (res.error.code === 'conflict' && res.error.providerCode === 'cursor_expired') {
        if (restarts >= RECONCILE_MAX_CURSOR_RESTARTS) return { complete: false, code: 'cursor_expired', pages }
        restarts += 1
        remote = new Map()
        cursor = null
        seenCursors = new Set()
        pages = 0
        continue
      }
      const limit = res.error.code === 'rate_limited' || res.error.code === 'unavailable' ? { limit: { code: res.error.code, hintSeconds: res.error.retryAfterSeconds } } : {}
      return { complete: false, code: runCodeOf(res.error.code), pages, ...limit }
    }
    pages += 1
    for (const item of res.value.items) remote.set(item.ref.listingId, item)
    const next: string | null = res.value.nextCursor
    if (next === null) return { complete: true, remote, pages }
    // a cursor that does not move would loop for ever
    if (next === cursor || seenCursors.has(next)) return { complete: false, code: 'provider_error', pages }
    if (pages >= RECONCILE_MAX_PAGES) return { complete: false, code: 'too_many_listings', pages }
    seenCursors.add(next)
    cursor = next
  }
}

export async function reconcileAccount(job: Job, context: TaskContext): Promise<RunOutcome> {
  const { db, log } = context
  const claim = await claimReconcileRun(db, { workspaceId: job.workspaceId, accountId: job.accountId })
  if (claim.kind === 'not_found') throw new NonRetryableError('account not found')
  if (claim.kind === 'busy') {
    log('reconcile: another run holds the lease, nothing to do')
    return { code: 'busy', status: 'busy' }
  }
  const finish = async (status: 'succeeded' | 'partial' | 'failed' | 'skipped', code: ReconcileRunCode, counts: Record<string, number> = {}): Promise<RunOutcome> => {
    await finishReconcileRun(db, { workspaceId: job.workspaceId, accountId: job.accountId, claim: claim.claim, status, code, counts })
    log(`reconcile: ${status} (${code})`)
    return { code, status }
  }
  try {
    return await execute(job, context, finish)
  } catch (error) {
    // Free the lease with a fixed code, then let the job retry (the run is idempotent).
    await finish('failed', 'aborted').catch(() => undefined)
    throw error
  }
}

async function execute(job: Job, context: TaskContext, finish: (status: 'succeeded' | 'partial' | 'failed' | 'skipped', code: ReconcileRunCode, counts?: Record<string, number>) => Promise<RunOutcome>): Promise<RunOutcome> {
  const { db, services } = context
  const started = Date.now()
  const subject = await loadReconcileSubject(db, job.workspaceId, job.accountId)
  if (!subject) return finish('failed', 'account_not_found')
  const { account } = subject
  if (!account.enabled || account.credentialRef === null || account.disconnectedAt !== null || account.health === 'reauth_required') return finish('skipped', 'account_not_ready')
  const info: AccountInfo = {
    id: account.id, workspaceId: account.workspaceId, providerKey: account.providerKey, externalAccountId: account.externalAccountId, region: account.region,
    environment: account.environment as AccountInfo['environment'], credentialRef: account.credentialRef,
  }
  const resolved = (await services.marketplace?.resolve(info)) ?? null
  if (!resolved) return finish('skipped', 'adapter_unavailable')
  const { adapter } = resolved
  if (!supportsOperation(adapter.manifest, 'listing.list')) return finish('skipped', 'list_unsupported')
  const ctxFor = (): AccountContext => ({ ...resolved.ctx, ...(context.correlationId ? { requestId: context.correlationId } : {}), signal: AbortSignal.any([context.abortSignal, AbortSignal.timeout(RECONCILE_CALL_TIMEOUT_MS)]) })

  // An account still inside a rate-limit wait is not called again (task S06): the next hourly run (or the owner's request) tries when the wait is over.
  const limited = await readRateLimit(db, job.workspaceId, job.accountId)
  if (isRateLimited(limited, new Date())) return finish('failed', 'rate_limited', { waitSeconds: Math.ceil(rateLimitRemainingMs(limited, new Date()) / 1000) })

  const enumeration = await enumerate(adapter, ctxFor, context, started)
  if (!enumeration.complete) {
    if (enumeration.limit) await rateLimitDelayMs(db, { workspaceId: job.workspaceId, accountId: job.accountId, ...enumeration.limit, job: context })
    if (enumeration.code === 'aborted' && context.abortSignal.aborted) throw new Error('reconcile: aborted by shutdown')
    return finish('failed', enumeration.code, { pages: enumeration.pages, local: subject.listings.length })
  }
  await noteProviderAnswered(db, job.workspaceId, job.accountId)
  const remote = enumeration.remote
  const titleMax = adapter.manifest.limits.titleMaxLength
  const findings: Finding[] = []
  const tally = { remote: remote.size, local: subject.listings.length, pages: enumeration.pages, skippedBusy: 0, orphans: 0, orphansEnded: 0, missing: 0, unknown: 0, differences: 0, consistent: 0 }

  const compare = (l: LocalListingFacts, r: RemoteListing): Finding => {
    const view = { listingId: r.ref.listingId, offerId: r.ref.offerId, state: r.state, remoteRevision: r.remoteRevision, title: r.title, price: r.price, quantity: r.quantity }
    const result = compareListing(
      { desiredState: l.desiredState, observedState: l.observedState, remoteRevision: l.remoteRevision, quantity: l.observedQuantity, title: l.expectedTitle, price: l.expectedPrice, drift: l.drift },
      view, { titleMaxLength: titleMax },
    )
    const base = { listingId: l.id, listingVersion: l.version, externalListingId: l.externalListingId }
    if (result) {
      tally.differences += 1
      return { type: 'difference', kind: result.kind, fields: result.fields as DifferenceField[], remote: snapshotOf(r), baseline: baselineOf(l), ...base }
    }
    // Nothing differs. A drift flag that a difference record of ours explains goes away with it; one nobody explains (set by a stale-revision read) needs the owner.
    const ours = l.existing !== null && !(l.existing.fields.length === 1 && l.existing.fields[0] === 'drift_flag')
    if (l.drift && !ours) {
      tally.differences += 1
      return { type: 'difference', kind: 'external_edit', fields: ['drift_flag'], remote: snapshotOf(r), baseline: baselineOf(l), ...base }
    }
    tally.consistent += 1
    return { type: 'consistent', found: true, ...base }
  }

  const toVerify: LocalListingFacts[] = []
  for (const l of subject.listings) {
    if (l.operationState !== 'idle') {
      tally.skippedBusy += 1
      continue
    }
    const r = remote.get(l.externalListingId)
    if (r) findings.push(compare(l, r))
    else if (missingMatters(l)) toVerify.push(l)
    else findings.push({ type: 'consistent', found: false, listingId: l.id, listingVersion: l.version, externalListingId: l.externalListingId })
  }

  // Absent from the list: ask the provider about exactly these before calling any of them missing.
  let readFailed = false
  const canBatch = supportsOperation(adapter.manifest, 'reconcile.listings')
  const canGet = supportsOperation(adapter.manifest, 'listing.get')
  const unknown = (l: LocalListingFacts, detailCode: string): Finding => {
    tally.unknown += 1
    readFailed = true
    return { type: 'unknown', listingId: l.id, listingVersion: l.version, externalListingId: l.externalListingId, detailCode }
  }
  const missing = (l: LocalListingFacts): Finding => {
    tally.missing += 1
    return { type: 'missing', listingId: l.id, listingVersion: l.version, externalListingId: l.externalListingId, baseline: baselineOf(l) }
  }
  for (let i = 0; i < toVerify.length; i += RECONCILE_VERIFY_BATCH) {
    const batch = toVerify.slice(i, i + RECONCILE_VERIFY_BATCH)
    if (context.abortSignal.aborted) throw new Error('reconcile: aborted by shutdown')
    if (canBatch) {
      const res = await callOperation(adapter, 'reconcile.listings', ctxFor(), { refs: batch.map((l) => ({ listingId: l.externalListingId, offerId: l.externalOfferId })) })
      if (!res.ok) {
        for (const l of batch) findings.push(unknown(l, res.error.code))
        continue
      }
      const byId = new Map(res.value.items.map((item) => [item.ref.listingId, item]))
      for (const l of batch) {
        const item = byId.get(l.externalListingId)
        if (!item) findings.push(unknown(l, 'internal'))
        else if (item.outcome === 'found') findings.push(compare(l, item.listing))
        else if (item.outcome === 'missing') findings.push(missing(l))
        else findings.push(unknown(l, item.error.code))
      }
    } else {
      for (const l of batch) {
        if (!canGet) {
          findings.push(unknown(l, 'unsupported_capability'))
          continue
        }
        const res = await callOperation(adapter, 'listing.get', ctxFor(), { ref: { listingId: l.externalListingId, offerId: l.externalOfferId } })
        if (res.ok) findings.push(compare(l, res.value))
        else if (res.error.code === 'not_found') findings.push(missing(l))
        else findings.push(unknown(l, res.error.code))
      }
    }
  }

  for (const [id, r] of remote) {
    if (subject.knownExternalIds.has(id) || (r.ref.offerId !== null && subject.knownExternalIds.has(r.ref.offerId))) continue
    if (r.state === 'inactive' || r.state === 'sold') {
      tally.orphansEnded += 1
      continue
    }
    tally.orphans += 1
    findings.push({ type: 'orphan', externalListingId: id, remote: snapshotOf(r) })
  }

  const applied: ApplyCounts = await applyReconcileFindings(db, { workspaceId: job.workspaceId, accountId: job.accountId, findings, remoteIds: new Set(remote.keys()) })
  const counts = { ...tally, ...applied }
  return finish(readFailed || applied.failed > 0 ? 'partial' : 'succeeded', readFailed || applied.failed > 0 ? 'partial' : 'ok', counts)
}
