// Polling one account's orders (task S01, docs/worker.md *Order ingestion*). The adapter is reached ONLY through `callOperation` (`orders.list`), obtained
// from the M03 resolver (vault-backed, refresh-on-`auth_expired`, one repeat). Nothing here logs or stores provider text, a title or a buyer detail: fixed
// codes and counts only.
//
// The cursor (`sync_cursors`, `@marketplace/db` order-sync) moves ONLY after the page it describes was stored, one page at a time:
//   - a NEW scan starts `overlap_seconds` before the watermark (the newest provider modification instant of the last complete scan), so an order that
//     appears late is read again; before any scan it starts the overlap before the connection time (`scanStart`, pure);
//   - a scan that has more pages than this run may read (`maxPages`) keeps the provider's page cursor in the row and CONTINUES next run;
//   - an expired page cursor (`conflict` with a cursor sent) restarts the same scan from its `since`: a re-scan, never a skip;
//   - a rate limit or outage stops the run with the cursor where it was; the caller reschedules (`retry_later`) or retries with backoff.
// One poller per account: the claim lease in the cursor row (`claimOrdersPoll`); a second concurrent run is `busy` and does nothing.
import {
  claimOrdersPoll, clearRateLimit, ingestOrder, loadAccountForAdapter, readRateLimit, recordRateLimit, rematchUnmatchedLines, releaseOrdersPoll, saveOrdersScan, type Db, type PollClaim,
} from '@marketplace/db'
import { DEFAULT_PAGES_PER_RUN, isRateLimited, laterInstant, rateLimitRemainingMs, scanStart, type OrdersCursorState } from '@marketplace/domain'
import { actionForError, callOperation, type OperationInput } from '@marketplace/integrations'
import type { AccountInfo, ListingAdapterResolver } from '../listings/resolver.ts'

export type PollCounts = { pages: number; orders: number; ingested: number; duplicates: number; stale: number; quarantined: number; rematched: number }
export type PollOutcome =
  | { kind: 'skipped'; code: 'account_missing' | 'account_disabled' | 'account_disconnected' | 'orders_unsupported' | 'adapter_unavailable' }
  /** Another poller holds the account (or took it over mid-run): nothing was done. */
  | { kind: 'busy' }
  | ({ kind: 'completed' } & PollCounts)
  /** The page cap was reached with pages left: the caller queues another run at once. */
  | ({ kind: 'continues' } & PollCounts)
  /** The provider asked us to wait (`seconds` is the shared rate-limit policy's wait: hint, escalation, jitter, cap; `docs/worker.md` *Reliability*). `waiting` is true when the account was still inside an earlier wait and the provider was not called. */
  | ({ kind: 'retry_later'; seconds: number; code: string; waiting?: boolean } & PollCounts)
  /** The credential was refused even after the resolver's one refresh (M03 marks the account `reauth_required`); polling resumes after a reconnect. */
  | ({ kind: 'auth_expired' } & PollCounts)
  | ({ kind: 'failed'; code: string } & PollCounts)

export type PollDeps = { db: Db; resolver: ListingAdapterResolver | null; now?: () => Date; /** Jitter source of the rate-limit policy (tests pin it). */ random?: () => number }
export type PollInput = { workspaceId: string; accountId: string; correlationId?: string | null; signal?: AbortSignal; maxPages?: number; pageLimit?: number }

export async function pollAccountOrders(deps: PollDeps, input: PollInput): Promise<PollOutcome> {
  const { db } = deps
  const now = () => (deps.now ?? (() => new Date()))()
  const counts: PollCounts = { pages: 0, orders: 0, ingested: 0, duplicates: 0, stale: 0, quarantined: 0, rematched: 0 }
  const account = await loadAccountForAdapter(db, input.workspaceId, input.accountId)
  if (!account) return { kind: 'skipped', code: 'account_missing' }
  if (account.credentialRef === null) return { kind: 'skipped', code: 'account_disconnected' }
  if (!account.enabled) return { kind: 'skipped', code: 'account_disabled' }
  if (!deps.resolver) return { kind: 'skipped', code: 'adapter_unavailable' }
  const info: AccountInfo = { id: account.id, workspaceId: account.workspaceId, providerKey: account.providerKey, externalAccountId: account.externalAccountId, region: account.region, environment: account.environment, credentialRef: account.credentialRef }
  const resolved = await deps.resolver.resolve(info)
  if (!resolved) return { kind: 'skipped', code: 'adapter_unavailable' }
  const { adapter, ctx } = resolved
  if (!adapter.manifest.operations.includes('orders.list') || adapter.manifest.orders.polling !== true) return { kind: 'skipped', code: 'orders_unsupported' }

  // An account still inside a rate-limit wait is not called again (it would only extend the wait): the caller queues the next poll at the end of it.
  const limited = await readRateLimit(db, input.workspaceId, input.accountId)
  if (isRateLimited(limited, now())) return { kind: 'retry_later', seconds: Math.max(1, Math.ceil(rateLimitRemainingMs(limited, now()) / 1000)), code: limited!.code, waiting: true, ...counts }
  const claim = await claimOrdersPoll(db, { workspaceId: input.workspaceId, accountId: input.accountId, now: now() })
  if (!claim) return { kind: 'busy' }
  try {
    return await run(deps, input, claim, adapter, { ...ctx, ...(input.signal ? { signal: input.signal } : {}) }, counts, now)
  } finally {
    await releaseOrdersPoll(db, claim).catch(() => undefined)
  }
}

async function run(deps: PollDeps, input: PollInput, claim: PollClaim, adapter: Parameters<typeof callOperation>[0], ctx: Parameters<typeof callOperation>[2], counts: PollCounts, now: () => Date): Promise<PollOutcome> {
  const { db } = deps
  const maxPages = Math.max(1, input.maxPages ?? DEFAULT_PAGES_PER_RUN)
  const limit = Math.min(Math.max(1, input.pageLimit ?? adapter.manifest.orders.maxPageSize), adapter.manifest.orders.maxPageSize, 200)
  let state: OrdersCursorState = claim.state
  let scan = state.scan ?? { since: scanStart({ watermark: state.watermark, connectedAt: claim.connectedAt, overlapSeconds: claim.overlapSeconds }), cursor: null, max: null }
  let restarted = false

  while (counts.pages < maxPages) {
    if (input.signal?.aborted) throw new Error('orders poll: aborted')
    const request: OperationInput<'orders.list'> = { page: { ...(scan.cursor !== null ? { cursor: scan.cursor } : {}), limit }, ...(scan.since !== null ? { updatedSince: scan.since } : {}) }
    const result = await callOperation(adapter, 'orders.list', ctx, request)
    if (!result.ok) {
      const error = result.error
      if (error.code === 'unsupported_capability') return { kind: 'skipped', code: 'orders_unsupported' }
      // An expired cursor (the provider answers `conflict` to a cursor it no longer honours): start the SAME scan again from its beginning.
      if (error.code === 'conflict' && scan.cursor !== null && !restarted) {
        restarted = true
        scan = { since: scan.since, cursor: null, max: scan.max }
        if (!(await saveOrdersScan(db, claim, { watermark: state.watermark, scan }, { now: now(), complete: false }))) return { kind: 'busy' }
        continue
      }
      switch (actionForError(error)) {
        case 'retry_later': {
          const limit = await recordRateLimit(db, { workspaceId: input.workspaceId, accountId: input.accountId, code: error.code === 'rate_limited' ? 'rate_limited' : 'unavailable', hintSeconds: error.retryAfterSeconds, now: now(), ...(deps.random ? { random: deps.random } : {}) })
          return { kind: 'retry_later', seconds: Math.ceil(limit.delayMs / 1000), code: error.code, ...counts }
        }
        case 'refresh_auth': return { kind: 'auth_expired', ...counts }
        default: return { kind: 'failed', code: error.code, ...counts }
      }
    }
    const page = result.value
    if (counts.pages === 0) await clearRateLimit(db, input.workspaceId, input.accountId) // the provider answered: the wait (if any) is over
    // PERSIST the page first (one transaction per order; a transient failure throws and the cursor stays), then move the cursor.
    let maxSeen = scan.max
    for (const order of page.items) {
      const r = await ingestOrder(db, { workspaceId: input.workspaceId, accountId: input.accountId, order, verified: true, ...(input.correlationId ? { correlationId: input.correlationId } : {}) })
      counts.orders += 1
      if (r.outcome === 'ingested') counts.ingested += 1
      else if (r.outcome === 'duplicate') counts.duplicates += 1
      else if (r.outcome === 'stale') counts.stale += 1
      else counts.quarantined += 1
      maxSeen = laterInstant(maxSeen, new Date(order.updatedAt).toISOString())
    }
    counts.pages += 1
    const more = page.nextCursor !== null
    const next = more ? { since: scan.since, cursor: page.nextCursor, max: maxSeen } : null
    const watermark = more ? state.watermark : laterInstant(state.watermark, maxSeen)
    if (!(await saveOrdersScan(db, claim, { watermark, scan: next }, { now: now(), complete: !more }))) return { kind: 'busy' }
    state = { ...state, watermark, scan: next }
    if (!more) {
      counts.rematched = (await rematchUnmatchedLines(db, { workspaceId: input.workspaceId, accountId: input.accountId })).matched
      return { kind: 'completed', ...counts }
    }
    scan = next!
  }
  counts.rematched = (await rematchUnmatchedLines(db, { workspaceId: input.workspaceId, accountId: input.accountId })).matched
  return { kind: 'continues', ...counts }
}
