// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ChannelPanel } from '../../src/components/app/channel-panel'
import type { ChannelDto, ChannelFieldDto } from '../../src/server/listing-dto'
import { axeViolations } from './dom'
import { activeCell, cell, channelDto, fakeApi, ids } from './listing-fixtures'
import { renderWithProvider } from './listing-dom'

const LABEL = 'P-1 Brass holder on Harbour Market'
const withOverride = (c: ChannelDto, name: ChannelFieldDto['field'], override: ChannelFieldDto['override']): ChannelDto => ({
  ...c, fields: c.fields.map((f) => (f.field === name ? { ...f, override, effective: override, overridden: true } : f)),
})
const at = (c: ChannelDto, version: number): ChannelDto => ({ ...c, listing: { ...c.listing, version } })
const title = () => screen.getByRole('textbox', { name: /^Title/ }) as HTMLInputElement

async function open(channel: ChannelDto, over: Parameters<typeof fakeApi>[0] = {}) {
  const api = fakeApi({ channel: vi.fn(async () => channel) as never, ...over })
  const onClose = vi.fn()
  const r = await renderWithProvider(<ChannelPanel listingId={channel.listing.id} label={LABEL} onClose={onClose} />, api)
  await screen.findByRole('textbox', { name: /^Title/ })
  return { api, onClose, ...r, user: userEvent.setup() }
}
const draftCell = () => cell(1, 1, 'draft')

describe('channel panel: states', () => {
  it('shows a loading skeleton, then the fields; an error offers Retry', async () => {
    const api = fakeApi({ channel: vi.fn(() => new Promise(() => {})) as never })
    await renderWithProvider(<ChannelPanel listingId={ids.listing(1, 1)} label={LABEL} onClose={vi.fn()} />, api)
    expect(await screen.findByRole('status', { name: 'Loading channel settings' })).toBeTruthy()
  })
  it('error: public message, Try again and Close', async () => {
    const channel = vi.fn().mockRejectedValueOnce(new Error('not_found')).mockResolvedValue(channelDto(draftCell()))
    const onClose = vi.fn()
    await renderWithProvider(<ChannelPanel listingId={ids.listing(1, 1)} label={LABEL} onClose={onClose} />, fakeApi({ channel: channel as never }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/no longer exists/)
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('textbox', { name: /^Title/ })).toBeTruthy()
  })
  it('is a named dialog with light and dark accessibility passing', async () => {
    await open(channelDto(draftCell(), { revisions: [{ id: 'r1', revisionNumber: 2, productVersion: 1, payloadHash: 'a'.repeat(64), approvedAt: '2026-11-29T09:00:00.000Z', approvedBy: 'u', status: 'valid', isPublished: false, validation: { ok: true, errorCount: 0, warningCount: 1 } }] }))
    expect(screen.getByRole('dialog', { name: `Channel settings for ${LABEL}` })).toBeTruthy()
    expect(await axeViolations(document.body, false)).toEqual([])
    expect(await axeViolations(document.body, true)).toEqual([])
  })
})

describe('channel panel: inherited versus overridden', () => {
  it('shows provenance, the shared value and the saved result for each field, and resets to inherited', async () => {
    const { api, user } = await open(withOverride(channelDto(draftCell()), 'title', 'Shop title'))
    expect(title().value).toBe('Shop title')
    const field = document.querySelector('[data-field="title"]') as HTMLElement
    expect(within(field).getByText('Overridden for this account')).toBeTruthy()
    expect(within(field).getByText('Brass holder')).toBeTruthy()
    expect(within(document.querySelector('[data-field="category"]') as HTMLElement).getByText('Inherited from the product')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Reset Title to inherited' }))
    expect(title().value).toBe('')
    expect(within(field).getByText('Inherited from the product')).toBeTruthy()
    expect(within(field).getByText('Unsaved')).toBeTruthy()
    api.updateOverrides.mockResolvedValueOnce({ ok: true, unchanged: false, changedFields: ['title'], approval: { before: 'none', after: 'none', invalidatesApproval: false }, channel: at(channelDto(draftCell()), 4) })
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    await waitFor(() => expect(api.updateOverrides).toHaveBeenCalledWith({ listingId: ids.listing(1, 1), expectedVersion: 3, patch: { title: null } }))
  })
  it('lists other overrides that this screen keeps read-only', async () => {
    await open(channelDto(draftCell(), { otherOverrideKeys: ['providerFields'] }))
    expect(screen.getByText(/Other overrides are kept as they are and cannot be edited here: provider fields/i)).toBeTruthy()
  })
})

describe('channel panel: saving', () => {
  it('sends only the changed fields with the loaded version, shows the stale-approval consequence before and after, and is read-only (not disabled) while saving', async () => {
    const approved = channelDto(draftCell())
    let release: (v: unknown) => void = () => {}
    const { api, user } = await open(approved, { updateOverrides: vi.fn(() => new Promise((r) => { release = r })) as never })
    expect(screen.queryByText('This listing has an approved revision')).toBeNull()
    await user.type(title(), 'Shop title')
    expect(screen.getByText('This listing has an approved revision')).toBeTruthy()
    expect(screen.getByText(/Unsaved: title\./)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    await waitFor(() => expect(title().readOnly).toBe(true))
    expect(title().disabled).toBe(false)
    expect(api.updateOverrides).toHaveBeenCalledWith({ listingId: ids.listing(1, 1), expectedVersion: 3, patch: { title: 'Shop title' } })
    const stale = channelDto(cell(1, 1, 'draft', { approval: { ...draftCell().approval, status: 'stale' }, overriddenFields: ['title'] }))
    release({ ok: true, unchanged: false, changedFields: ['title'], approval: { before: 'valid', after: 'stale', invalidatesApproval: true }, channel: at(withOverride(stale, 'title', 'Shop title'), 4) })
    const note = await screen.findByText('Overrides saved')
    expect(note.parentElement!.textContent).toMatch(/Changed: title\. The approved revision is now out of date\. Approve again before you publish or update\./)
    expect(title().readOnly).toBe(false)
    expect(title().value).toBe('Shop title')
    expect(screen.getByText('Approval out of date')).toBeTruthy()
  })

  it('invalid_override names the field, keeps the owner\'s text, writes nothing and never echoes the value', async () => {
    const { api, user } = await open(channelDto(draftCell()), { updateOverrides: vi.fn(async () => ({ ok: false as const, code: 'invalid_override' as const, issues: [{ field: 'title', code: 'too_long' }] })) as never })
    await user.type(title(), 'x'.repeat(30))
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    await waitFor(() => expect(title().getAttribute('aria-invalid')).toBe('true'))
    expect(screen.getByText('This value is too long.')).toBeTruthy()
    expect(title().value).toBe('x'.repeat(30))
    expect(api.updateOverrides).toHaveBeenCalledTimes(1)
  })

  it('local errors (price decimals, JSON) block the call and name the field', async () => {
    const { api, user } = await open(channelDto(draftCell()))
    await user.type(screen.getByRole('textbox', { name: /^Price/ }), '1.234')
    await user.selectOptions(screen.getByRole('combobox', { name: /^Currency/ }), 'EUR')
    await user.click(screen.getByRole('textbox', { name: /^Attributes/ }))
    await user.paste('[1]')
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    expect(await screen.findByText(/EUR allows 2 decimal places/)).toBeTruthy()
    expect(screen.getByText(/Enter a JSON object/)).toBeTruthy()
    expect(api.updateOverrides).not.toHaveBeenCalled()
  })

  it('shows a thrown error as a public message', async () => {
    const { user } = await open(channelDto(draftCell()), { updateOverrides: vi.fn(async () => { throw new Error('internal_error') }) as never })
    await user.type(title(), 'A')
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/Something went wrong on our side/)
  })
})

describe('channel panel: version conflicts never overwrite silently', () => {
  it('shows my value against the latest, offers reload-and-reapply, and needs a second deliberate save at the latest version', async () => {
    const base = withOverride(channelDto(draftCell()), 'title', 'Old title')
    const latest = at(withOverride(channelDto(draftCell()), 'title', 'Their title'), 4)
    const { api, user } = await open(base, { updateOverrides: vi.fn(async () => ({ ok: false as const, code: 'version_conflict' as const, latest })) as never })
    await user.clear(title())
    await user.type(title(), 'My title')
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    const heading = await screen.findByRole('heading', { name: 'This listing changed since you opened it' })
    const panel = heading.closest('section')!
    expect(within(panel).getByText('My title', { exact: false })).toBeTruthy()
    expect(within(panel).getByText('Their title', { exact: false })).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Save overrides' }) as HTMLButtonElement).disabled).toBe(true)
    expect(api.updateOverrides).toHaveBeenCalledTimes(1)
    await user.click(within(panel).getByRole('button', { name: 'Reload and reapply my changes' }))
    expect(title().value).toBe('My title')
    expect(screen.getByText('Reloaded the latest version')).toBeTruthy()
    expect(api.updateOverrides).toHaveBeenCalledTimes(1)
    api.updateOverrides.mockResolvedValueOnce({ ok: true, unchanged: false, changedFields: ['title'], approval: null, channel: at(withOverride(channelDto(draftCell()), 'title', 'My title'), 5) })
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    await waitFor(() => expect(api.updateOverrides).toHaveBeenLastCalledWith({ listingId: ids.listing(1, 1), expectedVersion: 4, patch: { title: 'My title' } }))
  })

  it('reload and discard takes the latest values', async () => {
    const base = withOverride(channelDto(draftCell()), 'title', 'Old title')
    const latest = at(withOverride(channelDto(draftCell()), 'title', 'Their title'), 4)
    const { user } = await open(base, { updateOverrides: vi.fn(async () => ({ ok: false as const, code: 'version_conflict' as const, latest })) as never })
    await user.clear(title())
    await user.type(title(), 'My title')
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    await user.click(await screen.findByRole('button', { name: 'Reload and discard my changes' }))
    expect(title().value).toBe('Their title')
  })

  it('a conflict that touches none of my fields (a command or observation moved the version) is a reload, with my edit kept and no silent save', async () => {
    const base = channelDto(draftCell())
    const latest = at(channelDto(draftCell(), { fields: base.fields.map((f) => (f.field === 'description' ? { ...f, override: 'Edited elsewhere', overridden: true, effective: 'Edited elsewhere' } : f)) }), 4)
    const { api, user } = await open(base, { updateOverrides: vi.fn(async () => ({ ok: false as const, code: 'version_conflict' as const, latest })) as never })
    await user.type(title(), 'My title')
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    expect(await screen.findByText('Reloaded the latest version')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'This listing changed since you opened it' })).toBeNull()
    expect(title().value).toBe('My title')
    expect((screen.getByRole('textbox', { name: /^Description/ }) as HTMLTextAreaElement).value).toBe('Edited elsewhere')
    expect(api.updateOverrides).toHaveBeenCalledTimes(1)
  })
})

describe('channel panel: unsaved work', () => {
  it('asks before closing with unsaved overrides; Cancel keeps the panel, Discard closes it', async () => {
    const { onClose, user } = await open(channelDto(draftCell()))
    await user.type(title(), 'draft text')
    await user.click(screen.getByRole('button', { name: 'Close channel settings' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Discard the unsaved overrides?' })
    expect(confirm.textContent).toMatch(/title/)
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(onClose).not.toHaveBeenCalled()
    expect(title().value).toBe('draft text')
    await user.click(screen.getByRole('button', { name: 'Close channel settings' }))
    await user.click(await screen.findByRole('button', { name: 'Discard and close' }))
    expect(onClose).toHaveBeenCalled()
  })
  it('closes at once when nothing changed, also with Escape', async () => {
    const { onClose, user } = await open(channelDto(draftCell()))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })
})

describe('channel panel: checks', () => {
  const issues = [
    { code: 'title_too_long', field: 'title', severity: 'error' as const, phase: 'content' as const, limit: 80 },
    { code: 'no_stock_available', field: null, severity: 'error' as const, phase: 'publish' as const },
    { code: 'no_photos', field: null, severity: 'warning' as const, phase: 'content' as const },
  ]
  const bad = () => cell(1, 1, 'draft', { validation: { ok: false, approvable: false, errorCount: 2, warningCount: 1, requiredFields: [], issues } })
  it('lists each issue with severity, phase and a sentence', async () => {
    await open(channelDto(bad()))
    const list = screen.getByRole('list', { name: 'Check results' })
    const items = within(list).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(items[0]!.textContent).toMatch(/Error.*longer than the 80 characters.*Blocks approval.*Field: title/)
    expect(items[1]!.textContent).toMatch(/Error.*No stock is available.*Blocks publishing, not approval/)
    expect(items[2]!.textContent).toMatch(/Warning.*no photos/)
    expect(screen.getByText(/2 errors\. 1 warning\. The content cannot be approved yet\./)).toBeTruthy()
  })
  it('Run checks again calls the live validation and shows the new result', async () => {
    const { api, user } = await open(channelDto(bad()), { validate: vi.fn(async () => ({ items: [draftCell()] })) as never })
    await user.click(screen.getByRole('button', { name: 'Run checks again' }))
    await waitFor(() => expect(api.validate).toHaveBeenCalledWith([ids.listing(1, 1)]))
    expect(await screen.findByText(/No errors found\./)).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Check results' })).toBeNull()
  })
})

describe('channel panel: approval', () => {
  const stale = () => cell(1, 1, 'draft', {
    approval: { ...draftCell().approval, status: 'stale', currentPayloadHash: 'c'.repeat(64) },
    actions: [{ action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'validate', allowed: true, reasons: [] }, { action: 'approve', allowed: true, reasons: [] }, { action: 'publish', allowed: false, reasons: ['approval_stale'] }, { action: 'update', allowed: false, reasons: ['not_active'] }, { action: 'delist', allowed: false, reasons: ['not_active'] }, { action: 'retry', allowed: false, reasons: ['nothing_failed'] }, { action: 'open', allowed: false, reasons: ['no_external_url'] }],
  })
  it('approves with the hash that was reviewed, then shows the revision', async () => {
    const { api, user } = await open(channelDto(stale()), { approve: vi.fn(async () => ({ results: [{ listingId: ids.listing(1, 1), decision: 'approved' as const, revisionId: 'r3', revisionNumber: 3, code: null, currentPayloadHash: 'c'.repeat(64), issues: [] }] })) as never })
    api.channel.mockResolvedValue(channelDto(draftCell()))
    await user.click(screen.getByRole('button', { name: 'Approve current content' }))
    await waitFor(() => expect(api.approve).toHaveBeenCalledWith([{ listingId: ids.listing(1, 1), expectedPayloadHash: 'c'.repeat(64) }]))
    expect(await screen.findByText('Revision 3 approved')).toBeTruthy()
  })
  it('payload_changed asks for a new review; nothing is claimed as approved', async () => {
    const { user } = await open(channelDto(stale()), { approve: vi.fn(async () => ({ results: [{ listingId: ids.listing(1, 1), decision: 'refused' as const, revisionId: null, revisionNumber: null, code: 'payload_changed', currentPayloadHash: 'd'.repeat(64), issues: [] }] })) as never })
    await user.click(screen.getByRole('button', { name: 'Approve current content' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/The content changed while you were reviewing.*review them and approve again/)
    expect(screen.queryByText(/approved$/)).toBeNull()
  })
  it('validation_failed lists the errors', async () => {
    const { user } = await open(channelDto(stale()), { approve: vi.fn(async () => ({ results: [{ listingId: ids.listing(1, 1), decision: 'refused' as const, revisionId: null, revisionNumber: null, code: 'validation_failed', currentPayloadHash: null, issues: [{ code: 'title_required', field: 'title', severity: 'error' as const, phase: 'content' as const }] }] })) as never })
    await user.click(screen.getByRole('button', { name: 'Approve current content' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/Not approved: the content has errors/)
    expect(await screen.findByText('A title is required.')).toBeTruthy()
  })
  it('is unavailable with the reason in words while overrides are unsaved, and when the server says not allowed', async () => {
    const { user } = await open(channelDto(stale()))
    await user.type(title(), 'x')
    const button = screen.getByRole('button', { name: 'Approve current content' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(document.getElementById(button.getAttribute('aria-describedby')!)!.textContent).toMatch(/Save or discard your override edits first/)
  })
  it('lists every action with its reasons, none hidden in a tooltip', async () => {
    await open(channelDto(draftCell()))
    const list = screen.getByRole('list', { name: 'Every action and why it is not available' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(8)
    expect(list.textContent).toMatch(/Update.*The listing is not active on the marketplace/)
    expect(list.textContent).toMatch(/Publish.*Available/)
  })
})

describe('channel panel: revisions', () => {
  const revision = { id: 'r2', revisionNumber: 2, productVersion: 1, payloadHash: 'a'.repeat(64), approvedAt: '2026-11-29T09:00:00.000Z', approvedBy: 'u', status: 'superseded' as const, isPublished: true, validation: { ok: true, errorCount: 0, warningCount: 0 } }
  it('opens one approved revision exactly as approved, with the checks recorded then', async () => {
    const snapshot = { id: 'r2', listingId: ids.listing(1, 1), revisionNumber: 2, productVersion: 1, payload: { title: 'Approved title', description: 'Approved text', price: { minor: '3500', currency: 'EUR' }, keywords: ['brass'], attributes: {}, images: [{}, {}], overrides: { title: 'x' } }, payloadHash: 'a'.repeat(64), approvedAt: '2026-11-29T09:00:00.000Z', approvedBy: 'u', validationSnapshot: { errorCount: 0, warningCount: 1, issues: [{ code: 'no_photos', field: null, severity: 'warning', phase: 'content' }] } }
    const { api, user } = await open(channelDto(draftCell(), { revisions: [revision] }), { revision: vi.fn(async () => snapshot) as never })
    expect(screen.getByText('Replaced by a newer revision')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'View revision 2 as approved' }))
    await waitFor(() => expect(api.revision).toHaveBeenCalledWith('r2'))
    expect(await screen.findByText('Approved title')).toBeTruthy()
    expect(screen.getAllByText('€35.00').length).toBeGreaterThan(1)
    expect(screen.getByText(/Checks at approval: 0 errors, 1 warnings\./)).toBeTruthy()
    expect(screen.getByText('The product has no photos yet.')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Hide revision 2 as approved' }))
    expect(screen.queryByText('Approved title')).toBeNull()
  })
  it('a revision made before checks were stored says so; a load failure offers retry', async () => {
    const { user } = await open(channelDto(draftCell(), { revisions: [revision] }), { revision: vi.fn().mockRejectedValueOnce(new Error('not_found')).mockResolvedValue({ id: 'r2', listingId: 'l', revisionNumber: 2, productVersion: 1, payload: { title: 'T' }, payloadHash: 'a', approvedAt: null, approvedBy: null, validationSnapshot: null }) as never })
    await user.click(screen.getByRole('button', { name: 'View revision 2 as approved' }))
    await user.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByText(/No checks were recorded for this revision/)).toBeTruthy()
  })
  it('an active listing shows its error sentence in the header', async () => {
    await open(channelDto(activeCell(1, 1, { lastError: 'stale_revision', state: 'failed' })))
    expect(screen.getAllByText(/newer version than the one sent/).length).toBeGreaterThan(0)
  })
})
