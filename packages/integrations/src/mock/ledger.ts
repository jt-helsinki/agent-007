// The second mock provider (task M06): "mock-ledger". Small on purpose and independent of the full mock's engine: it shares only the
// contract (`../index.ts`), the injected clock and seeded ids. How it behaves differently from the full mock:
//  - revisions are `ledger-0001`, `ledger-0002` ... (the full mock uses `r1`);
//  - writes to an ended listing are `not_found` (ended listings are archived; the full mock answers `conflict`);
//  - a key reused for different input is `duplicate` (the full mock says `conflict`);
//  - a rate limit refuses ONE call and is never sticky; `unavailable` always carries `retryAfterSeconds`;
//  - no taxonomy, no update, no relist, no orders; one-call faults queued with `inject`.
// No timers, no network, no module state, no secrets (the API key lives in a vault this mock does not model).
import { canonicalJson } from '@marketplace/domain'
import {
  adapterError, buildReport, checkDraftAgainstManifest, err, issue, ok,
  type AccountContext, type AccountScope, type AdapterErrorCode, type AdapterOperation, type CapabilityManifest, type ListingDraft,
  type MarketplaceAdapter, type RemoteListing, type RemoteRef, type Result, type ValidationIssue,
} from '../index.ts'
import { createManualClock, createSeededIds, type Clock, type IdGenerator, type ManualClock } from './clock.ts'
import { ledgerManifest, LEDGER_PROVIDER_KEY } from './ledger-manifest.ts'

export const LEDGER_ACCOUNT_ID = '00000000-0000-4000-8000-0000000000b1'
const UNAVAILABLE_RETRY_SECONDS = 15

type Record_ = { listingId: string; draft: ListingDraft; state: RemoteListing['state']; revision: number; publishedAt: string | null; endedAt: string | null }
export type LedgerFault =
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds?: number; readonly providerMessage?: string }
  | { readonly kind: 'unavailable'; readonly providerMessage?: string }
  | { readonly kind: 'reject_fields' }
  | { readonly kind: 'internal'; readonly providerMessage?: string }
  | { readonly kind: 'timeout_after_write' }

export type LedgerOptions = { readonly clock?: Clock; readonly ids?: IdGenerator; readonly seed?: number | string; readonly manifest?: CapabilityManifest }

export type LedgerProvider = {
  readonly adapter: MarketplaceAdapter
  readonly manifest: CapabilityManifest
  readonly clock: Clock | ManualClock
  /** Queues a fault for the NEXT call of `operation` (one call, then it is gone). */
  inject(operation: AdapterOperation, fault: LedgerFault): void
  readonly remote: {
    listings(): RemoteListing[]
    /** Somebody changed the quantity at the provider: the revision moves. */
    drift(listingId: string, quantity: number): void
    deleteListing(listingId: string): void
    failReconcileItem(listingId: string, code?: AdapterErrorCode): void
    idempotencyKeys(): string[]
  }
  context(overrides?: Partial<AccountScope>): AccountContext
  draft(overrides?: Partial<ListingDraft>): ListingDraft
  reset(): void
}

const WRITES: readonly AdapterOperation[] = ['listing.create', 'listing.end', 'listing.set_price', 'listing.set_quantity']
const revisionOf = (n: number): string => `ledger-${String(n).padStart(4, '0')}`

export function createLedgerProvider(options: LedgerOptions = {}): LedgerProvider {
  const manifest = options.manifest ?? ledgerManifest()
  const clock = options.clock ?? createManualClock()
  const ids = options.ids ?? createSeededIds(options.seed ?? 2)
  const nowIso = () => clock.now().toISOString()

  let listings = new Map<string, Record_>()
  let keys = new Map<string, { fingerprint: string; snapshot: RemoteListing }>()
  let faults: { operation: AdapterOperation; fault: LedgerFault }[] = []
  let itemFailures = new Map<string, AdapterErrorCode>()
  let draftCount = 0

  const snapshot = (r: Record_): RemoteListing => ({
    ref: { listingId: r.listingId, offerId: null },
    state: r.state,
    remoteRevision: revisionOf(r.revision),
    url: `https://ledger.example.test/item/${r.listingId}`,
    title: r.draft.title,
    price: { ...r.draft.price },
    quantity: r.draft.quantity,
    categoryId: null,
    publishedAt: r.publishedAt,
    endedAt: r.endedAt,
    observedAt: nowIso(),
  })
  const rejected = (issues: readonly ValidationIssue[]) => err('validation_rejected', { issues })
  const draftIssues = (draft: ListingDraft): ValidationIssue[] => checkDraftAgainstManifest(manifest, draft)

  // One pending fault per call; a timeout is applied after the write, every other fault refuses before it.
  function perform<T>(op: AdapterOperation, body: () => Result<T>): Promise<Result<T>> {
    const at = faults.findIndex((f) => f.operation === op)
    const fault = at === -1 ? undefined : (faults.splice(at, 1)[0] as { fault: LedgerFault }).fault
    const write = WRITES.includes(op)
    if (fault?.kind === 'rate_limited') return Promise.resolve(err('rate_limited', { retryAfterSeconds: fault.retryAfterSeconds ?? 10, ...(fault.providerMessage === undefined ? {} : { message: fault.providerMessage }) }))
    if (fault?.kind === 'unavailable') return Promise.resolve(err('unavailable', { retryAfterSeconds: UNAVAILABLE_RETRY_SECONDS, ...(fault.providerMessage === undefined ? {} : { message: fault.providerMessage }) }))
    if (fault?.kind === 'reject_fields') return Promise.resolve(rejected([issue('title', 'rejected_by_provider', 'error', 'The marketplace rejected this field.')]))
    if (fault?.kind === 'internal') return Promise.resolve(err('internal', { outcomeUnknown: write, ...(fault.providerMessage === undefined ? {} : { message: fault.providerMessage }) }))
    const result = body()
    return Promise.resolve(fault?.kind === 'timeout_after_write' && result.ok ? err('timeout_after_write') : result)
  }

  const remember = (key: string, fingerprint: string, r: Record_) => {
    const snap = snapshot(r)
    keys.set(key, { fingerprint, snapshot: snap })
    return ok({ listing: { ...snap }, replayed: false })
  }
  const replay = (key: string, fingerprint: string) => {
    const known = keys.get(key)
    if (!known) return undefined
    if (known.fingerprint !== fingerprint) return err('duplicate', { message: 'The idempotency key was already used for a different request.', providerCode: 'key_reused' })
    return ok({ listing: { ...known.snapshot }, replayed: true })
  }

  type Existing = { idempotencyKey: string; ref: RemoteRef; expectedRemoteRevision: string }
  function writeExisting(op: AdapterOperation, input: Existing, extra: unknown, change: (r: Record_) => Result<never> | undefined) {
    const fingerprint = canonicalJson({ op, ref: input.ref, expected: input.expectedRemoteRevision, extra })
    const replayed = replay(input.idempotencyKey, fingerprint)
    if (replayed) return replayed
    const r = listings.get(input.ref.listingId)
    // Ended listings are archived: a write to one is not_found (the full mock answers conflict).
    if (!r || r.state === 'inactive') return err('not_found', { message: 'The listing does not exist or has ended.' })
    if (revisionOf(r.revision) !== input.expectedRemoteRevision) return err('stale_revision', { currentRemoteRevision: revisionOf(r.revision) })
    const refused = change(r)
    if (refused) return refused
    r.revision += 1
    return remember(input.idempotencyKey, fingerprint, r)
  }

  const change = (op: AdapterOperation, input: Existing, patch: Partial<ListingDraft>) =>
    writeExisting(op, input, patch, (r) => {
      const merged = { ...r.draft, ...patch }
      const problems = draftIssues(merged).filter((i) => i.severity === 'error')
      if (problems.length > 0) return rejected(problems)
      r.draft = merged
      return undefined
    })

  const adapter: MarketplaceAdapter = {
    manifest,
    async checkHealth() {
      return perform('auth.health', () => ok({ status: 'healthy' as const, checkedAt: nowIso(), accessExpiresAt: null, missingScopes: [], reason: null }))
    },
    async validateListing(_ctx, draft) {
      return perform('listing.validate', () => ok(buildReport(draftIssues(draft), nowIso())))
    },
    async createListing(_ctx, input) {
      return perform('listing.create', () => {
        const fingerprint = canonicalJson({ op: 'listing.create', draft: input.draft, publish: input.publish })
        const replayed = replay(input.idempotencyKey, fingerprint)
        if (replayed) return replayed
        const problems = draftIssues(input.draft).filter((i) => i.severity === 'error')
        if (problems.length > 0) return rejected(problems)
        const record: Record_ = { listingId: ids.next('LG'), draft: structuredClone(input.draft), state: input.publish ? 'active' : 'draft', revision: 1, publishedAt: input.publish ? nowIso() : null, endedAt: null }
        listings.set(record.listingId, record)
        return remember(input.idempotencyKey, fingerprint, record)
      })
    },
    async setPrice(_ctx, input) {
      return perform('listing.set_price', () => change('listing.set_price', input, { price: input.price }))
    },
    async setQuantity(_ctx, input) {
      return perform('listing.set_quantity', () => change('listing.set_quantity', input, { quantity: input.quantity }))
    },
    async endListing(_ctx, input) {
      return perform('listing.end', () =>
        writeExisting('listing.end', input, input.reason, (r) => {
          r.state = 'inactive'
          r.endedAt = nowIso()
          return undefined
        }))
    },
    async getListing(_ctx, input) {
      return perform('listing.get', () => {
        const r = listings.get(input.ref.listingId)
        return r ? ok(snapshot(r)) : err('not_found', { message: 'The listing does not exist.' })
      })
    },
    async reconcileListings(_ctx, input) {
      return perform('reconcile.listings', () =>
        ok({
          observedAt: nowIso(),
          items: input.refs.map((ref) => {
            const code = itemFailures.get(ref.listingId)
            if (code) return { outcome: 'error' as const, ref, error: adapterError(code) as never }
            const r = listings.get(ref.listingId)
            return r ? { outcome: 'found' as const, ref, listing: snapshot(r) } : { outcome: 'missing' as const, ref }
          }),
        }))
    },
  }

  const asManual = (c: Clock | ManualClock): c is ManualClock => 'reset' in c

  return {
    adapter,
    manifest,
    clock,
    inject: (operation, fault) => void faults.push({ operation, fault }),
    remote: {
      listings: () => [...listings.values()].map(snapshot),
      drift(id, quantity) {
        const r = listings.get(id)
        if (!r) throw new RangeError('no such listing')
        r.draft = { ...r.draft, quantity }
        r.revision += 1
      },
      deleteListing: (id) => void listings.delete(id),
      failReconcileItem: (id, code = 'unavailable') => void itemFailures.set(id, code),
      idempotencyKeys: () => [...keys.keys()],
    },
    context: (overrides = {}) => ({
      accountId: LEDGER_ACCOUNT_ID,
      scope: { providerKey: LEDGER_PROVIDER_KEY, externalAccountId: 'ledger-account-1', region: null, environment: 'mock', credentialRef: 'ledger-vault:ledger-account-1:v1', grantedScopes: [], ...overrides },
    }),
    draft(overrides = {}) {
      draftCount += 1
      const n = String(draftCount)
      return {
        productId: `00000000-0000-4000-8000-${n.padStart(12, '0')}`,
        sku: `LG-${n}`,
        mode: 'fixed_price',
        title: `Ledger vase ${n}`,
        description: 'A deterministic test listing.',
        price: { minor: '1500', currency: 'GBP' },
        quantity: 2,
        categoryId: null,
        condition: null,
        attributes: {},
        policies: {},
        images: [],
        video: [],
        providerFields: {},
        ...overrides,
      }
    },
    reset() {
      listings = new Map()
      keys = new Map()
      faults = []
      itemFailures = new Map()
      draftCount = 0
      ids.reset()
      if (asManual(clock)) clock.reset()
    },
  }
}
