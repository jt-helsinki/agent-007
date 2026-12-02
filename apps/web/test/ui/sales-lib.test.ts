import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ADJUSTMENT_KINDS, COMPLETENESS, CONFLICT_RESOLUTION_KINDS, FINANCIAL_ENTRY_TYPES, FULFILMENT_STATES, INTENT_STATUSES, LISTING_DESIRED_STATES, LISTING_OBSERVED_STATES, LISTING_OPERATION_STATES, MOVEMENT_REASONS,
  PAYMENT_STATES, CANCELLATION_STATES, RESTOCK_REASONS, COMMAND_BLOCK_CODES, QUANTITY_BLOCK_CODES,
} from '@marketplace/domain'
import { MANUAL_SALE_SOURCE_VALUES } from '../../src/server/sales-schemas'
import {
  AUDIT_ACTION_LABEL, CANCELLATION_DISPLAY, COMPLETENESS_LABEL, CONFLICT_DISPLAY, DELIST_DECISION_TEXT, DESIRED_STATE_LABEL, FIGURE_NOTE, FINANCE_TYPE_LABEL, FINANCE_SOURCE_LABEL, FULFILMENT_DISPLAY, HELD_BACK_TEXT,
  INTENT_SENTENCE, MATCH_DISPLAY, MOVEMENT_LABEL, OBSERVED_STATE_LABEL, OPERATION_STATE_LABEL, OPERATION_TYPE_LABEL, PAYMENT_DISPLAY, RESOLUTION_KIND_LABEL, RESTOCK_REASON_LABEL, SALES_ERRORS, SALE_SOURCE_LABEL,
  STOCK_OUTCOME_TEXT, SYNC_DISPLAY, auditActionLabel, cancellationDisplay, completenessLabel, conflictDisplay, delistDecisionText, delistDecisionTone, desiredStateLabel, figureNote, financeSourceLabel, financeTypeLabel,
  fulfilmentDisplay, heldBackText, intentSentence, matchDisplay, movementLabel, observedStateLabel, operationStateLabel, operationTypeLabel, paymentDisplay, removalCodeText, resolutionKindLabel, restockReasonLabel,
  salesErrorText, stockOutcomeText, syncDisplay, UNMATCHED_EXPLANATION,
} from '../../src/lib/sales-messages'
import {
  compactSalesSearch, figureText, figureView, localDateTimeToIso, newIdempotencyKey, noteError, parseAmount, parseUnits, safeExternalUrl, salesSearchSchema, searchToConflictsInput, searchToSalesInput, withSalesFilters,
} from '../../src/lib/sales'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const dto = read('../../src/server/sales-dto.ts')
const salesWrite = read('../../../../packages/db/src/sales-write.ts')
const salesDb = read('../../../../packages/db/src/sales.ts')
const doc = read('../../../../docs/ui-data-contract.md')
const domainOps = read('../../../../packages/domain/src/sales-ops.ts')

/** The string literals of the first union found after `anchor` in `source`, e.g. `'a' | 'b' | 'c'`. */
function union(source: string, anchor: RegExp): string[] {
  const m = anchor.exec(source)
  if (!m) throw new Error(`anchor not found: ${anchor}`)
  const rest = source.slice(m.index + m[0].length)
  const run = /^(?:\s*\|?\s*'[a-z_.]+')+/.exec(rest)
  if (!run) throw new Error(`no union after ${anchor}`)
  return [...run[0].matchAll(/'([a-z_.]+)'/g)].map((x) => x[1]!)
}
const covers = (table: Record<string, unknown>, codes: readonly string[]) => expect(codes.filter((c) => !Object.hasOwn(table, c))).toEqual([])

describe('every DTO code has a sentence', () => {
  it('order states from the domain lists', () => {
    covers(PAYMENT_DISPLAY, PAYMENT_STATES)
    covers(CANCELLATION_DISPLAY, CANCELLATION_STATES)
    covers(FULFILMENT_DISPLAY, FULFILMENT_STATES)
  })
  it('match, conflict and sync states parsed from sales-dto.ts', () => {
    covers(MATCH_DISPLAY, union(dto, /match: /))
    covers(CONFLICT_DISPLAY, union(dto, /conflict: \{ id: string \| null; status: /))
    covers(SYNC_DISPLAY, union(dto, /syncState: /))
    expect(union(dto, /match: /)).toEqual(['matched', 'unmatched'])
  })
  it('figure statuses parsed from the domain', () => {
    covers(FIGURE_NOTE, union(domainOps, /export type FigureStatus = /))
  })
  it('finance, completeness, movement, listing and intent states', () => {
    covers(FINANCE_TYPE_LABEL, FINANCIAL_ENTRY_TYPES)
    covers(COMPLETENESS_LABEL, COMPLETENESS)
    covers(MOVEMENT_LABEL, MOVEMENT_REASONS)
    covers(OPERATION_STATE_LABEL, LISTING_OPERATION_STATES)
    covers(DESIRED_STATE_LABEL, LISTING_DESIRED_STATES)
    covers(OBSERVED_STATE_LABEL, LISTING_OBSERVED_STATES)
    covers(INTENT_SENTENCE, INTENT_STATUSES)
    covers(OPERATION_TYPE_LABEL, ['listing.delist', 'listing.sync_quantity'])
    covers(FINANCE_SOURCE_LABEL, ['orders.poll', 'manual'])
  })
  it('restock, resolution, source and decision codes', () => {
    covers(RESTOCK_REASON_LABEL, RESTOCK_REASONS)
    covers(RESOLUTION_KIND_LABEL, CONFLICT_RESOLUTION_KINDS)
    covers(SALE_SOURCE_LABEL, MANUAL_SALE_SOURCE_VALUES)
    covers(HELD_BACK_TEXT, union(dto, /statusHeldBack: /))
    covers(STOCK_OUTCOME_TEXT, union(dto, /outcome: /))
    covers(DELIST_DECISION_TEXT, ['would_queue', 'already_requested', 'refused', 'queued'])
    expect(doc).toContain('`would_queue | already_requested | refused`')
    expect(ADJUSTMENT_KINDS.length).toBe(4)
  })
  it('every error and refusal code of the sales functions', () => {
    const errors = union(salesWrite, /export type SalesErrorCode =/)
    expect(errors.length).toBeGreaterThanOrEqual(8)
    covers(SALES_ERRORS, errors)
    covers(SALES_ERRORS, union(dto, /ok: false; code: /))
    covers(SALES_ERRORS, ['restock_not_approved', 'nothing_to_restock', 'exceeds_restockable', 'unmatched', 'version_conflict', 'already_resolved'])
    // the contract doc lists the same codes
    for (const code of errors) expect(doc).toContain(`\`${code}\``)
  })
  it('every removal block code has its own sentence, not the generic one', () => {
    const generic = removalCodeText('zzz_not_a_code')
    for (const code of [...COMMAND_BLOCK_CODES, ...QUANTITY_BLOCK_CODES]) expect(removalCodeText(code), code).not.toBe(generic)
  })
  it('every audit action the sales code writes has a label', () => {
    const actions = [...(salesWrite + salesDb).matchAll(/action: '([a-z_.]+)'/g)].map((m) => m[1]!).filter((a) => !a.startsWith('listing.'))
    expect(actions.length).toBeGreaterThan(4)
    covers(AUDIT_ACTION_LABEL, actions)
  })
})

describe('unknown values fall back to a warning, never a throw or a raw code', () => {
  const inherited = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'zzz_new_state']
  it.each(inherited)('%s', (value) => {
    for (const fn of [paymentDisplay, cancellationDisplay, fulfilmentDisplay, matchDisplay, conflictDisplay, syncDisplay]) {
      const d = fn(value)
      expect(d.tone).toBe('warning')
      expect(d.label).toMatch(/not confirmed/)
      expect(d.label).not.toContain(value)
    }
    expect(figureNote(value)).toBe('Not confirmed')
    expect(financeTypeLabel(value)).toBe('Another finance entry')
    expect(financeSourceLabel(value)).toBe('Another source')
    expect(completenessLabel(value)).toBe('Not confirmed')
    expect(movementLabel(value)).toBe('Another stock movement')
    expect(operationStateLabel(value)).toBe('Not confirmed')
    expect(desiredStateLabel(value)).toBe('Not confirmed')
    expect(observedStateLabel(value)).toBe('Not confirmed')
    expect(operationTypeLabel(value)).toBe('Another operation')
    expect(intentSentence(value)).toBe('Not confirmed')
    expect(heldBackText(value)).toMatch(/does not recognise/)
    expect(restockReasonLabel(value)).toBe('Another reason')
    expect(resolutionKindLabel(value)).toMatch(/not recorded/)
    expect(auditActionLabel(value)).toBe('Another recorded change')
    expect(salesErrorText(value)).toBeUndefined()
    expect(removalCodeText(value)).not.toContain(value)
    expect(delistDecisionText(value)).toBe('Not confirmed')
    expect(delistDecisionTone(value)).toBe('warning')
    expect(stockOutcomeText(value)).toMatch(/not confirmed/)
  })
  it('an unmatched sale is explained in words', () => {
    expect(matchDisplay('unmatched').note).toBe(UNMATCHED_EXPLANATION)
    expect(UNMATCHED_EXPLANATION).toBe('No local listing matched; no stock taken.')
  })
})

describe('figures', () => {
  const eur = (minor: string) => ({ minor, currency: 'EUR' as const })
  it('unknown is words, never 0 or blank; incomplete and estimated say so; amounts are exact', () => {
    expect(figureView({ status: 'unknown', amount: null }).text).toBe('Unknown')
    expect(figureText({ status: 'unknown', amount: null })).toBe('Unknown')
    expect(figureView({ status: 'incomplete', amount: eur('0') }, 'en').note).toMatch(/Incomplete/)
    expect(figureText({ status: 'estimated', amount: eur('1250') }, 'en')).toBe('€12.50 (estimated)')
    expect(figureText({ status: 'known', amount: eur('-250') }, 'en')).toBe('-€2.50')
    // no float rounding of a large amount
    expect(figureText({ status: 'known', amount: eur('9007199254740993') }, 'en')).toBe('€90,071,992,547,409.93')
    expect(figureView({ status: 'from_the_future' as never, amount: null }).unknown).toBe(true)
  })
})

describe('forms and search state', () => {
  it('parses exact amounts and explains what is wrong', () => {
    expect(parseAmount('12.50', 'EUR')).toEqual({ ok: true, money: { minor: '1250', currency: 'EUR' } })
    expect(parseAmount('-1.5', 'EUR', { allowNegative: true })).toEqual({ ok: true, money: { minor: '-150', currency: 'EUR' } })
    expect(parseAmount('500', 'JPY')).toEqual({ ok: true, money: { minor: '500', currency: 'JPY' } })
    expect(parseAmount('1e3', 'EUR')).toMatchObject({ ok: false })
    expect(parseAmount('1.234', 'EUR')).toMatchObject({ ok: false, error: expect.stringMatching(/decimal places/) })
    expect(parseAmount('-1', 'EUR')).toMatchObject({ ok: false, error: expect.stringMatching(/cannot be negative/) })
    expect(parseAmount('', 'EUR')).toEqual({ ok: false, error: 'Enter an amount.' })
  })
  it('notes, units and dates', () => {
    expect(noteError('ab', 'reason')).toMatch(/at least 3/)
    expect(noteError('abc', 'reason')).toBeUndefined()
    expect(parseUnits('3', 10)).toBe(3)
    expect(parseUnits('0', 10)).toBeNull()
    expect(parseUnits('11', 10)).toBeNull()
    expect(parseUnits('1.5', 10)).toBeNull()
    expect(localDateTimeToIso('2026-11-20T10:30')).toMatch(/^2026-11-20T\d\d:30:00\.000Z$/)
    expect(localDateTimeToIso('yesterday')).toBeNull()
  })
  it('idempotency keys match the server pattern and differ', () => {
    const a = newIdempotencyKey()
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    expect(newIdempotencyKey()).not.toBe(a)
  })
  it('only plain http(s) addresses are links', () => {
    expect(safeExternalUrl('https://market.example/item/1')).toBe('https://market.example/item/1')
    expect(safeExternalUrl('http://market.example/x')).toBe('http://market.example/x')
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://x', '//x.example', 'not a url', '', null, undefined]) expect(safeExternalUrl(bad as never)).toBeNull()
  })
  it('the search schema ignores bad URL values and the list input is the exact server shape', () => {
    expect(salesSearchSchema.parse({ tab: 'nope', payment: 'x', page: '0', from: 'yesterday' })).toEqual({})
    expect(salesSearchSchema.parse({ tab: 'conflicts', payment: 'paid', page: '3', provider: 'alpha', cview: 'closed' })).toEqual({ tab: 'conflicts', payment: 'paid', page: 3, provider: 'alpha', cview: 'closed' })
    expect(searchToSalesInput({})).toEqual({ page: 1, pageSize: 25, sort: 'ordered', direction: 'desc' })
    expect(searchToSalesInput({ q: 'HM', account: 'a', payment: 'paid', fulfilment: 'shipped', match: 'unmatched', conflict: 'open', sort: 'sku', dir: 'asc' })).toMatchObject({ search: 'HM', accountIds: ['a'], paymentStates: ['paid'], fulfilmentStates: ['shipped'], match: 'unmatched', conflict: 'open', sort: 'sku', direction: 'asc' })
    expect(searchToConflictsInput({})).toEqual({ page: 1, pageSize: 25, status: 'open' })
    expect(searchToConflictsInput({ cview: 'all', cpage: 2 })).toEqual({ page: 2, pageSize: 25 })
    expect(compactSalesSearch({ tab: 'orders', page: 1, sort: 'ordered', dir: 'desc' })).toEqual({})
    expect(withSalesFilters({ page: 4, q: 'a' }, { payment: 'paid' })).toEqual({ q: 'a', payment: 'paid' })
  })
})
