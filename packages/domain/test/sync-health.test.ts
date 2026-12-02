import { describe, expect, it } from 'vitest'
import {
  DEFAULT_STALE_FACTOR, MAX_STALE_SECONDS, MIN_STALE_SECONDS, NOTIFICATION_KINDS, NotificationError, evaluateSync, notificationDedupKey, parseNotificationParams, renderNotification, staleSyncSentence,
  staleThresholds, type RateLimitState,
} from '../src/index.ts'

const T0 = new Date('2026-05-01T10:00:00.000Z')
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)
const limited = (untilSeconds: number, code: 'rate_limited' | 'unavailable' = 'rate_limited'): RateLimitState => ({ until: at(untilSeconds).toISOString(), consecutive: 1, code, at: T0.toISOString() })

describe('staleThresholds', () => {
  it('defaults to two poll intervals for orders and two hours for reconciliation', () => {
    expect(DEFAULT_STALE_FACTOR).toBe(2)
    expect(staleThresholds(undefined)).toEqual({ orders: 240, reconcile: 7200 })
    expect(staleThresholds(undefined, 300)).toEqual({ orders: 600, reconcile: 7200 })
  })
  it('takes a valid override per scope and ignores a bad one', () => {
    expect(staleThresholds({ ordersSeconds: 900, reconcileSeconds: 1800 })).toEqual({ orders: 900, reconcile: 1800 })
    expect(staleThresholds({ ordersSeconds: MIN_STALE_SECONDS })).toEqual({ orders: MIN_STALE_SECONDS, reconcile: 7200 })
    expect(staleThresholds({ ordersSeconds: MAX_STALE_SECONDS })).toEqual({ orders: MAX_STALE_SECONDS, reconcile: 7200 })
    for (const bad of [{ ordersSeconds: MIN_STALE_SECONDS - 1 }, { ordersSeconds: MAX_STALE_SECONDS + 1 }, { ordersSeconds: 90.5 }, { ordersSeconds: '900' }, null, 'x', [], 5]) {
      expect(staleThresholds(bad)).toEqual({ orders: 240, reconcile: 7200 })
    }
  })
})

describe('evaluateSync', () => {
  const facts = (over: Partial<Parameters<typeof evaluateSync>[0]> = {}) => ({ scope: 'orders' as const, lastSuccessAt: null, since: T0, limited: null, ...over })
  it('is ok up to and including the threshold, stale after it; before the first success the clock starts at the connection time', () => {
    expect(evaluateSync(facts(), at(240), 240, 120).state).toBe('ok')
    const stale = evaluateSync(facts(), at(241), 240, 120)
    expect(stale).toMatchObject({ state: 'stale', ageSeconds: 241, thresholdSeconds: 240, cause: null })
    expect(evaluateSync(facts({ lastSuccessAt: at(200) }), at(400), 240, 120).state).toBe('ok')
    expect(evaluateSync(facts({ lastSuccessAt: at(200) }), at(441), 240, 120).state).toBe('stale')
  })
  it('names the episode after the scope and the reference instant: stable while nothing succeeds, new after a success', () => {
    const a = evaluateSync(facts(), at(300), 240, 120).episode
    const b = evaluateSync(facts(), at(900), 240, 120).episode
    expect(a).toBe(`orders-${Math.floor(T0.getTime() / 1000)}`)
    expect(b).toBe(a)
    expect(evaluateSync(facts({ lastSuccessAt: at(500) }), at(900), 240, 120).episode).toBe(`orders-${Math.floor(T0.getTime() / 1000) + 500}`)
    expect(evaluateSync(facts({ scope: 'reconcile' }), at(300), 240, 120).episode.startsWith('reconcile-')).toBe(true)
  })
  it('blames the provider inside its wait and for one interval after it, and only then is it ours', () => {
    expect(evaluateSync(facts({ limited: limited(600) }), at(300), 240, 120)).toMatchObject({ state: 'provider_delay', cause: 'rate_limited' })
    expect(evaluateSync(facts({ limited: limited(600, 'unavailable') }), at(300), 240, 120)).toMatchObject({ state: 'provider_delay', cause: 'unavailable' })
    expect(evaluateSync(facts({ limited: limited(300) }), at(420), 240, 120).state).toBe('provider_delay') // exactly one interval after the wait
    expect(evaluateSync(facts({ limited: limited(300) }), at(421), 240, 120).state).toBe('stale')
    expect(evaluateSync(facts({ limited: limited(600) }), at(100), 240, 120).state, 'a provider wait never makes a fresh sync stale').toBe('ok')
  })
  it('never reports a negative age (a clock a little behind the stored instant)', () => {
    expect(evaluateSync(facts({ lastSuccessAt: at(50) }), at(0), 240, 120)).toMatchObject({ state: 'ok', ageSeconds: 0 })
  })
  it('the banner sentence is counts only', () => {
    expect(staleSyncSentence(1)).toBe('Order or listing sync is behind for 1 marketplace account.')
    expect(staleSyncSentence(3)).toBe('Order or listing sync is behind for 3 marketplace accounts.')
  })
})

describe('the sync_stale notification kind', () => {
  const accountId = '3b0f1c7e-0000-4000-8000-000000000001'
  const params = { accountId, syncScope: 'orders', revision: 'orders-1777629600' }
  it('is a kind with its own params and one dedup key per account and episode', () => {
    expect(NOTIFICATION_KINDS).toContain('sync_stale')
    expect(parseNotificationParams('sync_stale', { ...params, productId: 'ignored', extra: 'x' })).toEqual({ accountId, syncScope: 'orders', revision: 'orders-1777629600' })
    expect(notificationDedupKey('sync_stale', params as never)).toBe(`sync_stale:${accountId}:orders-1777629600`)
    expect(notificationDedupKey('sync_stale', { ...params, revision: 'orders-1777629700' } as never)).not.toBe(notificationDedupKey('sync_stale', params as never))
    expect(notificationDedupKey('sync_stale', { ...params, syncScope: 'reconcile', revision: 'reconcile-1777629600' } as never)).not.toBe(notificationDedupKey('sync_stale', params as never))
  })
  it('refuses a bad account id, scope or episode label', () => {
    for (const bad of [{ ...params, accountId: 'nope' }, { ...params, syncScope: 'other' }, { ...params, syncScope: undefined }, { ...params, revision: 'has space' }, { ...params, revision: '' }, { ...params, revision: 'x'.repeat(65) }]) {
      expect(() => parseNotificationParams('sync_stale', bad)).toThrow(NotificationError)
    }
    expect(() => parseNotificationParams('sync_stale', null)).toThrow(NotificationError)
  })
  it('renders English wording per scope with the account name escaped, no link and no ids', () => {
    const orders = renderNotification('sync_stale', params as never, { title: 'Lamps & <Co>', sku: '', baseUrl: 'https://app.example.test' })
    expect(orders.text).toBe('Order sync for <b>Lamps &amp; &lt;Co&gt;</b> has not succeeded for a while, so new sales may not be seen and the stock shown may be out of date. Check the connection in the app.')
    const recon = renderNotification('sync_stale', { ...params, syncScope: 'reconcile', revision: 'reconcile-1' } as never, { title: 'Shop', sku: '' })
    expect(recon.text.startsWith('The listing check for <b>Shop</b> has not succeeded')).toBe(true)
    expect(orders.text).not.toContain(accountId)
    expect(orders.text).not.toContain('https://')
  })
})
