import { describe, expect, it } from 'vitest'
import { ALLOWED_CHOICES, DIFFERENCE_KINDS, RESOLUTION_CHOICES, compareListing, describeResolution, ignoreExpired, missingMatters, titlesMatch, type LocalBaseline, type RemoteView } from '../src/index.ts'

const local = (o: Partial<LocalBaseline> = {}): LocalBaseline => ({ desiredState: 'active', observedState: 'active', remoteRevision: 'r1', quantity: 1, title: 'Lamp', price: { minor: '1999', currency: 'EUR' }, drift: false, ...o })
const remote = (o: Partial<RemoteView> = {}): RemoteView => ({ listingId: 'L1', offerId: 'O1', state: 'active', remoteRevision: 'r1', title: 'Lamp', price: { minor: '1999', currency: 'EUR' }, quantity: 1, ...o })
const opts = { titleMaxLength: 80 }

describe('compareListing', () => {
  it('finds nothing when both sides agree', () => expect(compareListing(local(), remote(), opts)).toBeNull())
  it('reports each differing field and the moved revision, in a fixed order', () => {
    const c = compareListing(local(), remote({ remoteRevision: 'r2', state: 'inactive', quantity: 5, title: 'Other', price: { minor: '2000', currency: 'EUR' } }), opts)
    expect(c).toEqual({ kind: 'external_edit', fields: ['title', 'price', 'quantity', 'state', 'revision'] })
  })
  it('a revision-only change is still an external edit', () => expect(compareListing(local(), remote({ remoteRevision: 'r9' }), opts)).toEqual({ kind: 'external_edit', fields: ['revision'] }))
  it('a different currency is a price difference', () => expect(compareListing(local(), remote({ price: { minor: '1999', currency: 'USD' } }), opts)).toEqual({ kind: 'external_edit', fields: ['price'] }))
  it('does not compare what a side does not know', () => {
    expect(compareListing(local({ remoteRevision: null, quantity: null, title: null, price: null, observedState: 'unknown' }), remote({ remoteRevision: 'r9', quantity: 9, title: 'x' }), opts)).toBeNull()
    expect(compareListing(local(), remote({ quantity: null, title: null, price: null }), opts)).toBeNull()
  })
  it('tolerates whitespace and the provider title limit', () => {
    expect(compareListing(local({ title: 'A  long   title' }), remote({ title: 'A long title' }), opts)).toBeNull()
    expect(compareListing(local({ title: 'Abcdef' }), remote({ title: 'Abc' }), { titleMaxLength: 3 })).toBeNull()
    expect(compareListing(local({ title: 'Abcdef' }), remote({ title: 'Abc' }), { titleMaxLength: null })?.fields).toEqual(['title'])
    expect(titlesMatch('Abc', 'Abd', 80)).toBe(false)
  })
  it('state_mismatch: nothing edited but the remote state contradicts the desired one', () => {
    expect(compareListing(local({ observedState: 'inactive', desiredState: 'inactive' }), remote({ state: 'active', remoteRevision: 'r1' }), opts)).toEqual({ kind: 'external_edit', fields: ['state'] })
    expect(compareListing(local({ observedState: 'active', desiredState: 'inactive' }), remote({ state: 'active' }), opts)).toEqual({ kind: 'state_mismatch', fields: ['state'] })
    expect(compareListing(local({ observedState: 'inactive', desiredState: 'active' }), remote({ state: 'inactive' }), opts)).toEqual({ kind: 'state_mismatch', fields: ['state'] })
    expect(compareListing(local({ observedState: 'inactive', desiredState: 'inactive' }), remote({ state: 'sold' }), opts)).toEqual({ kind: 'external_edit', fields: ['state'] })
  })
})

describe('missingMatters and choices', () => {
  it('a vanished listing matters only while it is or should be live', () => {
    expect(missingMatters({ desiredState: 'active', observedState: 'inactive' })).toBe(true)
    expect(missingMatters({ desiredState: 'inactive', observedState: 'active' })).toBe(true)
    expect(missingMatters({ desiredState: 'inactive', observedState: 'draft' })).toBe(true)
    expect(missingMatters({ desiredState: 'inactive', observedState: 'inactive' })).toBe(false)
    expect(missingMatters({ desiredState: 'inactive', observedState: 'sold' })).toBe(false)
  })
  it('every kind has choices and none ever touches stock; the rest are refused by code', () => {
    for (const kind of DIFFERENCE_KINDS) {
      for (const choice of RESOLUTION_CHOICES) {
        const p = describeResolution(kind, choice)
        expect(p.touchesStock).toBe(false)
        expect(p.allowed).toBe(ALLOWED_CHOICES[kind].includes(choice))
        if (!p.allowed) expect(p).toMatchObject({ refusal: 'choice_not_allowed', effect: null, remoteWrite: false })
      }
      expect(ALLOWED_CHOICES[kind]).toContain(kind === 'remote_missing' ? 'mark_missing' : 'ignore')
    }
  })
  it('describes effect, remote write and risk', () => {
    expect(describeResolution('orphan_remote', 'adopt')).toMatchObject({ effect: 'create_local_listing_from_remote', remoteWrite: false, needsProduct: true })
    expect(describeResolution('orphan_remote', 'withdraw')).toMatchObject({ effect: 'create_local_listing_then_delist', remoteWrite: true, needsProduct: true })
    expect(describeResolution('external_edit', 'adopt')).toMatchObject({ effect: 'local_takes_remote_values', remoteWrite: false, risk: 'low' })
    expect(describeResolution('external_edit', 'push_local')).toMatchObject({ effect: 'queue_update_to_latest_revision', remoteWrite: true, risk: 'high' })
    expect(describeResolution('remote_missing', 'push_local').allowed).toBe(false)
    expect(describeResolution('unknown', 'adopt').allowed).toBe(false)
    expect(describeResolution('state_mismatch', 'ignore')).toMatchObject({ effect: 'record_ignore', risk: 'none' })
  })
  it('an ignore resurfaces only when the remote revision changed', () => {
    expect(ignoreExpired('r1', 'r1')).toBe(false)
    expect(ignoreExpired('r1', 'r2')).toBe(true)
    expect(ignoreExpired(null, null)).toBe(false)
  })
})
