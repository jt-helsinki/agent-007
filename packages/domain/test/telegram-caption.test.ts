import { describe, expect, it } from 'vitest'
import { CAPTION_LIMITS, cleanText, parseAddArgument, parseCaption, parseCommand, truncateGraphemes } from '../src/index.ts'

describe('parseCaption', () => {
  const cases: [string, string | null | undefined, Partial<ReturnType<typeof parseCaption>>][] = [
    ['plain title', 'Brass candle holder', { title: 'Brass candle holder', notes: null, price: null }],
    ['trims and squashes whitespace', '   Brass   candle\tholder  ', { title: 'Brass candle holder' }],
    ['null, undefined and blank', null, { title: null }],
    ['blank only', '  \n \n ', { title: null }],
    ['title with a colon that is no known key', 'Lamp: brass, 1950s', { title: 'Lamp: brass, 1950s' }],
    ['all documented fields', 'Brass candle holder\nPrice: 12.50\nCost: 3,20 EUR\nCondition: Good\nLocation: Shelf A2\nNotes: small dent', {
      title: 'Brass candle holder', price: { amount: '12.50', currency: null }, cost: { amount: '3.20', currency: 'EUR' }, condition: 'Good', location: 'Shelf A2', notes: 'small dent',
    }],
    ['keys are case-insensitive and may have a full-width colon', 'Vase\nPRICE：€9.99\ncondition: new', { price: { amount: '9.99', currency: 'EUR' }, condition: 'new' }],
    ['symbol after the amount', 'Vase\nPrice: 10 €', { price: { amount: '10', currency: 'EUR' } }],
    ['code before the amount', 'Vase\nPrice: usd 10.5', { price: { amount: '10.5', currency: 'USD' } }],
    ['quantity and its alias', 'Mugs\nQty: 4', { quantity: 4 }],
    ['unknown lines are kept as notes after the Notes value', 'Vase\nSigned by maker\nNotes: chip\nFrom grandma', { notes: 'chip\nSigned by maker\nFrom grandma' }],
    ['no title when the first line is a key line', 'Price: 5\nVase', { title: null, price: { amount: '5', currency: null }, notes: 'Vase' }],
    ['invalid price is kept as a note and warned', 'Vase\nPrice: cheap', { price: null, notes: 'Price: cheap', warnings: ['invalid_price'] }],
    ['conflicting currencies are refused', 'Vase\nPrice: €5 USD', { price: null, warnings: ['invalid_price'] }],
    ['a repeated key goes to notes, the first wins', 'Vase\nPrice: 5\nPrice: 6', { price: { amount: '5', currency: null }, notes: 'Price: 6', warnings: ['duplicate_field'] }],
    ['quantity out of range', 'Vase\nQuantity: 0\n', { quantity: null, warnings: ['invalid_quantity'] }],
    ['quantity above the cap', `Vase\nQuantity: ${CAPTION_LIMITS.quantityMax + 1}`, { quantity: null }],
    ['CRLF line endings', 'Vase\r\nPrice: 5\r\nNotes: ok', { title: 'Vase', notes: 'ok' }],
  ]
  it.each(cases)('%s', (_name, input, expected) => {
    expect(parseCaption(input)).toMatchObject(expected)
  })

  it('is deterministic and never throws on arbitrary text', () => {
    const samples = ['', '\u0000\u0001', '‮evil', ':::', 'Price:', '/done', '😀'.repeat(500), 'Price: ' + '9'.repeat(50)]
    for (const s of samples) expect(parseCaption(s)).toEqual(parseCaption(s))
  })

  it('removes control and bidi characters and normalises to NFC', () => {
    expect(cleanText('a\u0000b‮c​d')).toBe('abcd')
    expect(parseCaption('Café').title).toBe('Café')
  })

  it('caps the title on a user-perceived character boundary, never inside a surrogate pair or combining mark', () => {
    const emoji = '😀'.repeat(CAPTION_LIMITS.title + 5)
    const parsed = parseCaption(emoji)
    expect(Array.from(parsed.title!).length).toBe(CAPTION_LIMITS.title)
    expect(parsed.warnings).toContain('title_truncated')
    const combining = 'é'.repeat(CAPTION_LIMITS.title + 1).normalize('NFD')
    const cut = truncateGraphemes(combining, 3)
    expect(cut.truncated).toBe(true)
    expect(cut.text).toBe('ééé')
  })

  it('caps notes, fields and absurd input', () => {
    const notes = parseCaption(`T\nNotes: ${'x'.repeat(CAPTION_LIMITS.notes + 10)}`)
    expect(notes.notes!.length).toBe(CAPTION_LIMITS.notes)
    expect(notes.warnings).toContain('notes_truncated')
    expect(parseCaption(`T\nLocation: ${'y'.repeat(300)}`).location!.length).toBe(CAPTION_LIMITS.location)
    expect(parseCaption('a'.repeat(CAPTION_LIMITS.input * 3)).warnings).toContain('input_truncated')
  })

  it('does not hang on pathological input (linear time)', () => {
    const started = performance.now()
    parseCaption(`${'Price:'.repeat(2000)}\n` + ' '.repeat(4000))
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('parseCommand', () => {
  const cases: [string, string | null | undefined, string | undefined, unknown][] = [
    ['done', '/done', undefined, { kind: 'command', name: 'done', args: '' }],
    ['upper case', '/DONE', undefined, { kind: 'command', name: 'done', args: '' }],
    ['bot suffix', '/done@MyShopBot', undefined, { kind: 'command', name: 'done', args: '' }],
    ['bot suffix matches (case-insensitive, with @)', '/cancel@myshopbot', '@MyShopBot', { kind: 'command', name: 'cancel', args: '' }],
    ['bot suffix for another bot', '/done@OtherBot', 'MyShopBot', null],
    ['leading and trailing space', '  /new  ', undefined, { kind: 'command', name: 'new', args: '' }],
    ['new with a title', '/new Brass candle holder\nPrice: 12', undefined, { kind: 'command', name: 'new', args: 'Brass candle holder\nPrice: 12' }],
    ['end is an alias command', '/END', undefined, { kind: 'command', name: 'end', args: '' }],
    ['end addressed to another bot', '/end@other_bot', 'my_bot', null],
    ['arguments', '/add P-12 extra', undefined, { kind: 'command', name: 'add', args: 'P-12 extra' }],
    ['unknown command', '/search lamp', undefined, { kind: 'unknown_command' }],
    ['not a command: plain text', 'done', undefined, null],
    ['not a command: slash in the middle', 'see /done', undefined, null],
    ['not a command: just a slash', '/', undefined, null],
    ['not a command: path-like', '/etc/passwd', undefined, null],
    ['null', null, undefined, null],
    ['undefined', undefined, undefined, null],
    ['help', '/help', undefined, { kind: 'command', name: 'help', args: '' }],
  ]
  it.each(cases)('%s', (_name, text, bot, expected) => {
    expect(parseCommand(text, bot)).toEqual(expected)
  })

  it('parses the /add argument as a SKU', () => {
    expect(parseAddArgument('P-12')).toBe('P-12')
    expect(parseAddArgument('  P-12 more')).toBe('P-12')
    expect(parseAddArgument('')).toBeNull()
    expect(parseAddArgument("P-1'; drop table")).toBeNull()
    expect(parseAddArgument('x'.repeat(65))).toBeNull()
  })
})
