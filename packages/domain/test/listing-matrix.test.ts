// Task M04 pure rules: capabilities reader, channel overrides, local validation, cell state and cell actions.
import { describe, expect, it } from 'vitest'
import {
  ACTION_REASON_CODES, CELL_ACTIONS, CELL_STATES, CHANNEL_FIELDS, COMMAND_BLOCK_CODES, LISTING_DESIRED_STATES, LISTING_OBSERVED_STATES, LISTING_OPERATION_STATES,
  applyOverridePatch, buildListingPayload, canPublish, cellActions, changedOverrideFields, commandSupport, deriveCellState, desiredDiffers, effectiveChannelContent,
  money, normalizeOverridePatch, payloadHash, readAccountCapabilities, requiredFieldsOfCapabilities, resolveChannelFields, validateListingLocally,
  type CellActionsInput, type CellDimensions, type MaterialContent,
} from '../src/index.ts'

const manifest = {
  schemaVersion: 1, key: 'shop_a', version: '1.2.0', displayName: 'Shop A',
  operations: ['auth.health', 'listing.validate', 'listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.get'],
  listing: { modes: ['fixed_price'], requiresCategory: true, requiresCondition: false, nativeIdempotency: true, inventoryUpdate: false },
  limits: { titleMaxLength: 20, descriptionMaxLength: 50, quantityMin: 1, quantityMax: 10, currencies: ['EUR'], images: { max: 3, maxBytes: 1, mimeTypes: ['image/jpeg'] } },
  taxonomy: { policyKinds: ['shipping'] },
}
const caps = readAccountCapabilities(manifest)
const content: MaterialContent = {
  title: 'Brass lamp', description: 'Works.', keywords: ['lamp'], category: 'cat-lamps', condition: 'used', attributes: { colour: 'red' }, price: money(1999n, 'EUR'),
  images: [{ id: 'img-1', primary: true }],
}
const product = { status: 'UNLISTED' as const, archived: false, available: 2, content }
const account = { enabled: true, health: 'healthy' as const }

describe('readAccountCapabilities', () => {
  it('reads the stored manifest copy', () => {
    expect(caps).toMatchObject({ known: true, displayName: 'Shop A', providerVersion: '1.2.0', requiresCategory: true, requiresCondition: false, modes: ['fixed_price'], policyKinds: ['shipping'] })
    expect(caps.limits).toEqual({ titleMaxLength: 20, descriptionMaxLength: 50, quantityMin: 1, quantityMax: 10, currencies: ['EUR'], imagesMax: 3 })
    expect(requiredFieldsOfCapabilities(caps)).toEqual(['category'])
  })
  it('never throws and reports nothing known for garbage', () => {
    for (const bad of [null, undefined, 5, 'x', [], { operations: 'listing.create' }, { operations: [1, 2], limits: 7, listing: [] }]) {
      expect(readAccountCapabilities(bad).known).toBe(false)
    }
    expect(readAccountCapabilities({ operations: ['listing.end'], limits: { titleMaxLength: -1, currencies: [3] } }).limits).toMatchObject({ titleMaxLength: null, currencies: null })
  })
  it('merges the explicit requiredFields list without duplicates', () => {
    expect(requiredFieldsOfCapabilities(readAccountCapabilities({ ...manifest, requiredFields: ['condition', 'category'] }))).toEqual(['category', 'condition'])
  })
  it('commandSupport follows the declared operations and the chosen action', () => {
    expect(commandSupport(caps, 'publish', 'create')).toEqual({ ok: true })
    expect(commandSupport(readAccountCapabilities({ ...manifest, operations: ['auth.health', 'listing.end'] }), 'publish', 'create')).toEqual({ ok: false, code: 'operation_unsupported' })
    expect(commandSupport(readAccountCapabilities({ ...manifest, operations: ['auth.health', 'listing.relist'] }), 'publish', null)).toEqual({ ok: true })
    expect(commandSupport(readAccountCapabilities({ ...manifest, operations: ['auth.health', 'listing.relist'] }), 'publish', 'create')).toEqual({ ok: false, code: 'operation_unsupported' })
    expect(commandSupport(readAccountCapabilities({}), 'delist', 'end')).toEqual({ ok: false, code: 'manifest_unavailable' })
    expect(commandSupport(caps, 'update', null)).toEqual({ ok: true })
    expect(commandSupport(caps, 'delist', null)).toEqual({ ok: true })
  })
})

describe('channel overrides', () => {
  it('normalises, trims, de-duplicates and treats blank as inherit', () => {
    const r = normalizeOverridePatch({ title: '  Lamp  ', description: '   ', keywords: ['a', 'a', ' b '], attributes: { size: 'L', n: 3, ok: true, tags: ['x'] }, price: { minor: '2500', currency: 'USD' }, shipping: 'ship-1', policies: { returns: ' r1 ' }, category: null })
    expect(r).toEqual({
      ok: true,
      set: { title: 'Lamp', keywords: ['a', 'b'], attributes: { size: 'L', n: 3, ok: true, tags: ['x'] }, price: { minor: '2500', currency: 'USD' }, shipping: 'ship-1', policies: { returns: 'r1' } },
      clear: ['description', 'category'],
    })
  })
  it('reports every problem by field and code, never the value', () => {
    const r = normalizeOverridePatch({
      title: 'x'.repeat(201), price: { minor: '-5', currency: 'EUR' }, keywords: 'nope', attributes: { a: 1.5 }, policies: { Bad: 'x' }, nope: 1, condition: 5,
      category: 'c'.repeat(201), description: 'd'.repeat(10_001), shipping: 'bad\u0000',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(Object.fromEntries(r.issues.map((i) => [i.field, i.code]))).toEqual({
        title: 'too_long', price: 'negative_price', keywords: 'invalid_value', attributes: 'invalid_value', policies: 'invalid_value', nope: 'unknown_field', condition: 'invalid_value',
        category: 'too_long', description: 'too_long', shipping: 'invalid_value',
      })
      expect(JSON.stringify(r.issues)).not.toContain('xxxx')
    }
  })
  it('bounds lists and objects and refuses prototype keys and bad money', () => {
    const code = (patch: unknown) => { const r = normalizeOverridePatch(patch); return r.ok ? 'ok' : r.issues[0]!.code }
    expect(code({ keywords: Array.from({ length: 51 }, (_, i) => `k${i}`) })).toBe('too_many')
    expect(code({ keywords: ['k'.repeat(61)] })).toBe('too_long')
    expect(code({ attributes: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 'v'])) })).toBe('too_many')
    expect(code({ attributes: JSON.parse('{"__proto__": "x"}') })).toBe('invalid_value')
    expect(code({ attributes: { big: 'x'.repeat(17_000) } })).toBe('too_long')
    expect(code({ policies: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v'])) })).toBe('too_many')
    expect(code({ price: { minor: '1.5', currency: 'EUR' } })).toBe('invalid_value')
    expect(code({ price: { minor: '5', currency: 'XXX' } })).toBe('invalid_value')
    expect(code({ price: 5 })).toBe('invalid_value')
    expect(code('x')).toBe('invalid_value')
    expect(code([])).toBe('invalid_value')
    expect(code({ keywords: [''] })).toBe('ok')
    expect(code({ title: undefined })).toBe('ok')
  })
  it('applies a patch, keeps unknown keys, and reports changed fields', () => {
    const before = { title: 'A', providerFields: { x: 1 }, keywords: ['a'] }
    const patch = normalizeOverridePatch({ title: null, keywords: ['a'], category: 'c' })
    if (!patch.ok) throw new Error('x')
    const after = applyOverridePatch(before, patch)
    expect(after).toEqual({ providerFields: { x: 1 }, keywords: ['a'], category: 'c' })
    expect(changedOverrideFields(before, after)).toEqual(['title', 'category'])
    expect(changedOverrideFields(after, { category: 'c', keywords: ['a'], providerFields: { y: 2 } })).toEqual([])
  })
  it('resolves provenance: overridden fields, merged attributes, inherited rest', () => {
    const view = Object.fromEntries(resolveChannelFields(content, { title: 'Channel title', attributes: { size: 'L' }, price: { minor: '2500', currency: 'USD' } }).map((v) => [v.field, v]))
    expect(Object.keys(view)).toEqual([...CHANNEL_FIELDS])
    expect(view.title).toMatchObject({ inherited: 'Brass lamp', override: 'Channel title', effective: 'Channel title', overridden: true })
    expect(view.description).toMatchObject({ inherited: 'Works.', override: undefined, effective: 'Works.', overridden: false })
    expect(view.attributes).toMatchObject({ effective: { colour: 'red', size: 'L' }, overridden: true })
    expect(view.price).toMatchObject({ inherited: { minor: '1999', currency: 'EUR' }, effective: { minor: '2500', currency: 'USD' } })
    expect(view.shipping).toMatchObject({ inherited: null, effective: null, overridden: false })
  })
  it('effective content matches what the worker draft needs, and ignores unusable stored values', () => {
    const e = effectiveChannelContent(content, { title: ' ', price: { minor: 'x', currency: 'EUR' }, keywords: ['z', 3], policies: { shipping: 's1', returns: 5 }, shipping: 'sp1', attributes: { size: 'L' } })
    expect(e.title).toBe('Brass lamp')
    expect(e.price).toEqual(money(1999n, 'EUR'))
    expect(e.keywords).toEqual(['z'])
    expect(e.policies).toEqual({ shipping: 's1' })
    expect(e.shipping).toBe('sp1')
    expect(e.attributes).toEqual({ colour: 'red', size: 'L' })
  })
})

describe('validateListingLocally', () => {
  const run = (over: Partial<Parameters<typeof validateListingLocally>[0]> = {}) => validateListingLocally({ product, account, caps, overrides: {}, ...over })
  const codes = (v: ReturnType<typeof run>) => v.issues.map((i) => `${i.code}${i.field ? `:${i.field}` : ''}`)

  it('a complete listing is ok', () => {
    expect(run()).toMatchObject({ ok: true, approvable: true, issues: [], errorCount: 0, warningCount: 0, requiredFields: ['category'] })
  })
  it('missing required channel fields, title, price; override counts over the product value', () => {
    const bare: MaterialContent = { ...content, title: null, price: null, category: null }
    expect(codes(run({ product: { ...product, content: bare } }))).toEqual(['title_required:title', 'price_required:price', 'required_field_missing:category'])
    expect(run({ product: { ...product, content: bare }, overrides: { category: 'c', title: 'T', price: { minor: '100', currency: 'EUR' } } }).ok).toBe(true)
    expect(codes(run({ product: { ...product, content: { ...content, price: money(0n, 'EUR') } } }))).toEqual(['price_not_positive:price'])
  })
  it('limits from the manifest apply to the EFFECTIVE values', () => {
    expect(codes(run({ overrides: { title: 'x'.repeat(21), description: 'd'.repeat(51), price: { minor: '5', currency: 'USD' } } }))).toEqual(['title_too_long:title', 'description_too_long:description', 'currency_unsupported:price'])
    const many = { ...content, images: [1, 2, 3, 4].map((n) => ({ id: `i${n}`, primary: n === 1 })) }
    expect(codes(run({ product: { ...product, content: many } }))).toEqual(['too_many_images:images'])
    expect(run({ product: { ...product, content: { ...content, images: [] } } })).toMatchObject({ ok: true, warningCount: 1 })
  })
  it('publish-phase issues do not block approval', () => {
    const v = run({ product: { ...product, available: 0, archived: true, status: 'SOLD' }, account: { enabled: false, health: 'reauth_required' } })
    expect(codes(v)).toEqual(['product_archived', 'product_sold', 'no_stock_available', 'account_disabled', 'account_reauth_required'])
    expect(v).toMatchObject({ ok: false, approvable: true })
    expect(codes(run({ account: { enabled: true, health: 'degraded' } }))).toEqual(['account_unhealthy'])
    expect(run({ account: { enabled: true, health: 'degraded' } }).ok).toBe(true)
    expect(codes(run({ product: { ...product, available: 0 } }))).toEqual(['no_stock_available'])
    expect(codes(run({ product: { ...product, available: 1 }, caps: readAccountCapabilities({ ...manifest, limits: { ...manifest.limits, quantityMin: 2 } }) }))).toEqual(['quantity_out_of_range:quantity'])
  })
  it('an unknown manifest is an error, and unsupported modes and unknown shipping profiles are content errors', () => {
    expect(codes(run({ caps: readAccountCapabilities({}) }))).toEqual(['manifest_unavailable'])
    expect(codes(run({ caps: readAccountCapabilities({ ...manifest, listing: { ...manifest.listing, modes: ['auction'] } }) }))).toEqual(['mode_unsupported'])
    expect(codes(run({ overrides: { shipping: 'nope' }, knownShippingProfiles: ['a', 'b'] }))).toEqual(['shipping_profile_unknown:shipping'])
    expect(run({ overrides: { shipping: 'a' }, knownShippingProfiles: ['a'] }).ok).toBe(true)
    expect(run({ overrides: { shipping: 'nope' }, knownShippingProfiles: [] }).ok).toBe(true)
    expect(run({ overrides: { shipping: 'nope' }, knownShippingProfiles: null }).ok).toBe(true)
  })
  it('agrees with canPublish: every block of the approval rule is an issue here', () => {
    const bare: MaterialContent = { ...content, category: null }
    const payload = buildListingPayload(bare, {})
    const decision = canPublish(
      { productVersion: 1, payload, payloadHash: payloadHash(payload), approved: true },
      { status: 'UNLISTED', archived: true, version: 1, available: 0, content: bare }, { enabled: false, overrides: {}, requiredFields: requiredFieldsOfCapabilities(caps) },
    )
    const v = run({ product: { ...product, archived: true, available: 0, content: bare }, account: { enabled: false, health: 'healthy' } })
    if (decision.ok) throw new Error('expected blocks')
    for (const block of decision.blocks) {
      const wanted = block.code === 'missing_channel_fields' ? 'required_field_missing' : block.code
      expect(v.issues.map((i) => i.code), block.code).toContain(wanted)
    }
  })
})

describe('cell state and desired difference', () => {
  const dims = (over: Partial<CellDimensions> = {}): CellDimensions => ({ desiredState: 'inactive', observedState: 'unknown', operationState: 'idle', externalListingId: null, publishedAt: null, publishedRevisionId: null, ...over })
  it('follows the precedence', () => {
    expect(deriveCellState(null)).toBe('not_listed')
    expect(deriveCellState(dims())).toBe('not_listed')
    expect(deriveCellState(dims({ desiredState: 'active' }))).toBe('unknown')
    expect(deriveCellState(dims({ externalListingId: 'L1' }))).toBe('unknown')
    expect(deriveCellState(dims({ publishedAt: new Date() }))).toBe('unknown')
    expect(deriveCellState(dims({ publishedRevisionId: 'r' }))).toBe('unknown')
    expect(deriveCellState(dims({ observedState: 'sold', operationState: 'failed' }))).toBe('sold')
    expect(deriveCellState(dims({ observedState: 'active', operationState: 'failed' }))).toBe('failed')
    expect(deriveCellState(dims({ observedState: 'active', operationState: 'updating' }))).toBe('updating')
    expect(deriveCellState(dims({ operationState: 'publishing' }))).toBe('publishing')
    expect(deriveCellState(dims({ observedState: 'active', operationState: 'delisting' }))).toBe('delisting')
    expect(deriveCellState(dims({ observedState: 'draft' }))).toBe('draft')
    expect(deriveCellState(dims({ observedState: 'active' }))).toBe('active')
    expect(deriveCellState(dims({ observedState: 'inactive' }))).toBe('delisted')
  })
  it('unknown is never reported as inactive or delisted, for any combination', () => {
    for (const desired of LISTING_DESIRED_STATES) for (const op of LISTING_OPERATION_STATES) for (const ext of [null, 'L'] as const) for (const at of [null, new Date()] as const) {
      const state = deriveCellState(dims({ desiredState: desired, operationState: op, externalListingId: ext, publishedAt: at }))
      expect(state).not.toBe('delisted')
      expect(CELL_STATES).toContain(state)
    }
    expect(deriveCellState(dims({ observedState: 'unknown', desiredState: 'active', externalListingId: 'L' }))).toBe('unknown')
  })
  it('shows the desired state only when it differs', () => {
    expect(desiredDiffers(null)).toBe(false)
    expect(desiredDiffers(dims())).toBe(false)
    expect(desiredDiffers(dims({ desiredState: 'active', observedState: 'active' }))).toBe(false)
    expect(desiredDiffers(dims({ desiredState: 'active', observedState: 'inactive' }))).toBe(true)
    expect(desiredDiffers(dims({ desiredState: 'active', observedState: 'unknown' }))).toBe(true)
    expect(desiredDiffers(dims({ desiredState: 'inactive', observedState: 'active' }))).toBe(true)
    expect(desiredDiffers(dims({ desiredState: 'inactive', observedState: 'inactive' }))).toBe(false)
    for (const o of LISTING_OBSERVED_STATES) expect(typeof desiredDiffers(dims({ observedState: o }))).toBe('boolean')
  })
})

describe('cellActions', () => {
  const payload = buildListingPayload(content, {})
  const revision = { id: 'rev-1', productVersion: 1, payload, payloadHash: payloadHash(payload), approved: true }
  const listing = { desiredState: 'inactive', observedState: 'unknown', operationState: 'idle', externalListingId: null, publishedAt: null, publishedRevisionId: null, drift: false, remoteRevision: null, externalUrl: null } as const
  const validation = validateListingLocally({ product, account, caps, overrides: {} })
  const input = (over: Partial<CellActionsInput> = {}): CellActionsInput => ({
    listing, account: { enabled: true, overrides: {}, requiredFields: ['category'], health: 'healthy' }, caps, product: { status: 'UNLISTED', archived: false, version: 1, available: 2, content },
    revision, approval: 'valid', validation, lastIntent: null, ...over,
  })
  const by = (actions: ReturnType<typeof cellActions>) => Object.fromEntries(actions.map((a) => [a.action, a]))

  it('lists every action in the fixed order, and reasons are in the closed vocabularies', () => {
    const a = cellActions(input())
    expect(a.map((x) => x.action)).toEqual([...CELL_ACTIONS])
    const known = new Set<string>([...COMMAND_BLOCK_CODES, ...ACTION_REASON_CODES])
    for (const input2 of [input(), input({ listing: null }), input({ revision: null, approval: 'none' }), input({ listing: { ...listing, operationState: 'failed' } })]) {
      for (const x of cellActions(input2)) for (const r of x.reasons) expect(known.has(r), r).toBe(true)
    }
  })
  it('an approved, ready, never-published listing can publish but not update or delist', () => {
    const a = by(cellActions(input()))
    expect(a.publish).toMatchObject({ allowed: true, reasons: [] })
    expect(a.update!.allowed).toBe(false)
    expect(a.delist!.reasons).toEqual(['not_active'])
    expect(a.approve!.reasons).toEqual(['approval_current'])
    expect(a.prepare!.reasons).toEqual(['already_prepared'])
    expect(a.open).toMatchObject({ allowed: false, reasons: ['no_external_url'] })
    expect(a.retry).toMatchObject({ allowed: false, reasons: ['nothing_failed'] })
  })
  it('not prepared: only prepare is possible', () => {
    const a = by(cellActions(input({ listing: null, revision: null, approval: 'none' })))
    expect(a.prepare).toMatchObject({ allowed: true })
    for (const name of ['validate', 'approve', 'publish', 'update', 'delist', 'retry', 'open']) expect(a[name]!.allowed, name).toBe(false)
    expect(a.publish!.reasons).toEqual(['not_prepared'])
  })
  it('prepare is refused for a disabled, unauthorised, manifest-less account or an archived product', () => {
    const a = by(cellActions(input({ listing: null, account: { enabled: false, overrides: {}, requiredFields: [], health: 'reauth_required' }, caps: readAccountCapabilities({}), product: { status: 'UNLISTED', archived: true, version: 1, available: 1, content } })))
    expect(a.prepare!.reasons).toEqual(['account_disabled', 'account_reauth_required', 'manifest_unavailable', 'product_archived'])
  })
  it('stale approval, zero stock and unsupported operations are reasons, all of them', () => {
    const a = by(cellActions(input({ approval: 'stale', revision: { ...revision, payloadHash: 'f'.repeat(64) }, product: { status: 'UNLISTED', archived: false, version: 1, available: 0, content }, caps: readAccountCapabilities({ ...manifest, operations: ['auth.health', 'listing.end'] }) })))
    expect(a.publish!.reasons).toEqual(expect.arrayContaining(['approval_stale', 'no_stock_available', 'operation_unsupported']))
    expect(a.delist!.reasons).toEqual(['not_active'])
  })
  it('missing channel fields carry the field names', () => {
    const a = by(cellActions(input({ account: { enabled: true, overrides: {}, requiredFields: ['category', 'condition'], health: 'healthy' }, product: { status: 'UNLISTED', archived: false, version: 1, available: 2, content: { ...content, condition: null } }, revision: { ...revision, payload: buildListingPayload({ ...content, condition: null }, {}), payloadHash: payloadHash(buildListingPayload({ ...content, condition: null }, {})) } })))
    expect(a.publish!.fields).toEqual(['condition'])
  })
  it('an active listing can update (new revision), delist, and open when it has a URL', () => {
    const live = { ...listing, desiredState: 'active', observedState: 'active', externalListingId: 'L1', remoteRevision: 'r1', publishedRevisionId: 'rev-0', publishedAt: new Date(), externalUrl: 'https://example.test/l/1' } as const
    const a = by(cellActions(input({ listing: live })))
    expect(a.update).toMatchObject({ allowed: true })
    expect(a.delist).toMatchObject({ allowed: true })
    expect(a.publish!.reasons).toEqual(['already_active'])
    expect(a.open).toMatchObject({ allowed: true })
  })
  it('an operation in flight blocks every command with operation_in_progress', () => {
    const a = by(cellActions(input({ listing: { ...listing, operationState: 'publishing' } })))
    for (const name of ['publish', 'update', 'delist']) expect(a[name]!.reasons).toContain('operation_in_progress')
  })
  it('retry repeats the last command of a failed listing', () => {
    const failed = { ...listing, operationState: 'failed' } as const
    expect(by(cellActions(input({ listing: failed })))).toMatchObject({ retry: { allowed: false, reasons: ['no_retry_command'] } })
    expect(by(cellActions(input({ listing: failed, lastIntent: { command: 'publish', status: 'failed' } }))).retry).toMatchObject({ allowed: true, command: 'publish' })
    expect(by(cellActions(input({ listing: failed, lastIntent: { command: 'update', status: 'failed' } }))).retry).toMatchObject({ allowed: false, command: 'update' })
  })
  it('approve needs approvable content', () => {
    const bad = validateListingLocally({ product: { ...product, content: { ...content, title: null } }, account, caps, overrides: {} })
    expect(by(cellActions(input({ validation: bad, approval: 'stale' }))).approve).toMatchObject({ allowed: false, reasons: ['validation_failed'] })
    expect(by(cellActions(input({ approval: 'stale' }))).approve).toMatchObject({ allowed: true })
    expect(by(cellActions(input({ approval: 'not_approved' }))).approve!.allowed).toBe(true)
    expect(by(cellActions(input({ approval: 'none' }))).approve!.allowed).toBe(true)
  })
})
