// `listing.list` (task S04): paged enumeration of an account's remote listings, as the mock provider answers it.
import { describe, expect, it } from 'vitest'
import { callOperation, type AdapterOperation } from '../src/index.ts'
import { createManualClock, createMockProvider } from '../src/mock/index.ts'

function setup(options: Parameters<typeof createMockProvider>[0] = {}) {
  const mock = createMockProvider(options)
  const ctx = mock.context()
  const call = <O extends AdapterOperation>(op: O, input: Parameters<typeof callOperation<O>>[3]) => callOperation(mock.adapter, op, ctx, input)
  return { mock, call }
}
const ids = (r: Awaited<ReturnType<ReturnType<typeof setup>['call']>>) => (r.ok ? (r.value as { items: { ref: { listingId: string } }[] }).items.map((i) => i.ref.listingId) : [])

describe('listing.list on the mock provider', () => {
  it('lists every listing in id order, in pages, and ends with a null cursor', async () => {
    const { mock, call } = setup()
    const seeded = [mock.remote.seedListing(), mock.remote.seedListing(), mock.remote.seedListing({}, 'inactive')]
    const first = await call('listing.list', { page: { limit: 2 } })
    expect(first.ok && first.value.nextCursor).not.toBeNull()
    const second = await call('listing.list', { page: { cursor: first.ok ? first.value.nextCursor : null, limit: 2 } })
    expect([...ids(first), ...ids(second)]).toEqual([...seeded].sort())
    expect(second.ok && second.value.nextCursor).toBeNull()
  })
  it('an empty account is one empty page', async () => {
    const { call } = setup()
    expect(await call('listing.list', {})).toMatchObject({ ok: true, value: { items: [], nextCursor: null } })
  })
  it('honours the short_page scenario, refuses a garbage cursor and answers an expired one with the conflict code', async () => {
    const clock = createManualClock()
    const { mock, call } = setup({ clock, cursorTtlSeconds: 60 })
    for (let i = 0; i < 5; i += 1) mock.remote.seedListing()
    mock.scenarios.next('listing.list', { kind: 'short_page', size: 1 })
    const page = await call('listing.list', { page: { limit: 10 } })
    expect(ids(page)).toHaveLength(1)
    expect(await call('listing.list', { page: { cursor: 'not-a-cursor' } })).toMatchObject({ ok: false, error: { code: 'validation_rejected' } })
    const cursor = page.ok ? page.value.nextCursor : null
    clock.advance(61_000)
    expect(await call('listing.list', { page: { cursor } })).toMatchObject({ ok: false, error: { code: 'conflict', providerCode: 'cursor_expired' } })
    mock.scenarios.next('listing.list', { kind: 'cursor_expired' })
    expect(await call('listing.list', { page: { cursor: 'l1|1|x' } })).toMatchObject({ ok: false, error: { code: 'conflict' } })
  })
  it('shows an edit made at the provider (seeded drift) with a new revision, and a missing listing is gone', async () => {
    const { mock, call } = setup()
    const id = mock.remote.seedListing({ title: 'Before' })
    mock.remote.driftListing(id, { title: 'After', quantity: 4 })
    const page = await call('listing.list', {})
    expect(page.ok && page.value.items[0]).toMatchObject({ title: 'After', quantity: 4, remoteRevision: 'r2' })
    mock.remote.deleteListing(id)
    expect(ids(await call('listing.list', {}))).toEqual([])
  })
})
