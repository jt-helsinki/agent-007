// Mutation-testing additions (task C10): exact validation messages, boundaries and the rendering fallbacks of the notification domain.
import { describe, expect, it } from 'vitest'
import {
  buildReviewLink, MAX_BASE_URL_CHARS, MAX_TITLE_CHARS, NOTIFICATION_KINDS, NOTIFICATION_TEMPLATES, notificationDedupKey, NotificationError,
  parseNotificationParams, PRODUCT_NOTIFICATION_KINDS, renderNotification, sanitiseTitle, TELEGRAM_MAX_TEXT, type NotificationKind,
} from '../src/index.ts'

const P1 = '11111111-1111-4111-8111-111111111111'
const S1 = '44444444-4444-4444-8444-444444444444'
const HEX = 'abcdef12-abcd-4bcd-8bcd-abcdef123456'

const failure = (fn: () => unknown): NotificationError => {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(NotificationError)
    return error as NotificationError
  }
  throw new Error('expected a NotificationError')
}

describe('constants and error type', () => {
  it('lists the kinds exactly', () => {
    expect([...NOTIFICATION_KINDS]).toEqual(['product_received', 'ai_ready', 'ai_failed', 'needs_title', 'late_needs_confirmation', 'order_conflict', 'listing_withdrawn', 'sync_stale', 'report_ready']) // S06 added sync_stale (an account subject); RPT04 added report_ready (an export subject): neither is a product kind
    expect([...PRODUCT_NOTIFICATION_KINDS]).toEqual(['product_received', 'ai_ready', 'ai_failed', 'late_needs_confirmation', 'order_conflict', 'listing_withdrawn'])
  })
  it('the error carries a name and a code', () => {
    const e = new NotificationError('invalid_params', 'x')
    expect(e.name).toBe('NotificationError')
    expect(e.code).toBe('invalid_params')
    expect(e.message).toBe('x')
  })
})

describe('parseNotificationParams messages', () => {
  it('names the kind and the reason', () => {
    expect(failure(() => parseNotificationParams('nope' as NotificationKind, {})).message).toBe('nope: unknown kind')
    for (const input of ['x', null, [], 5, undefined]) {
      const e = failure(() => parseNotificationParams('ai_ready', input))
      expect(e.code).toBe('invalid_params')
      expect(e.message).toBe('ai_ready: params must be an object')
    }
  })
  it('requires a whole uuid and lower-cases it', () => {
    for (const bad of [`${P1}0`, `0${P1}`, 'x', 5, null, '']) {
      expect(failure(() => parseNotificationParams('ai_ready', { productId: bad, revision: 'r' })).message).toBe('ai_ready: productId must be a uuid')
    }
    expect(failure(() => parseNotificationParams('needs_title', { submissionId: `${S1}x` })).message).toBe('needs_title: submissionId must be a uuid')
    expect(parseNotificationParams('ai_ready', { productId: HEX.toUpperCase(), revision: 'r' }).productId).toBe(HEX)
    // An array that stringifies to a uuid is still not a string.
    expect(failure(() => parseNotificationParams('ai_ready', { productId: [HEX], revision: 'r' })).message).toBe('ai_ready: productId must be a uuid')
    expect(parseNotificationParams('needs_title', { submissionId: S1.toUpperCase() })).toEqual({ submissionId: S1 })
  })
  it('photoCount is an integer from 0 to 1000', () => {
    for (const ok of [0, 1, 1000]) expect(parseNotificationParams('product_received', { productId: P1, photoCount: ok }).photoCount).toBe(ok)
    for (const bad of [-1, 1001, 1.5, '3', Number.NaN, undefined, null]) {
      expect(failure(() => parseNotificationParams('product_received', { productId: P1, photoCount: bad })).message).toBe(
        'product_received: photoCount must be an integer from 0 to 1000',
      )
    }
  })
  it('videoCount is optional, 0 is dropped, a bad one is refused', () => {
    const base = { productId: P1, photoCount: 1 }
    expect(parseNotificationParams('product_received', base)).toEqual(base)
    expect(parseNotificationParams('product_received', { ...base, videoCount: 0 })).toEqual(base)
    expect(parseNotificationParams('product_received', { ...base, videoCount: 1 }).videoCount).toBe(1)
    expect(parseNotificationParams('product_received', { ...base, videoCount: 1000 }).videoCount).toBe(1000)
    for (const bad of [-1, 1001, 1.5, '2', Number.NaN, null]) {
      expect(failure(() => parseNotificationParams('product_received', { ...base, videoCount: bad })).message).toBe(
        'product_received: videoCount must be an integer from 0 to 1000',
      )
    }
  })
  it('revision is 1 to 64 characters of a restricted alphabet', () => {
    expect(parseNotificationParams('ai_failed', { productId: P1, revision: 'a'.repeat(64) }).revision).toBe('a'.repeat(64))
    expect(parseNotificationParams('ai_failed', { productId: P1, revision: 'A.b_c-9' }).revision).toBe('A.b_c-9')
    for (const bad of ['', 'a'.repeat(65), 'a b', 'a/b', 5, undefined]) {
      expect(failure(() => parseNotificationParams('ai_failed', { productId: P1, revision: bad })).message).toBe(
        'ai_failed: revision must be 1 to 64 characters of A-Z a-z 0-9 . _ -',
      )
    }
  })
  it('late_needs_confirmation needs both ids', () => {
    expect(parseNotificationParams('late_needs_confirmation', { productId: P1, submissionId: S1 })).toEqual({ productId: P1, submissionId: S1 })
    expect(failure(() => parseNotificationParams('late_needs_confirmation', { productId: P1 })).message).toBe('late_needs_confirmation: submissionId must be a uuid')
  })
})

describe('notificationDedupKey', () => {
  it('uses the submission for needs_title and late_needs_confirmation, the revision for AI events', () => {
    expect(notificationDedupKey('needs_title', { submissionId: S1 })).toBe(`needs_title:${S1}`)
    expect(notificationDedupKey('late_needs_confirmation', { productId: P1, submissionId: S1 })).toBe(`late_needs_confirmation:${S1}`)
    expect(notificationDedupKey('product_received', { productId: P1, photoCount: 2 })).toBe(`product_received:${P1}`)
    expect(notificationDedupKey('ai_ready', { productId: P1, revision: 'r1' })).toBe(`ai_ready:${P1}:r1`)
  })
})

describe('buildReviewLink', () => {
  it('is null without a base, even for a bad product id', () => {
    expect(buildReviewLink(undefined, 'bad')).toBeNull()
    expect(buildReviewLink(null, P1)).toBeNull()
    expect(buildReviewLink('', P1)).toBeNull()
  })
  it('validates the product id first', () => {
    const e = failure(() => buildReviewLink('https://x.test', `${P1}0`))
    expect(e.code).toBe('invalid_params')
    expect(e.message).toBe('productId must be a uuid')
    expect(failure(() => buildReviewLink('https://x.test', `0${P1}`)).code).toBe('invalid_params')
  })
  it('bounds and validates the base url, with codes and messages', () => {
    const long = `https://x.test/${'a'.repeat(MAX_BASE_URL_CHARS)}`
    const e = failure(() => buildReviewLink(long, P1))
    expect(e.code).toBe('invalid_base_url')
    expect(e.message).toBe(`the public base URL is longer than ${MAX_BASE_URL_CHARS} characters`)
    const exact = `https://x.test/${'a'.repeat(MAX_BASE_URL_CHARS - 'https://x.test/'.length)}`
    expect(exact.length).toBe(MAX_BASE_URL_CHARS)
    expect(buildReviewLink(exact, P1)).toBe(`${exact}/products/${P1}`)
    const notUrl = failure(() => buildReviewLink('not a url', P1))
    expect(notUrl.code).toBe('invalid_base_url')
    expect(notUrl.message).toBe('the public base URL is not a valid URL')
    for (const bad of ['ftp://x.test', 'https://u:p@x.test', 'https://u@x.test', 'https://:p@x.test', 'https://x.test/?q=1', 'https://x.test/#h']) {
      const err = failure(() => buildReviewLink(bad, P1))
      expect(err.code).toBe('invalid_base_url')
      expect(err.message).toBe('the public base URL must be http(s) without credentials, query or fragment')
    }
  })
  it('builds the link: prefix kept, trailing slashes dropped, id lower-cased, http allowed', () => {
    expect(buildReviewLink('https://x.test', P1)).toBe(`https://x.test/products/${P1}`)
    expect(buildReviewLink('http://x.test:8080/shop//', HEX.toUpperCase())).toBe(`http://x.test:8080/shop/products/${HEX}`)
  })
})

describe('sanitiseTitle', () => {
  it('breaks @mentions and domains', () => {
    expect(sanitiseTitle('hi @bob')).toBe('hi @​bob')
    expect(sanitiseTitle('a@ b')).toBe('a@ b')
    expect(sanitiseTitle('see evil.example')).toBe('see evil.​example')
    expect(sanitiseTitle('https://x')).toBe('https x')
  })
  it('bounds the length at MAX_TITLE_CHARS characters with an ellipsis', () => {
    const spaced = 'a '.repeat(39)
    expect(MAX_TITLE_CHARS).toBe(80)
    expect(sanitiseTitle(`${spaced}ab`)).toBe(`${spaced}ab`)
    expect(sanitiseTitle(`${spaced}abc`)).toBe(`${spaced}a…`)
    const emoji = (n: number) => Array.from({ length: n }, () => '🙂').join(' ')
    expect(sanitiseTitle(emoji(41))).toBe(`${emoji(40)}…`)
  })
})

describe('renderNotification fallbacks', () => {
  const ctx = { title: 'Lamp', sku: 'P-1' }
  it('uses placeholders for a blank title and SKU', () => {
    const r = renderNotification('ai_ready', { productId: P1, revision: 'r' }, { title: ' \u0007 ', sku: '' })
    expect(r.text).toBe('AI suggestions are ready for <b>(untitled)</b> (-).')
  })
  it('renders without a link when the base url is invalid, and says nothing about an unknown status', () => {
    const r = renderNotification('product_received', { productId: P1, photoCount: 1 }, { ...ctx, baseUrl: 'ftp://x.test', status: 'WHATEVER' })
    expect(r.text).toBe('Product received: <b>Lamp</b> (P-1), 1 photo.')
    const withStatus = renderNotification('product_received', { productId: P1, photoCount: 1 }, { ...ctx, status: 'UNLISTED' })
    expect(withStatus.text).toBe('Product received: <b>Lamp</b> (P-1), 1 photo. Status: UNLISTED.')
    expect(renderNotification('product_received', { productId: P1, photoCount: 1 }, { ...ctx, status: '' }).text).not.toContain('Status')
  })
  it('does not render a link for needs_title (no product)', () => {
    const r = renderNotification('needs_title', { submissionId: S1 }, { ...ctx, baseUrl: 'https://x.test' })
    expect(r.text).not.toContain('Review')
    expect(r.parseMode).toBe('HTML')
  })
  it('refuses a rendered message above the Telegram limit and accepts exactly the limit', () => {
    const original = NOTIFICATION_TEMPLATES.en.ai_ready
    try {
      NOTIFICATION_TEMPLATES.en.ai_ready = () => 'x'.repeat(TELEGRAM_MAX_TEXT)
      expect(renderNotification('ai_ready', { productId: P1, revision: 'r' }, ctx).text.length).toBe(TELEGRAM_MAX_TEXT)
      NOTIFICATION_TEMPLATES.en.ai_ready = () => 'x'.repeat(TELEGRAM_MAX_TEXT + 1)
      const e = failure(() => renderNotification('ai_ready', { productId: P1, revision: 'r' }, ctx))
      expect(e.code).toBe('invalid_params')
      expect(e.message).toBe('rendered message exceeds the Telegram text limit')
    } finally {
      NOTIFICATION_TEMPLATES.en.ai_ready = original
    }
  })
})
