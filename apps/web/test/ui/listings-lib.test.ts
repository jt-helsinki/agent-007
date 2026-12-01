import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ACTION_REASON_CODES, CELL_ACTIONS, CELL_STATES, COMMAND_BLOCK_CODES, INTENT_STATUSES, LISTING_COMMANDS, VALIDATION_ISSUE_CODES } from '@marketplace/domain'
import {
  APPROVAL_LABEL, STATE_DISPLAY, ACTION_LABEL, buildOverridePatch, changedDraftFields, compactListingsSearch, conflictingFields, draftFromChannel, inlineActions, listingsSearchSchema, newBatchId,
  overrideToText, reapplyDraft, resetField, searchToFlatInput, searchToMatrixInput, selectionByAccount, toggleTarget, withListingFilters, withListingsPage, clearListingFilters,
} from '../../src/lib/listings'
import {
  COMMAND_LABEL, DECISION_LABEL, ERROR_CODES, INTENT_STATUS_LABEL, OVERRIDE_ISSUES, REASON_CODES, STRUCTURAL_REASONS, errorText, hasIssueText, hasReasonText, issueText, reasonText,
} from '../../src/lib/listing-messages'
import { messageForCode } from '../../src/lib/messages'
import { activeCell, cell, channelDto, unpreparedCell } from './listing-fixtures'

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

describe('state display: every state code has a label, an icon and a colour', () => {
  it('covers exactly the domain states', () => {
    expect(Object.keys(STATE_DISPLAY).sort()).toEqual([...CELL_STATES].sort())
    for (const state of CELL_STATES) {
      const d = STATE_DISPLAY[state]
      expect(d.label.length).toBeGreaterThan(2)
      expect(d.icon).toBeTruthy()
      expect(['gray', 'brand', 'success', 'warning', 'error']).toContain(d.tone)
    }
    expect(new Set(CELL_STATES.map((s) => STATE_DISPLAY[s].label)).size).toBe(CELL_STATES.length)
  })
  it('unknown is never styled as inactive or safe', () => {
    const unknown = STATE_DISPLAY.unknown
    expect(unknown.tone).toBe('warning')
    expect(unknown.note).toMatch(/may still be live/)
    for (const quiet of ['not_listed', 'delisted', 'draft'] as const) expect(STATE_DISPLAY[quiet].tone).toBe('gray')
    expect(STATE_DISPLAY.failed.tone).toBe('error')
  })
  it('approval statuses and actions are all labelled', () => {
    expect(Object.keys(APPROVAL_LABEL).sort()).toEqual(['none', 'not_approved', 'stale', 'valid'])
    for (const a of CELL_ACTIONS) expect(ACTION_LABEL[a]).toBeTruthy()
    for (const c of LISTING_COMMANDS) expect(COMMAND_LABEL[c]).toBeTruthy()
  })
})

describe('code to sentence maps cover every code the DTOs can carry (a new code without a sentence fails here)', () => {
  it('command block and action reason codes', () => {
    for (const code of [...COMMAND_BLOCK_CODES, ...ACTION_REASON_CODES]) {
      expect(hasReasonText(code), code).toBe(true)
      expect(reasonText(code, ['category'])).not.toBe('This is not possible right now.')
    }
    expect(REASON_CODES.length).toBe(COMMAND_BLOCK_CODES.length + ACTION_REASON_CODES.length)
    expect(reasonText('missing_channel_fields', ['category', 'condition'])).toBe('These fields are blank: category, condition. Fill them in the channel panel.')
    for (const s of STRUCTURAL_REASONS) expect(REASON_CODES).toContain(s)
  })
  it('validation issue codes', () => {
    for (const code of VALIDATION_ISSUE_CODES) {
      expect(hasIssueText(code), code).toBe(true)
      expect(issueText({ code, field: 'category', severity: 'error', phase: 'content', limit: 80 })).toMatch(/\w/)
    }
    expect(issueText({ code: 'title_too_long', field: 'title', severity: 'error', phase: 'content', limit: 80 })).toContain('80')
  })
  it('adapter error codes (parsed from packages/integrations), worker outcome codes (parsed from apps/worker) and the database fallback', () => {
    const adapter = /ADAPTER_ERROR_CODES = \[([^\]]+)\]/.exec(read('../../../../packages/integrations/src/errors.ts'))![1]!.match(/'([a-z_]+)'/g)!.map((s) => s.slice(1, -1))
    expect(adapter.length).toBeGreaterThanOrEqual(11)
    const dir = fileURLToPath(new URL('../../../worker/src/listings/', import.meta.url))
    const worker = new Set<string>()
    for (const f of readdirSync(dir)) for (const m of read(`../../../worker/src/listings/${f}`).matchAll(/\bcode: '([a-z][a-z_]+)'/g)) worker.add(m[1]!)
    expect(worker.size).toBeGreaterThan(5)
    for (const code of [...adapter, ...worker, 'unknown_error']) {
      expect(errorText(code), code).not.toBe(errorText('zzz_unmapped_code'))
    }
    for (const code of ERROR_CODES) expect(errorText(code)).toMatch(/\w/)
  })
  it('an unrecognised code never shows its raw value', () => {
    expect(errorText('boom_internal_detail_42')).not.toContain('boom')
    expect(errorText('<img onerror=x>')).not.toContain('<img')
    expect(errorText(null)).toMatch(/does not recognise/)
    expect(errorText('constructor')).toMatch(/does not recognise/)
    expect(reasonText('__proto__')).toBe('This is not possible right now.')
  })
  it('override issues, intent statuses and decisions', () => {
    const issues = /OverrideIssueCode = ([^\n]+)/.exec(read('../../../../packages/domain/src/channel-fields.ts'))![1]!.match(/'([a-z_]+)'/g)!.map((s) => s.slice(1, -1))
    expect(Object.keys(OVERRIDE_ISSUES).sort()).toEqual([...issues].sort())
    expect(Object.keys(INTENT_STATUS_LABEL).sort()).toEqual([...INTENT_STATUSES].sort())
    expect(Object.keys(DECISION_LABEL).sort()).toEqual(['already_requested', 'queued', 'refused', 'would_queue'])
    expect(INTENT_STATUS_LABEL.uncertain!.label).toMatch(/Checking/)
    expect(INTENT_STATUS_LABEL.uncertain!.settled).toBe(false)
  })
  it('the generic server codes the listing functions throw have public messages', () => {
    expect(messageForCode('invalid_input')).not.toBe('Something went wrong. Try again.')
    expect(messageForCode('not_found')).not.toBe('Something went wrong. Try again.')
  })
})

describe('inline actions: allowed ones, and blocked ones the owner can act on, with the reason', () => {
  it('hides structural non-applicability and keeps actionable blocks', () => {
    const c = cell(1, 1, 'active', { actions: [
      { action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'validate', allowed: true, reasons: [] },
      { action: 'approve', allowed: true, reasons: [] },
      { action: 'publish', allowed: false, reasons: ['approval_stale'] }, { action: 'update', allowed: false, reasons: ['missing_channel_fields'], fields: ['category'] },
      { action: 'delist', allowed: true, reasons: [] }, { action: 'retry', allowed: false, reasons: ['nothing_failed'] }, { action: 'open', allowed: false, reasons: ['no_external_url'] },
    ] })
    const { allowed, blocked } = inlineActions(c)
    expect(allowed.map((a) => a.action)).toEqual(['approve', 'delist'])
    expect(blocked.map((a) => a.action)).toEqual(['publish', 'update'])
    expect(blocked[0]!.sentence).toMatch(/out of date/)
    expect(blocked[1]!.sentence).toContain('category')
  })
  it('a never prepared cell offers only Prepare', () => {
    const { allowed, blocked } = inlineActions(unpreparedCell(1, 1))
    expect(allowed.map((a) => a.action)).toEqual(['prepare'])
    expect(blocked).toEqual([])
  })
  it('keeps the server order', () => {
    const { allowed } = inlineActions(activeCell(1, 1))
    expect(allowed.map((a) => a.action)).toEqual(['delist', 'open'])
  })
})

describe('URL search state', () => {
  it('parses, drops junk and maps to the server inputs', () => {
    const s = listingsSearchSchema.parse({ view: 'flat', q: ' brass ', account: '10000000-0000-4000-8000-000000000001', provider: 'provider_1', status: 'LISTED', state: 'unknown', drift: 'drifted', page: '3' })
    expect(searchToMatrixInput(s)).toEqual({ accountIds: ['10000000-0000-4000-8000-000000000001'], providerKeys: ['provider_1'], statuses: ['LISTED'], search: 'brass', listingStates: ['unknown'], drift: 'drifted', page: 3, pageSize: 25 })
    expect(searchToFlatInput(s)).toMatchObject({ page: 3, sort: 'sku' })
    const junk = listingsSearchSchema.parse({ view: 'x', account: 'not-a-uuid', state: 'bogus', page: '-4', drift: 'sideways', provider: 'Bad Key' })
    expect(junk).toEqual({})
    expect(searchToMatrixInput({})).toEqual({ page: 1, pageSize: 25 })
  })
  it('compacts defaults, resets the page on a filter change and clears filters but keeps the view', () => {
    expect(compactListingsSearch({ view: 'matrix', drift: 'any', page: 1, q: '' })).toEqual({})
    expect(withListingFilters({ page: 4, q: 'a' }, { state: 'failed' })).toEqual({ q: 'a', state: 'failed' })
    expect(withListingsPage({ q: 'a' }, 3)).toEqual({ q: 'a', page: 3 })
    expect(clearListingFilters({ view: 'flat', q: 'x', page: 2 })).toEqual({ view: 'flat' })
  })
})

describe('selection and batch id', () => {
  const t = (n: number, a: string) => ({ listingId: `l${n}`, productId: `p${n}`, accountId: a, label: `L${n}` })
  it('toggles explicitly and groups per account', () => {
    let sel = toggleTarget(new Map(), t(1, 'a1'), true)
    sel = toggleTarget(sel, t(2, 'a2'), true)
    sel = toggleTarget(sel, t(3, 'a1'), true)
    expect(selectionByAccount(sel, (id) => (id === 'a1' ? 'Shop' : 'Store'))).toEqual([{ accountId: 'a1', name: 'Shop', count: 2 }, { accountId: 'a2', name: 'Store', count: 1 }])
    expect(toggleTarget(sel, t(1, 'a1'), false).size).toBe(2)
  })
  it('makes a v4 uuid each time', () => {
    const a = newBatchId()
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(newBatchId()).not.toBe(a)
  })
})

describe('override draft', () => {
  const channel = () => channelDto(activeCell(1, 1), { fields: channelDto(activeCell(1, 1)).fields.map((f) => (f.field === 'title' ? { ...f, override: 'Shop title', overridden: true } : f.field === 'price' ? { ...f, override: { minor: '2500', currency: 'EUR' }, overridden: true } : f)) })
  it('shows stored overrides as text and nothing for inherited fields', () => {
    const d = draftFromChannel(channel())
    expect(d.title).toBe('Shop title')
    expect(d.price).toBe('25.00')
    expect(d.priceCurrency).toBe('EUR')
    expect(d.description).toBe('')
    expect(overrideToText('keywords', ['a', 'b'])).toBe('a, b')
    expect(overrideToText('attributes', { Material: 'Brass', Count: 2 })).toContain('"Count": 2')
    expect(overrideToText('title', null)).toBe('')
  })
  it('builds a patch of changed fields only; a cleared line clears the override', () => {
    const base = draftFromChannel(channel())
    const draft = { ...base, title: '', keywords: 'brass, candle , brass', price: '30.5', category: ' Candles ' }
    const built = buildOverridePatch(base, draft)
    expect(built).toEqual({ ok: true, changed: ['title', 'price', 'category', 'keywords'], patch: { title: null, keywords: ['brass', 'candle'], price: { minor: '3050', currency: 'EUR' }, category: 'Candles' } })
    expect(changedDraftFields(base, base)).toEqual([])
  })
  it('names local errors per field and sends nothing', () => {
    const base = draftFromChannel(channel())
    const r = buildOverridePatch(base, { ...base, price: '1.234', attributes: '[1]', policies: '{bad', priceCurrency: 'EUR' })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.price).toMatch(/decimal/)
      expect(r.errors.attributes).toMatch(/JSON object/)
      expect(r.errors.policies).toMatch(/JSON object/)
    }
    expect(buildOverridePatch(base, { ...base, price: '12', priceCurrency: '' }).ok).toBe(false)
  })
  it('reset clears one line; conflicts need overlapping edits and reapply keeps mine on top of the latest', () => {
    const base = draftFromChannel(channel())
    expect(resetField(base, 'title').title).toBe('')
    const mine = { ...base, title: 'Mine', category: 'Cat' }
    const latestElsewhere = { ...base, title: 'Theirs', description: 'New text' }
    expect(conflictingFields(base, mine, latestElsewhere)).toEqual(['title'])
    expect(conflictingFields(base, mine, { ...base, description: 'x' })).toEqual([])
    expect(conflictingFields(base, mine, { ...base, title: 'Mine' })).toEqual([])
    expect(reapplyDraft(base, mine, latestElsewhere)).toMatchObject({ title: 'Mine', category: 'Cat', description: 'New text' })
  })
})
