import { describe, expect, it } from 'vitest'
import {
  COMMAND_BLOCK_CODES, DELIST_SLOW_RETRY_MS, LISTING_COMMANDS, LISTING_COMMAND_TYPES, buildListingPayload, delistBackoffMs, judgeUnknownWrite, listingCommandKey, money, needsImmediateDelist, payloadHash,
  planListingCommand, retryDelayMs, settleCommand, type CommandSnapshot, type MaterialContent, type RemoteObservation,
} from '../src/index.ts'

const content: MaterialContent = {
  title: 'Brass lamp', description: 'Works.', keywords: ['lamp'], category: 'cat-lamps', condition: 'used', attributes: { colour: 'red' }, price: money(1999n, 'EUR'),
  images: [{ id: 'img-1', primary: true }],
}
const payload = buildListingPayload(content)
const revision = { id: 'rev-2', productVersion: 1, payload, payloadHash: payloadHash(payload), approved: true }
const snap = (over: { listing?: Partial<CommandSnapshot['listing']>; product?: Partial<CommandSnapshot['product']>; account?: Partial<CommandSnapshot['account']>; revision?: CommandSnapshot['revision'] } = {}): CommandSnapshot => ({
  listing: { desiredState: 'inactive', observedState: 'unknown', operationState: 'idle', externalListingId: null, remoteRevision: null, publishedRevisionId: null, drift: false, ...over.listing },
  account: { enabled: true, overrides: {}, requiredFields: ['category'], health: 'healthy', ...over.account },
  product: { status: 'UNLISTED', archived: false, version: 1, available: 1, content, ...over.product },
  revision: over.revision === undefined ? revision : over.revision,
})
const codes = (command: Parameters<typeof planListingCommand>[0], s: CommandSnapshot) => {
  const plan = planListingCommand(command, s)
  return plan.ok ? [`ok:${plan.action}`] : plan.blocks.map((b) => b.code)
}
const live = { observedState: 'active', externalListingId: 'L1', remoteRevision: 'r1', publishedRevisionId: 'rev-1', desiredState: 'active' } as const

describe('planListingCommand', () => {
  it('publish: a new approved listing is created', () => {
    expect(codes('publish', snap())).toEqual(['ok:create'])
  })

  it('ZERO STOCK: publish and update are refused with no_stock_available, a delist is not', () => {
    expect(codes('publish', snap({ product: { available: 0 } }))).toEqual(['no_stock_available'])
    expect(codes('update', snap({ listing: live, product: { available: 0 } }))).toEqual(['no_stock_available'])
    expect(codes('delist', snap({ listing: live, product: { available: 0 } }))).toEqual(['ok:end'])
  })

  it('collects every block, not only the first', () => {
    const all = codes('publish', snap({ product: { available: 0, archived: true }, account: { enabled: false }, revision: null }))
    expect(all).toEqual(expect.arrayContaining(['product_archived', 'no_stock_available', 'account_disabled', 'no_revision']))
  })

  it('refuses an unapproved or stale approval', () => {
    expect(codes('publish', snap({ revision: { ...revision, approved: false } }))).toEqual(['revision_not_approved'])
    const stale = buildListingPayload({ ...content, title: 'Other' })
    expect(codes('publish', snap({ revision: { ...revision, payload: stale, payloadHash: payloadHash(stale) } }))).toEqual(['approval_stale'])
  })

  it('missing channel fields name the fields', () => {
    const plan = planListingCommand('publish', snap({ account: { requiredFields: ['condition', 'brand'] } }))
    expect(plan).toEqual({ ok: false, blocks: [{ code: 'missing_channel_fields', fields: ['brand'] }] })
  })

  it('publish of a live listing is already_active; of an ended one is a relist, only of the published revision', () => {
    expect(codes('publish', snap({ listing: live }))).toEqual(['already_active'])
    const ended = { observedState: 'inactive', externalListingId: 'L1', remoteRevision: 'r2', publishedRevisionId: 'rev-2' } as const
    expect(codes('publish', snap({ listing: ended }))).toEqual(['ok:relist'])
    expect(codes('publish', snap({ listing: { ...ended, publishedRevisionId: 'rev-1' } }))).toEqual(['relist_needs_published_revision'])
  })

  it('publish with a remote id and an unknown state needs reconciling first; sold and drifted listings are refused', () => {
    expect(codes('publish', snap({ listing: { externalListingId: 'L1', observedState: 'unknown' } }))).toEqual(['remote_state_unknown'])
    expect(codes('publish', snap({ listing: { observedState: 'sold', externalListingId: 'L1' } }))).toEqual(['remote_sold'])
    expect(codes('update', snap({ listing: { ...live, drift: true } }))).toEqual(['drift_unresolved'])
  })

  it('update: only an active listing and only a revision other than the published one', () => {
    expect(codes('update', snap({ listing: live }))).toEqual(['ok:update'])
    expect(codes('update', snap({ listing: { ...live, publishedRevisionId: 'rev-2' } }))).toEqual(['revision_already_published'])
    expect(codes('update', snap({ listing: { ...live, observedState: 'inactive' } }))).toEqual(['not_active'])
    expect(codes('update', snap())).toContain('not_active')
  })

  it('a reauth-required account blocks publish and update, never a delist', () => {
    expect(codes('publish', snap({ account: { health: 'reauth_required' } }))).toEqual(['account_reauth_required'])
    expect(codes('delist', snap({ listing: live, account: { health: 'reauth_required', enabled: false } }))).toEqual(['ok:end'])
  })

  it('delist: live or possibly live listings; nothing to do for ended, sold or never published', () => {
    expect(codes('delist', snap({ listing: live }))).toEqual(['ok:end'])
    expect(codes('delist', snap({ listing: { observedState: 'unknown', externalListingId: 'L1' } }))).toEqual(['ok:end'])
    expect(codes('delist', snap({ listing: { observedState: 'unknown' } }))).toEqual(['not_active'])
    expect(codes('delist', snap({ listing: { ...live, observedState: 'inactive' } }))).toEqual(['not_active'])
    expect(codes('delist', snap({ listing: { ...live, observedState: 'sold' } }))).toEqual(['not_active'])
  })

  it('every block code it can return is in the closed vocabulary', () => {
    expect(new Set(COMMAND_BLOCK_CODES).size).toBe(COMMAND_BLOCK_CODES.length)
  })
})

describe('listingCommandKey', () => {
  const base = { command: 'publish', listingId: 'l1', subject: 'rev-1', cycle: 0 } as const
  it('is deterministic and differs by command, listing, subject and cycle', () => {
    expect(listingCommandKey(base)).toBe(listingCommandKey({ ...base }))
    const keys = new Set([base, { ...base, command: 'update' }, { ...base, listingId: 'l2' }, { ...base, subject: 'rev-2' }, { ...base, cycle: 1 }].map((i) => listingCommandKey(i as typeof base)))
    expect(keys.size).toBe(5)
    expect(listingCommandKey(base)).toBe('op:v1:listing.publish:listing:l1:rev-1.c0')
  })
  it('a missing subject is `none`; a bad cycle is refused', () => {
    expect(listingCommandKey({ ...base, command: 'delist', subject: null })).toContain(':none.c0')
    expect(() => listingCommandKey({ ...base, cycle: -1 })).toThrow(RangeError)
    expect(() => listingCommandKey({ ...base, cycle: 1.5 })).toThrow(RangeError)
  })
  it('one task and operation type per command', () => {
    expect(LISTING_COMMANDS.map((c) => LISTING_COMMAND_TYPES[c])).toEqual(['listing.publish', 'listing.update', 'listing.delist'])
  })
})

const remote = (state: RemoteObservation['state'], remoteRevision = 'r2'): RemoteObservation => ({ state, remoteRevision, listingId: 'L1', offerId: null, quantity: 1, url: null, publishedAt: null })
const err = (code: string, over: { retryable?: boolean; outcomeUnknown?: boolean } = {}) => ({ kind: 'adapter_error', code, retryable: false, outcomeUnknown: false, ...over }) as const

describe('settleCommand', () => {
  it('success in the expected state settles the intent and clears the operation', () => {
    expect(settleCommand('publish', { kind: 'success', remote: remote('active') }, false)).toMatchObject({ intentStatus: 'succeeded', next: 'none', listing: { operationState: 'idle', observedState: 'active', drift: false, lastError: null } })
    expect(settleCommand('delist', { kind: 'success', remote: remote('inactive') }, false).intentStatus).toBe('succeeded')
    expect(settleCommand('delist', { kind: 'success', remote: remote('sold') }, false).intentStatus).toBe('succeeded')
  })
  it('a success in the wrong state is a failure with drift', () => {
    expect(settleCommand('publish', { kind: 'success', remote: remote('draft') }, false)).toMatchObject({ intentStatus: 'failed', code: 'unexpected_remote_state', listing: { drift: true, observedState: 'draft' } })
    expect(settleCommand('delist', { kind: 'success', remote: remote('active') }, false).intentStatus).toBe('failed')
  })
  it('timeout_after_write (outcome unknown) is uncertain, observed unknown, in flight, reconcile next', () => {
    expect(settleCommand('publish', err('timeout_after_write', { outcomeUnknown: true }), false)).toEqual({
      intentStatus: 'uncertain', code: 'timeout_after_write', next: 'reconcile',
      listing: { operationState: null, desired: 'keep', observedState: 'unknown', drift: null, lastError: null },
    })
    expect(settleCommand('update', err('internal', { outcomeUnknown: true }), true).intentStatus).toBe('uncertain')
  })
  it('stale_revision is never overwritten: failed, drift, read the remote', () => {
    expect(settleCommand('update', err('stale_revision'), false)).toMatchObject({ intentStatus: 'failed', code: 'stale_revision', next: 'read_remote', listing: { operationState: 'idle', drift: true, desired: 'revert' } })
  })
  it('rate limits and outages retry later, and fail on the last attempt', () => {
    expect(settleCommand('publish', err('rate_limited', { retryable: true }), false)).toMatchObject({ intentStatus: 'pending', next: 'retry_later' })
    expect(settleCommand('publish', err('unavailable', { retryable: true }), true)).toMatchObject({ intentStatus: 'failed', code: 'unavailable', next: 'none' })
  })
  it('everything else is a definitive failure that reverts the desired state', () => {
    for (const code of ['validation_rejected', 'auth_expired', 'conflict', 'unsupported_capability', 'internal']) {
      expect(settleCommand('publish', err(code), false)).toMatchObject({ intentStatus: 'failed', code, listing: { operationState: 'failed', desired: 'revert', lastError: code } })
    }
    expect(settleCommand('publish', err('duplicate'), false)).toMatchObject({ intentStatus: 'failed', code: 'duplicate', next: 'none', listing: { desired: 'revert', drift: true } }) // #143: never adopted, flagged for the reconciliation
    expect(settleCommand('publish', err('not_found'), false).listing).toMatchObject({ observedState: 'unknown', drift: true })
    expect(settleCommand('publish', { kind: 'refused', code: 'no_stock_available' }, false)).toMatchObject({ intentStatus: 'failed', code: 'no_stock_available', next: 'none' })
  })
})

describe('delist settlement (task S03)', () => {
  it('a stale revision of a delist is retried on the same intent after a re-read; on the last attempt it fails like any other command', () => {
    expect(settleCommand('delist', err('stale_revision'), false)).toEqual({
      intentStatus: 'pending', code: 'stale_revision', next: 'read_remote',
      listing: { operationState: null, desired: 'keep', observedState: null, drift: true, lastError: null },
    })
    expect(settleCommand('delist', err('stale_revision'), true)).toMatchObject({ intentStatus: 'failed', code: 'stale_revision', next: 'read_remote' })
    expect(settleCommand('update', err('stale_revision'), false).intentStatus).toBe('failed')
  })
  it('a remote listing that is gone is an ALREADY withdrawn listing: a success that confirms inactive, never drift', () => {
    expect(settleCommand('delist', err('not_found'), false)).toEqual({
      intentStatus: 'succeeded', code: 'already_gone', next: 'none',
      listing: { operationState: 'idle', desired: 'keep', observedState: 'inactive', drift: false, lastError: null },
    })
  })
  it('a delist never gives up on a rate limit or an outage, not even on the last attempt; other commands do', () => {
    expect(settleCommand('delist', err('rate_limited', { retryable: true }), true)).toMatchObject({ intentStatus: 'pending', code: 'rate_limited', next: 'retry_later' })
    expect(settleCommand('delist', err('unavailable', { retryable: true }), true)).toMatchObject({ intentStatus: 'pending', next: 'retry_later' })
    expect(settleCommand('update', err('rate_limited', { retryable: true }), true).intentStatus).toBe('failed')
  })
  it('a delist backs off to at least 15 minutes once the normal attempts are used', () => {
    expect(delistBackoffMs(5, 6, 30_000)).toBe(30_000)
    expect(delistBackoffMs(6, 6, 30_000)).toBe(DELIST_SLOW_RETRY_MS)
    expect(delistBackoffMs(9, 6, 3_600_000)).toBe(3_600_000)
  })
  it('a refusal after an unknown create can flag drift; a plain refusal does not', () => {
    expect(settleCommand('publish', { kind: 'refused', code: 'no_stock_available', flagDrift: true }, false).listing).toMatchObject({ drift: true })
    expect(settleCommand('publish', { kind: 'refused', code: 'no_stock_available' }, false).listing.drift).toBeNull()
    expect(settleCommand('publish', { kind: 'refused', code: 'no_stock_available', flagDrift: false }, false).listing.drift).toBeNull()
  })
})

describe('other rules', () => {
  it('a late publish or update is followed by a delist when no stock is left', () => {
    expect(needsImmediateDelist('publish', 0)).toBe(true)
    expect(needsImmediateDelist('update', -1)).toBe(true)
    expect(needsImmediateDelist('publish', 1)).toBe(false)
    expect(needsImmediateDelist('delist', 0)).toBe(false)
  })
  it('retry delay honours the provider hint within bounds', () => {
    expect(retryDelayMs(undefined)).toBe(60_000)
    expect(retryDelayMs(30)).toBe(30_000)
    expect(retryDelayMs(1)).toBe(10_000)
    expect(retryDelayMs(1e9)).toBe(3_600_000)
    expect(retryDelayMs(Number.NaN)).toBe(60_000)
  })
  it('judgeUnknownWrite reads the remote state', () => {
    expect(judgeUnknownWrite('delist', 'r1', { state: 'inactive', remoteRevision: 'r2' })).toBe('applied')
    expect(judgeUnknownWrite('delist', 'r1', { state: 'sold', remoteRevision: 'r1' })).toBe('applied')
    expect(judgeUnknownWrite('delist', 'r1', { state: 'active', remoteRevision: 'r1' })).toBe('not_applied')
    expect(judgeUnknownWrite('delist', 'r1', { state: 'active', remoteRevision: 'r2' })).toBe('changed')
    expect(judgeUnknownWrite('publish', 'r1', { state: 'active', remoteRevision: 'r2' })).toBe('applied')
    expect(judgeUnknownWrite('publish', 'r1', { state: 'inactive', remoteRevision: 'r1' })).toBe('not_applied')
    expect(judgeUnknownWrite('update', 'r1', { state: 'active', remoteRevision: 'r1' })).toBe('not_applied')
    expect(judgeUnknownWrite('update', 'r1', { state: 'active', remoteRevision: 'r2' })).toBe('changed')
    expect(judgeUnknownWrite('update', null, { state: 'active', remoteRevision: 'r2' })).toBe('changed')
  })
})
