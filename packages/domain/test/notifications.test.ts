import { describe, expect, it } from 'vitest'
import {
  buildReviewLink, escapeTelegramHtml, NOTIFICATION_KINDS, NOTIFICATION_TEMPLATES, notificationDedupKey, NotificationError, parseNotificationParams,
  MAX_BASE_URL_CHARS, renderNotification, sanitiseTitle, TELEGRAM_MAX_TEXT, type NotificationKind, type NotificationParams,
} from '../src/index.ts'

const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'
const BASE = 'https://shop.example.test'
const TOKEN = '123456789:AAEhBP0mRsecretsecretsecretsecret_abc'

const F1 = '33333333-3333-4333-8333-333333333333'
const S1 = '44444444-4444-4444-8444-444444444444'
const params = (kind: NotificationKind, extra: Partial<NotificationParams> = {}): NotificationParams =>
  kind === 'product_received'
    ? { productId: P1, photoCount: 3, ...extra }
    : kind === 'needs_title'
      ? { submissionId: S1, ...extra }
      : kind === 'late_needs_confirmation'
        ? { productId: P1, submissionId: S1, ...extra }
        : { productId: P1, revision: 'run-1', ...extra }

describe('escapeTelegramHtml', () => {
  it.each([
    ['plain', 'plain'],
    ['a & b', 'a &amp; b'],
    ['<b>x</b>', '&lt;b&gt;x&lt;/b&gt;'],
    ['&lt;', '&amp;lt;'],
    ['"quotes" \'single\' _*[]()~`#+-=|{}.!', '"quotes" \'single\' _*[]()~`#+-=|{}.!'],
    ['<a href="x">y</a>', '&lt;a href="x"&gt;y&lt;/a&gt;'],
  ])('%j -> %j', (input, expected) => expect(escapeTelegramHtml(input)).toBe(expected))
})

describe('sanitiseTitle', () => {
  it.each([
    ['  Brass   candle\nholder ', 'Brass candle holder'],
    ['a\u0000b‮c', 'a b c'],
    [TOKEN, '…'],
    [`key ${'A'.repeat(40)} end`, 'key … end'],
    ['word '.repeat(40), `${'word '.repeat(40).slice(0, 79).trimEnd()}…`],
    ['x'.repeat(200), '…'],
  ])('%j', (input, expected) => expect(sanitiseTitle(input)).toBe(expected))
  it.each([
    ['visit evil.example/login now', 'evil.example'],
    ['https://evil.example/login', 'evil.example'],
    ['mail me @someone or t.me/x', 't.me'],
    ['EVIL.EXAMPLE', 'EVIL.EXAMPLE'],
  ])('defangs URL-looking text %j so Telegram cannot autolink it', (input) => {
    const out = sanitiseTitle(input)
    expect(out).not.toMatch(/[A-Za-z0-9-]\.[A-Za-z]/) // no "word.word"
    expect(out).not.toContain('://')
    expect(out).not.toMatch(/@\w/)
    expect(out.replace(/\u200B/g, '')).toContain(input.includes('//') ? 'evil.example/login' : out.replace(/\u200B/g, '')) // still readable
  })
  it('keeps decimals readable and strips bidi controls', () => {
    expect(sanitiseTitle('Lamp 1.5 m')).toBe('Lamp 1.5 m')
    expect(sanitiseTitle('abc\u202Edef\u2066ghi\u2069\u200F')).toBe('abc def ghi')
  })
  it('the rendered message of a hostile SKU and title contains no autolinkable domain', () => {
    const out = renderNotification('ai_ready', params('ai_ready'), { title: 'see evil.example/login', sku: 'x.example' })
    expect(out.text).not.toMatch(/[A-Za-z0-9-]\.[A-Za-z]{2,}/)
  })
  it.each([
    ['123456789:AAEhBP0mRsecretsecretsecretsecret_abc', '…'],
    ['bot123456789:AAEhBP0mRsecretsecretsecretsecret_abc', '…'],
    ['x123456789:AAEhBP0mRsecretsecretsecretsecret_abc y', 'x… y'],
    ['/bot123456789:AAEhBP0mRsecretsecretsecretsecret_abc/sendMessage', '/…/sendMessage'],
  ])('masks a bot token in %j', (input, expected) => expect(sanitiseTitle(input)).toBe(expected))
  it('never splits a surrogate pair', () => {
    expect([...sanitiseTitle('😀'.repeat(100))].length).toBe(80)
  })
})

describe('buildReviewLink', () => {
  it.each([
    [BASE, `${BASE}/products/${P1}`],
    [`${BASE}/`, `${BASE}/products/${P1}`],
    [`${BASE}/app/`, `${BASE}/app/products/${P1}`],
    ['http://192.168.1.5:8088', `http://192.168.1.5:8088/products/${P1}`],
  ])('%s', (base, expected) => expect(buildReviewLink(base, P1)).toBe(expected))
  it('is null without a base', () => {
    expect(buildReviewLink(undefined, P1)).toBeNull()
    expect(buildReviewLink('', P1)).toBeNull()
  })
  it.each(['ftp://x.test', 'https://user:pw@x.test', 'https://x.test/?token=1', 'https://x.test/#frag', 'not a url'])('refuses base %s', (base) => {
    expect(() => buildReviewLink(base, P1)).toThrow(NotificationError)
  })
  it('refuses a product id that is not a uuid (no path injection)', () => {
    expect(() => buildReviewLink(BASE, '../admin')).toThrow(NotificationError)
  })
})

describe('parseNotificationParams', () => {
  it('drops unknown fields (a token never survives)', () => {
    const parsed = parseNotificationParams('ai_ready', { productId: P1, revision: 'r1', token: TOKEN, chatId: '42' })
    expect(parsed).toEqual({ productId: P1, revision: 'r1' })
  })
  it.each([
    ['product_received', { productId: 'nope', photoCount: 1 }],
    ['product_received', { productId: P1 }],
    ['product_received', { productId: P1, photoCount: -1 }],
    ['product_received', { productId: P1, photoCount: 1.5 }],
    ['ai_ready', { productId: P1 }],
    ['ai_ready', { productId: P1, revision: 'has space' }],
    ['ai_failed', { productId: P1, revision: TOKEN }],
    ['ai_failed', null],
    ['needs_title', { productId: P1 }],
    ['needs_title', { submissionId: 'nope' }],
    ['late_needs_confirmation', { productId: P1 }],
    ['late_needs_confirmation', { submissionId: S1 }],
  ] as const)('refuses %s %j', (kind, input) => expect(() => parseNotificationParams(kind, input)).toThrow(NotificationError))
})

describe('needs_title and late_needs_confirmation', () => {
  it('keep ids only: caption text, titles and unknown fields never survive parsing', () => {
    expect(parseNotificationParams('needs_title', { submissionId: S1, caption: 'secret caption', title: 'x', chatId: '42' })).toEqual({ submissionId: S1 })
    expect(parseNotificationParams('late_needs_confirmation', { productId: P1, submissionId: S1, fileRowId: F1, caption: 'secret caption' })).toEqual({ productId: P1, submissionId: S1 })
  })
  it('dedup by submission id and by file row id', () => {
    expect(notificationDedupKey('needs_title', params('needs_title'))).toBe(`needs_title:${S1}`)
    expect(notificationDedupKey('needs_title', { submissionId: S1.toUpperCase() })).toBe(`needs_title:${S1}`)
    expect(notificationDedupKey('late_needs_confirmation', params('late_needs_confirmation'))).toBe(`late_needs_confirmation:${S1}`)
    expect(notificationDedupKey('late_needs_confirmation', params('late_needs_confirmation', { submissionId: F1 }))).not.toBe(`late_needs_confirmation:${S1}`)
  })
  it('render in plain English; needs_title echoes nothing from the caller', () => {
    const t = renderNotification('needs_title', params('needs_title'), { title: 'SECRET CAPTION', sku: 'X', baseUrl: BASE })
    expect(t.text).toBe('Your photos or videos arrived but there is no title yet. Reply with a text message that is the title, or send /cancel to discard them.')
    expect(t.text).not.toContain('SECRET')
    const l = renderNotification('late_needs_confirmation', params('late_needs_confirmation'), { title: 'Brass candle', sku: 'P-7', baseUrl: BASE })
    expect(l.text).toBe(`A photo or video arrived for <b>Brass candle</b> (P-7) but was not added automatically, because the product is already approved, listed or closed. You can add it from the product page in the app.\nReview: ${BASE}/products/${P1}`)
  })
})

describe('notificationDedupKey', () => {
  it('is deterministic and per kind, subject and revision', () => {
    expect(notificationDedupKey('product_received', params('product_received'))).toBe(`product_received:${P1}`)
    expect(notificationDedupKey('product_received', params('product_received', { photoCount: 9 }))).toBe(`product_received:${P1}`)
    expect(notificationDedupKey('ai_ready', params('ai_ready'))).toBe(`ai_ready:${P1}:run-1`)
    expect(notificationDedupKey('ai_ready', params('ai_ready', { revision: 'run-2' }))).not.toBe(notificationDedupKey('ai_ready', params('ai_ready')))
    expect(notificationDedupKey('ai_ready', params('ai_ready'))).not.toBe(notificationDedupKey('ai_failed', params('ai_failed')))
    expect(notificationDedupKey('ai_ready', { ...params('ai_ready'), productId: P2 })).not.toBe(notificationDedupKey('ai_ready', params('ai_ready')))
  })
  it('normalises the id case', () => {
    expect(notificationDedupKey('product_received', { productId: P1.toUpperCase(), photoCount: 1 })).toBe(`product_received:${P1}`)
  })
})

describe('renderNotification', () => {
  it.each([
    ['product_received', `Product received: <b>Brass candle</b> (P-7), 3 photos. Status: UNLISTED.\nReview: ${BASE}/products/${P1}`],
    ['ai_ready', `AI suggestions are ready for <b>Brass candle</b> (P-7).\nReview: ${BASE}/products/${P1}`],
    ['ai_failed', `AI analysis failed for <b>Brass candle</b> (P-7). Please review it manually.\nReview: ${BASE}/products/${P1}`],
  ] as const)('%s', (kind, expected) => {
    expect(renderNotification(kind, params(kind), { title: 'Brass candle', sku: 'P-7', baseUrl: BASE, status: 'UNLISTED' })).toEqual({ text: expected, parseMode: 'HTML' })
  })
  it('has a template for every kind and locale', () => {
    for (const locale of Object.values(NOTIFICATION_TEMPLATES)) expect(Object.keys(locale).sort()).toEqual([...NOTIFICATION_KINDS].sort())
  })
  it('singular photo and no link without a base', () => {
    const out = renderNotification('product_received', { productId: P1, photoCount: 1 }, { title: 'x', sku: 'P-1' })
    expect(out.text).toBe('Product received: <b>x</b> (P-1), 1 photo.')
  })
  it('escapes hostile titles so they cannot add markup', () => {
    const out = renderNotification('ai_ready', params('ai_ready'), { title: '<a href="http://evil.test">click</a> & <b>', sku: 'P-1<', baseUrl: BASE })
    expect(out.text).toContain('<b>&lt;a href="http evil.\u200Btest"&gt;click&lt;/a&gt; &amp; &lt;b&gt;</b>')
    expect(out.text).toContain('(P-1&lt;)')
    expect(out.text.match(/<[^>]+>/g)).toEqual(['<b>', '</b>'])
  })
  it('never renders an unexpected param or a token-like value', () => {
    const polluted = { ...params('ai_ready'), token: TOKEN, note: TOKEN, botToken: TOKEN } as unknown as NotificationParams
    const out = renderNotification('ai_ready', polluted, { title: `Lamp ${TOKEN}`, sku: 'P-1', baseUrl: BASE })
    expect(out.text).not.toContain(TOKEN)
    expect(out.text).not.toContain('AAEhBP0m')
    expect(out.text).not.toContain('123456789')
  })
  it('stays within the Telegram limit with the longest inputs (escaping expands & five-fold, a long link prefix is allowed)', () => {
    const longBase = `${BASE}/${'p'.repeat(MAX_BASE_URL_CHARS - BASE.length - 1)}`
    expect(longBase.length).toBe(MAX_BASE_URL_CHARS)
    const out = renderNotification('product_received', { productId: P1, photoCount: 1000 }, { title: '& '.repeat(100), sku: '&'.repeat(500), baseUrl: longBase, status: 'UNLISTED' })
    expect(out.text.length).toBeLessThanOrEqual(TELEGRAM_MAX_TEXT)
    expect(out.text.length).toBeGreaterThan(700) // the worst case really is large
  })
  it('the limit check itself throws when a template exceeds it', () => {
    const original = NOTIFICATION_TEMPLATES.en.ai_ready
    NOTIFICATION_TEMPLATES.en.ai_ready = () => 'x'.repeat(TELEGRAM_MAX_TEXT + 1)
    try {
      expect(() => renderNotification('ai_ready', params('ai_ready'), { title: 't', sku: 's' })).toThrow(NotificationError)
    } finally {
      NOTIFICATION_TEMPLATES.en.ai_ready = original
    }
  })
  it('renders without the link (does not fail) when the base URL is invalid or too long', () => {
    for (const baseUrl of ['ftp://x.test', 'https://u:p@x.test', `https://x.test/${'a'.repeat(MAX_BASE_URL_CHARS)}`]) {
      expect(renderNotification('ai_ready', params('ai_ready'), { title: 't', sku: 's', baseUrl }).text).toBe('AI suggestions are ready for <b>t</b> (s).')
    }
  })
  it('refuses a base URL over the length cap in buildReviewLink', () => {
    expect(() => buildReviewLink(`https://x.test/${'a'.repeat(MAX_BASE_URL_CHARS)}`, P1)).toThrow(NotificationError)
  })
  it('mentions the status only when it is a known product status', () => {
    const text = (status?: string) => renderNotification('product_received', params('product_received'), { title: 't', sku: 's', status }).text
    expect(text('LISTED')).toContain('Status: LISTED.')
    expect(text('<b>evil')).not.toContain('Status')
    expect(text()).not.toContain('Status')
  })
  it('falls back for an empty title', () => {
    expect(renderNotification('ai_ready', params('ai_ready'), { title: '  ', sku: 'P-1' }).text).toContain('<b>(untitled)</b>')
  })
})

describe('product_received with videos (task C09)', () => {
  const text = (photoCount: number, videoCount?: number) =>
    renderNotification('product_received', { productId: P1, photoCount, ...(videoCount === undefined ? {} : { videoCount }) }, { title: 'Lamp', sku: 'P-1' }).text
  it('names photos and videos with their counts; a zero part is left out; photo-only text is unchanged', () => {
    expect(text(3)).toBe('Product received: <b>Lamp</b> (P-1), 3 photos.')
    expect(text(1)).toContain('(P-1), 1 photo.')
    expect(text(2, 1)).toContain('(P-1), 2 photos and 1 video.')
    expect(text(1, 3)).toContain('(P-1), 1 photo and 3 videos.')
    expect(text(0, 2)).toContain('(P-1), 2 videos.')
    expect(text(2, 0)).toContain('(P-1), 2 photos.')
  })
  it('validates videoCount (an integer from 0 to 1000), drops a zero, keeps the dedup key independent of the counts', () => {
    expect(parseNotificationParams('product_received', { productId: P1, photoCount: 1, videoCount: 0 })).toEqual({ productId: P1, photoCount: 1 })
    expect(parseNotificationParams('product_received', { productId: P1, photoCount: 1, videoCount: 2 })).toEqual({ productId: P1, photoCount: 1, videoCount: 2 })
    for (const bad of [-1, 1.5, 1001, '2', null]) expect(() => parseNotificationParams('product_received', { productId: P1, photoCount: 1, videoCount: bad })).toThrow(NotificationError)
    expect(notificationDedupKey('product_received', { productId: P1, photoCount: 1, videoCount: 5 })).toBe(`product_received:${P1}`)
  })
  it('the other templates say "photo or video" where the media kind is not known', () => {
    expect(renderNotification('needs_title', { submissionId: S1 }, { title: 'x', sku: 'P-1' }).text).toContain('Your photos or videos arrived')
    expect(renderNotification('late_needs_confirmation', { productId: P1, submissionId: S1 }, { title: 'Lamp', sku: 'P-1' }).text).toContain('A photo or video arrived for <b>Lamp</b>')
  })
})

describe('download names for video (task C08 + C09)', () => {
  it('maps the three video types to mp4, mov and webm', async () => {
    const { downloadExtension, downloadFileName } = await import('../src/index.ts')
    expect([downloadExtension('video/mp4'), downloadExtension('video/quicktime'), downloadExtension('video/webm'), downloadExtension('video/x-matroska')]).toEqual(['mp4', 'mov', 'webm', null])
    expect(downloadFileName({ createdAt: '2026-11-29T10:11:12Z', slug: 'Lamp', mime: 'video/quicktime' })).toBe('2026-11-29-101112-lamp.mov')
  })
})
