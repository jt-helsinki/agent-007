// Mutation-testing additions (task C10): caption parser, command parser and submission helpers, one assertion per rule.
import { describe, expect, it } from 'vitest'
import {
  albumKey, CAPTION_LIMITS, cleanText, finalisationKey, normaliseCaptureTimings, parseAddArgument, parseCaption, parseCommand, truncateGraphemes,
} from '../src/index.ts'

const SUBMISSION = '123e4567-e89b-42d3-a456-426614174000'

describe('truncateGraphemes', () => {
  it('does not report a cut when the user-perceived length fits although the code unit length does not', () => {
    expect(truncateGraphemes('👍👍', 2)).toEqual({ text: '👍👍', truncated: false })
  })
  it('cuts on grapheme boundaries and flags it', () => {
    expect(truncateGraphemes('👍👍👍', 2)).toEqual({ text: '👍👍', truncated: true })
    expect(truncateGraphemes('abc', 3)).toEqual({ text: 'abc', truncated: false })
  })
})

describe('cleanText', () => {
  it('turns a lone CR and CRLF into LF', () => expect(cleanText('a\rb\r\nc')).toBe('a\nb\nc'))
})

describe('parseCaption: lines and warnings', () => {
  it('ignores blank and whitespace-only lines before the title', () => {
    expect(parseCaption('\n  \n\t\n  Lamp  \nPrice: 5').title).toBe('Lamp')
  })
  it('lists each warning once', () => {
    const r = parseCaption('Lamp\nPrice: 1\nPrice: 2\nPrice: 3')
    expect(r.warnings).toEqual(['duplicate_field'])
    expect(r.notes).toBe('Price: 2\nPrice: 3')
  })
  it('input exactly at the limit is not truncated; beyond it the tail is dropped and flagged', () => {
    const atLimit = 'Lamp' + '\n'.repeat(CAPTION_LIMITS.input - 4)
    expect(atLimit.length).toBe(CAPTION_LIMITS.input)
    expect(parseCaption(atLimit).warnings).toEqual([])
    const over = 'Lamp' + '\n'.repeat(CAPTION_LIMITS.input - 4 - 1) + 'Quantity: 5'
    const r = parseCaption(over)
    expect(r.warnings).toContain('input_truncated')
    expect(r.quantity).toBeNull()
  })
  it('flags a cut field and only then', () => {
    expect(parseCaption(`Lamp\nCondition: ${'c'.repeat(100)}`).warnings).toEqual([])
    const r = parseCaption(`Lamp\nCondition: ${'c'.repeat(101)}`)
    expect(r.warnings).toEqual(['field_truncated'])
    expect(r.condition).toBe('c'.repeat(100))
    expect(parseCaption(`Lamp\nLocation: ${'l'.repeat(101)}`).location).toBe('l'.repeat(100))
  })
  it('an empty condition, location or note value is null', () => {
    const r = parseCaption('Lamp\nCondition:\nLocation:   \nNotes:')
    expect(r.condition).toBeNull()
    expect(r.location).toBeNull()
    expect(r.notes).toBeNull()
  })
  it('names the right warning for a bad price or cost', () => {
    expect(parseCaption('Lamp\nPrice: free').warnings).toEqual(['invalid_price'])
    expect(parseCaption('Lamp\nCost: free').warnings).toEqual(['invalid_cost'])
    expect(parseCaption('Lamp\nCost: free').notes).toBe('Cost: free')
  })
  it('puts the Notes value before the stray lines', () => {
    expect(parseCaption('Lamp\nstray\nNotes: first').notes).toBe('first\nstray')
  })
  it('caps title and notes and says so', () => {
    expect(parseCaption('t'.repeat(CAPTION_LIMITS.title)).warnings).toEqual([])
    const r = parseCaption(`${'t'.repeat(CAPTION_LIMITS.title + 1)}\n${'n'.repeat(CAPTION_LIMITS.notes + 1)}`)
    expect(r.title).toBe('t'.repeat(CAPTION_LIMITS.title))
    expect(r.notes).toBe('n'.repeat(CAPTION_LIMITS.notes))
    expect(r.warnings).toEqual(['title_truncated', 'notes_truncated'])
  })
})

describe('parseCaption: keys', () => {
  it.each([
    ['price: 5', 'price'], ['COST: 5', 'cost'], ['Condition: x', 'condition'], ['location: x', 'location'], ['Quantity: 2', 'quantity'], ['Qty: 2', 'quantity'],
    ['Notes: x', 'notes'], ['Note: x', 'notes'],
  ])('recognises %s', (line, field) => {
    const r = parseCaption(`Lamp\n${line}`) as unknown as Record<string, unknown>
    expect(r[field]).not.toBeNull()
  })
  it('Note and Notes both fill the notes', () => {
    expect(parseCaption('Lamp\nNote: x').notes).toBe('x')
    expect(parseCaption('Lamp\nnotes: y').notes).toBe('y')
  })
  it('accepts spaces before the colon and the full-width colon', () => {
    expect(parseCaption('Lamp\nPrice : 5').price).toEqual({ amount: '5', currency: null })
    expect(parseCaption('Lamp\nPrice： 5').price).toEqual({ amount: '5', currency: null })
  })
  it('a key must start the line and be a single word', () => {
    const r = parseCaption('Lamp\nthe price: 5')
    expect(r.price).toBeNull()
    expect(r.notes).toBe('the price: 5')
    expect(parseCaption('Nice lamp, price: 5').title).toBe('Nice lamp, price: 5')
    expect(parseCaption('Lamp\nunknownkey: 5').notes).toBe('unknownkey: 5')
  })
  it('a recognised key on the first line is not the title', () => {
    expect(parseCaption('Price: 5\nLamp').title).toBeNull()
  })
})

describe('parseCaption: amounts', () => {
  it.each([
    ['12', '12', null], ['12.50', '12.50', null], ['12,50', '12.50', null], ['EUR 12', '12', 'EUR'], ['EUR12', '12', 'EUR'], ['12 EUR', '12', 'EUR'],
    ['12EUR', '12', 'EUR'], ['usd 3', '3', 'USD'], ['€ 12', '12', 'EUR'], ['12 €', '12', 'EUR'], ['€12', '12', 'EUR'], ['$5', '5', 'USD'], ['£5', '5', 'GBP'],
    ['¥500', '500', 'JPY'], ['€12 EUR', '12', 'EUR'], ['12 foo', '12', 'FOO'], ['  7  ', '7', null], ['1,234', '1.234', null],
  ])('reads %j', (text, amount, currency) => {
    expect(parseCaption(`Lamp\nPrice: ${text}`).price).toEqual({ amount, currency })
  })
  it.each(['x12', '12x', '12 foobar', 'foobar 12', '12.5.5', '€12 USD', '$ 5 EUR', '1234567890123', '12.5555', '', 'EUR', '1 2'])('refuses %j', (text) => {
    const r = parseCaption(`Lamp\nPrice: ${text}`)
    expect(r.price).toBeNull()
    expect(r.warnings).toEqual(['invalid_price'])
  })
})

describe('parseCaption: quantity', () => {
  it.each([['1', 1], ['12', 12], ['1000', 1000], ['007', 7]])('accepts %s', (text, n) => expect(parseCaption(`Lamp\nQuantity: ${text}`).quantity).toBe(n))
  it.each(['0', '1001', '1234567', '5x', 'x5', '-1', '1.5', 'many'])('refuses %s and keeps the line as a note', (text) => {
    const r = parseCaption(`Lamp\nQuantity: ${text}`)
    expect(r.quantity).toBeNull()
    expect(r.warnings).toEqual(['invalid_quantity'])
    expect(r.notes).toBe(`Quantity: ${text}`)
  })
})

describe('parseCommand', () => {
  it('limits the text it looks at to 4096 characters after trimming', () => {
    const r = parseCommand(`  /new ${'x'.repeat(5000)}`)
    expect(r).toEqual({ kind: 'command', name: 'new', args: 'x'.repeat(4096 - '/new '.length) })
  })
  it('strips only a leading @ from the bot username', () => {
    expect(parseCommand('/new@bot', 'b@ot')).toBeNull()
    expect(parseCommand('/new@bot', '@Bot')).toEqual({ kind: 'command', name: 'new', args: '' })
    expect(parseCommand('/new@bot', 'bot')).toEqual({ kind: 'command', name: 'new', args: '' })
    expect(parseCommand('/new@other', 'bot')).toBeNull()
  })
  it('a command without arguments has empty args', () => expect(parseCommand('/done')).toEqual({ kind: 'command', name: 'done', args: '' }))
})

describe('parseAddArgument', () => {
  it('takes the first word only', () => {
    expect(parseAddArgument('P-12 and more')).toBe('P-12')
    expect(parseAddArgument('  P-12\tx')).toBe('P-12')
    expect(parseAddArgument('')).toBeNull()
    expect(parseAddArgument('-bad')).toBeNull()
  })
})

describe('submission keys', () => {
  it('names the refused input', () => {
    expect(() => albumKey({ chatId: 'abc', mediaGroupId: 'g1' })).toThrow('chatId must be an integer')
    expect(() => albumKey({ chatId: '12x', mediaGroupId: 'g1' })).toThrow(RangeError)
    expect(() => albumKey({ chatId: 'x12', mediaGroupId: 'g1' })).toThrow(RangeError)
    expect(() => albumKey({ chatId: 1, mediaGroupId: 'bad id' } as never)).toThrow('mediaGroupId has an unexpected format')
    expect(albumKey({ chatId: -100123n, mediaGroupId: 'g_1-A' })).toBe('album:-100123:g_1-A')
    expect(albumKey({ chatId: '5'.repeat(20), mediaGroupId: 'g' })).toBe(`album:${'5'.repeat(20)}:g`)
    expect(() => albumKey({ chatId: '5'.repeat(21), mediaGroupId: 'g' })).toThrow(RangeError)
  })
  it('requires a whole uuid-shaped submission id', () => {
    expect(finalisationKey({ submissionId: SUBMISSION.toUpperCase(), chatId: 1n })).toBe(`tg:submission:${SUBMISSION}`)
    expect(() => finalisationKey({ submissionId: 'x'.repeat(35), chatId: 1n })).toThrow('submissionId must be a uuid')
    expect(() => finalisationKey({ submissionId: `${SUBMISSION}0`, chatId: 1n })).toThrow(RangeError)
    expect(() => finalisationKey({ submissionId: `0${SUBMISSION}`, chatId: 1n })).toThrow(RangeError)
  })
})

describe('normaliseCaptureTimings', () => {
  it('rounds numbers, clamps them and falls back for anything that is not a finite number', () => {
    expect(normaliseCaptureTimings({ quietMs: 2000.6 }).quietMs).toBe(2001)
    expect(normaliseCaptureTimings({ quietMs: 1 }).quietMs).toBe(1000)
    expect(normaliseCaptureTimings({ quietMs: 9e9 }).quietMs).toBe(600_000)
    expect(normaliseCaptureTimings({ quietMs: Number.NaN, sessionMs: Number.POSITIVE_INFINITY, titleReplyMs: '5', lateCommandMs: null })).toEqual({
      quietMs: 4000, sessionMs: 300_000, titleReplyMs: 1_800_000, lateCommandMs: 600_000,
    })
  })
  it('treats a non-object as no settings', () => {
    for (const v of [null, undefined, 5, 'x', true]) expect(normaliseCaptureTimings(v).quietMs).toBe(4000)
    expect(normaliseCaptureTimings([4000, 5]).quietMs).toBe(4000)
  })
})
