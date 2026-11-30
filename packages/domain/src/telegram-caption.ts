// Telegram caption parser (task C02, docs/architecture.md section 8, docs/product-design.md section 5). Pure and deterministic: no
// I/O, no clock, no AI. Contract: the first non-empty line is the TITLE unless it is a recognised `Key: value` line; recognised keys
// (case-insensitive) are Price, Cost, Condition, Location, Quantity (alias Qty) and Notes; every other line, every repeat of a key
// and every unparseable value is kept as a NOTE (nothing the seller typed is dropped). Captions are untrusted: control and bidi
// characters are removed, text is NFC-normalised, lengths are capped on user-perceived character boundaries.
//
// Money is NOT converted here (no currency policy in a parser): `price` and `cost` carry a plain decimal string plus an optional
// currency code written by the sender; the caller turns them into `Money` with the workspace default currency.

export const CAPTION_LIMITS = {
  /** Input is cut here before anything else (Telegram allows 1024 for a caption and 4096 for a text). */
  input: 4096,
  title: 200,
  notes: 2000,
  condition: 100,
  location: 100,
  quantityMax: 1000,
} as const

export type ParsedAmount = { readonly amount: string; readonly currency: string | null }

export type CaptionWarning =
  | 'input_truncated' | 'title_truncated' | 'notes_truncated' | 'invalid_price' | 'invalid_cost' | 'invalid_quantity'
  | 'duplicate_field' | 'field_truncated'

export type ParsedCaption = {
  readonly title: string | null
  readonly price: ParsedAmount | null
  readonly cost: ParsedAmount | null
  readonly condition: string | null
  readonly location: string | null
  /** Integer 1..quantityMax, or null when absent or invalid. */
  readonly quantity: number | null
  readonly notes: string | null
  readonly warnings: readonly CaptionWarning[]
}

type Key = 'price' | 'cost' | 'condition' | 'location' | 'quantity' | 'notes'
const KEYS: Readonly<Record<string, Key>> = {
  price: 'price', cost: 'cost', condition: 'condition', location: 'location', quantity: 'quantity', qty: 'quantity', notes: 'notes', note: 'notes',
}

// C0 and C1 controls (newline and tab are handled before), zero-width, bidi embedding/override/isolate marks, BOM.
const STRIP = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤⁦-⁩﻿]/g
const KEY_LINE = /^\s*([\p{L}]{2,12})\s*[:：]\s*(.*)$/u
const AMOUNT = /^(?:([A-Za-z]{3})\s*)?([€$£¥])?\s*(\d{1,12}(?:[.,]\d{1,3})?)\s*([€$£¥])?\s*([A-Za-z]{3})?$/
const SYMBOL_CURRENCY: Readonly<Record<string, string>> = { '€': 'EUR', '$': 'USD', '£': 'GBP', '¥': 'JPY' }

// Stryker disable next-line ObjectLiteral: 'grapheme' is the default granularity of Intl.Segmenter, so an empty options object behaves the same
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })

/** Cuts to at most `max` user-perceived characters (never inside a surrogate pair or a combining sequence). */
export function truncateGraphemes(text: string, max: number): { readonly text: string; readonly truncated: boolean } {
  // Stryker disable next-line ConditionalExpression,EqualityOperator: fast path only: the loop below returns the same result for text that fits
  if (text.length <= max) return { text, truncated: false }
  let out = ''
  let count = 0
  for (const { segment } of segmenter.segment(text)) {
    if (count === max) return { text: out, truncated: true }
    out += segment
    count++
  }
  return { text: out, truncated: false }
}

/** Removes control and bidi characters, normalises to NFC and CRLF/CR to LF. Does not trim. */
export function cleanText(input: string): string {
  return input.normalize('NFC').replace(/\r\n?/g, '\n').replace(STRIP, '')
}

// Stryker disable next-line MethodExpression: every caller passes a line already trimmed by the line split and KEY_LINE's leading \s*, so the final trim() never changes anything
const squash = (s: string): string => s.replace(/[ \t ]+/g, ' ').trim()

function parseAmount(value: string): ParsedAmount | null {
  const match = AMOUNT.exec(squash(value))
  if (!match) return null
  const [, codeBefore, symbolBefore, digits, symbolAfter, codeAfter] = match
  const currencies = [codeBefore, codeAfter].filter(Boolean).map((c) => c!.toUpperCase())
  const symbols = [symbolBefore, symbolAfter].filter(Boolean).map((s) => SYMBOL_CURRENCY[s!]!)
  const all = [...currencies, ...symbols]
  if (new Set(all).size > 1) return null
  // "12,50" and "12.50" are decimals. There are no thousands separators: "1,234" is read as 1.234 and `parseMoney` then refuses it
  // for a two-decimal currency (the caller keeps the line as a note).
  return { amount: digits!.replace(',', '.'), currency: all[0] ?? null }
}

/** Never throws. An empty or whitespace-only caption gives a result with `title: null`. */
export function parseCaption(input: string | null | undefined): ParsedCaption {
  const warnings: CaptionWarning[] = []
  const warn = (w: CaptionWarning) => {
    if (!warnings.includes(w)) warnings.push(w)
  }
  let raw = typeof input === 'string' ? input : ''
  if (raw.length > CAPTION_LIMITS.input) {
    raw = raw.slice(0, CAPTION_LIMITS.input)
    warn('input_truncated')
  }
  const lines = cleanText(raw).split('\n').map((l) => l.trim()).filter((l) => l.length > 0)

  let title: string | null = null
  let price: ParsedAmount | null = null
  let cost: ParsedAmount | null = null
  let condition: string | null = null
  let location: string | null = null
  let quantity: number | null = null
  let noteValue: string | null = null
  const notes: string[] = []
  const seen = new Set<Key>()

  const field = (value: string, max: number): string | null => {
    const squashed = squash(value)
    if (!squashed) return null
    const cut = truncateGraphemes(squashed, max)
    if (cut.truncated) warn('field_truncated')
    return cut.text
  }

  lines.forEach((line, index) => {
    const m = KEY_LINE.exec(line)
    const key = m ? KEYS[m[1]!.toLowerCase()] : undefined
    if (!m || !key) {
      if (index === 0) title = squash(line)
      else notes.push(squash(line))
      return
    }
    if (seen.has(key)) {
      warn('duplicate_field')
      notes.push(squash(line))
      return
    }
    const value = m[2]!
    switch (key) {
      case 'price':
      case 'cost': {
        const parsed = parseAmount(value)
        if (!parsed) {
          warn(key === 'price' ? 'invalid_price' : 'invalid_cost')
          notes.push(squash(line))
          return
        }
        if (key === 'price') price = parsed
        else cost = parsed
        break
      }
      case 'quantity': {
        const n = /^\d{1,6}$/.test(squash(value)) ? Number(squash(value)) : 0
        if (n < 1 || n > CAPTION_LIMITS.quantityMax) {
          warn('invalid_quantity')
          notes.push(squash(line))
          return
        }
        quantity = n
        break
      }
      case 'condition': condition = field(value, CAPTION_LIMITS.condition); break
      case 'location': location = field(value, CAPTION_LIMITS.location); break
      case 'notes': noteValue = squash(value) || null; break
    }
    seen.add(key)
  })

  let finalTitle: string | null = null
  if (title) {
    const cut = truncateGraphemes(title, CAPTION_LIMITS.title)
    if (cut.truncated) warn('title_truncated')
    finalTitle = cut.text
  }
  // Stryker disable next-line MethodExpression: noteValue is only added when non-empty and notes entries are trimmed non-empty lines, so filter(Boolean) removes nothing
  const noteParts = [...(noteValue ? [noteValue] : []), ...notes].filter(Boolean)
  let finalNotes: string | null = null
  if (noteParts.length > 0) {
    const cut = truncateGraphemes(noteParts.join('\n'), CAPTION_LIMITS.notes)
    if (cut.truncated) warn('notes_truncated')
    finalNotes = cut.text
  }
  return { title: finalTitle, price, cost, condition, location, quantity, notes: finalNotes, warnings }
}
