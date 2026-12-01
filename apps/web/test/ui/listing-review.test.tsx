// @vitest-environment jsdom
// Fixes from the frontend review of the M04 listing matrix: each test failed before its fix.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ChannelPanel } from '../../src/components/app/channel-panel'
import { ListingsToolbar } from '../../src/components/app/listings-toolbar'
import { ListingsScreen } from '../../src/components/screens/listings-view'
import { withListingFilters, type ListingsSearch } from '../../src/lib/listings'
import type { CellDto } from '../../src/server/listing-dto'
import { byLabel, renderInRouter } from './dom'
import { activeCell, batch, cell, channelDto, column, fakeApi, ids, matrix, result, row, unpreparedCell } from './listing-fixtures'
import { renderScreen, renderWithProvider, serve } from './listing-dom'

const isOff = (b: HTMLElement) => (b as HTMLButtonElement).disabled || b.getAttribute('aria-disabled') === 'true'
const columns = [column(1, { displayName: 'Harbour Market' }), column(2, { displayName: 'Craft Corner' })]
const c11 = cell(1, 1, 'draft')
const draftRows = () => [row(1, [c11, cell(1, 2, 'draft')])]
const intent = (status: 'pending' | 'in_progress' | 'uncertain') => ({ command: 'publish' as const, status, code: null, completedAt: null })

async function openPublishDialog(api: ReturnType<typeof fakeApi>) {
  const { container } = await renderScreen(api)
  const user = userEvent.setup()
  await user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Harbour Market/ }))
  await user.click(screen.getByRole('button', { name: 'Publish selected' }))
  const dialog = await screen.findByRole('dialog')
  return { user, dialog, container }
}
const dialogApi = (over: Parameters<typeof fakeApi>[0] = {}) => fakeApi({
  matrix: vi.fn(serve(matrix(columns, draftRows()))) as never,
  preview: vi.fn(async () => ({ results: [result(c11, 'would_queue')] })) as never,
  request: vi.fn(async () => ({ batchId: ids.batch, results: [result(c11, 'queued')] })) as never,
  batch: vi.fn(async () => batch([{ intentId: 'i1', listingId: c11.listingId, command: 'publish', status: 'pending', code: null, attempts: 0, completedAt: null }], false)) as never,
  ...over,
})

describe('1. account health', () => {
  it('unknown health is a warning badge; healthy shows nothing; a health from a newer server is not quiet either', async () => {
    const cols = [column(1, { displayName: 'Harbour Market', health: 'unknown' }), column(2, { displayName: 'Craft Corner', health: 'healthy' }), column(3, { displayName: 'Third Shop', health: 'brand_new_health' })]
    await renderScreen(fakeApi({ matrix: serve(matrix(cols, [row(1, [activeCell(1, 1), activeCell(1, 2), activeCell(1, 3)])])) as never }))
    const table = await screen.findByRole('table')
    const heads = within(table).getAllByRole('columnheader')
    const badge = within(heads[1]!).getByText('Connection not checked')
    expect(badge.className).toMatch(/yellow/)
    expect(within(heads[2]!).queryByText(/Connection|reconnect/i)).toBeNull()
    expect(within(heads[3]!).getByText('Connection not checked')).toBeTruthy()
  })
})

describe('2. cells do not stay "queued" when the dialog closes early or nobody is watching', () => {
  it('closing the dialog before the batch finished reads the matrix again', async () => {
    const api = dialogApi()
    const { user, dialog } = await openPublishDialog(api)
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    await within(dialog).findByRole('list', { name: 'Result for each listing' })
    const before = (api.matrix as ReturnType<typeof vi.fn>).mock.calls.length
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect((api.matrix as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(before))
  })

  it('while a cell shows a queued operation the matrix is read again until the server settles it', async () => {
    let n = 0
    const open = cell(1, 1, 'publishing', { lastIntent: intent('pending') })
    const settled = activeCell(1, 1)
    const api = fakeApi({ matrix: (async (input: { pageSize?: number }) => matrix(columns, [row(1, [++n < 4 || input.pageSize === 1 ? open : settled, unpreparedCell(1, 2)])])) as never })
    await renderScreen(api)
    expect(await screen.findByText(/Publish queued\./)).toBeTruthy()
    await waitFor(() => expect(screen.queryByText(/Publish queued\./)).toBeNull(), { timeout: 3000 })
    expect(screen.getAllByText('Active').length).toBeGreaterThan(0)
  })

  it('does not poll a matrix with nothing open', async () => {
    const api = fakeApi({ matrix: vi.fn(serve(matrix(columns, draftRows()))) as never })
    await renderScreen(api)
    await screen.findByRole('table')
    const calls = (api.matrix as ReturnType<typeof vi.fn>).mock.calls.length
    await act(async () => { await new Promise((r) => setTimeout(r, 120)) })
    expect((api.matrix as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls)
  })
})

describe('3. polling gives up after consecutive failures only', () => {
  it('failures separated by successes never add up to giving up', async () => {
    const failure = () => { throw new Error('internal_error') }
    const pending = batch([{ intentId: 'i1', listingId: c11.listingId, command: 'publish', status: 'pending', code: null, attempts: 0, completedAt: null }], false)
    const done = batch([{ intentId: 'i1', listingId: c11.listingId, command: 'publish', status: 'succeeded', code: null, attempts: 1, completedAt: '2026-12-01T10:00:00.000Z' }], true)
    // 8 failures in total (more than the 5 that used to stop polling), never 5 in a row
    const script = [failure, failure, failure, failure, () => pending, failure, failure, failure, failure, () => pending, () => done]
    let i = 0
    const api = dialogApi({ batch: vi.fn(async () => script[Math.min(i++, script.length - 1)]!()) as never })
    const { user, dialog } = await openPublishDialog(api)
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    await within(dialog).findByText(/Finished: 1 of 1 settled/, undefined, { timeout: 4000 })
    expect(i).toBeGreaterThanOrEqual(script.length)
  })

  it('five failures in a row stop polling and say so', async () => {
    const api = dialogApi({ batch: vi.fn(async () => { throw new Error('internal_error') }) as never })
    const { user, dialog } = await openPublishDialog(api)
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    await within(dialog).findByText(/Still waiting on/, undefined, { timeout: 4000 })
    const calls = (api.batch as ReturnType<typeof vi.fn>).mock.calls.length
    expect(calls).toBe(5)
    await act(async () => { await new Promise((r) => setTimeout(r, 120)) })
    expect((api.batch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls)
  })
})

describe('channel panel: one operation at a time (4) and an approval that cannot refresh (5)', () => {
  const stale = () => cell(1, 1, 'draft', {
    approval: { ...cell(1, 1, 'draft').approval, status: 'stale', currentPayloadHash: 'c'.repeat(64) },
    actions: [{ action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'validate', allowed: true, reasons: [] }, { action: 'approve', allowed: true, reasons: [] }, { action: 'publish', allowed: false, reasons: ['approval_stale'] }, { action: 'update', allowed: false, reasons: ['not_active'] }, { action: 'delist', allowed: false, reasons: ['not_active'] }, { action: 'retry', allowed: false, reasons: ['nothing_failed'] }, { action: 'open', allowed: false, reasons: ['no_external_url'] }],
  })
  const LABEL = 'P-1 Brass holder on Harbour Market'
  async function open(channel = channelDto(stale()), over: Parameters<typeof fakeApi>[0] = {}) {
    const api = fakeApi({ channel: vi.fn(async () => channel) as never, ...over })
    await renderWithProvider(<ChannelPanel listingId={channel.listing.id} label={LABEL} onClose={vi.fn()} />, api)
    await screen.findByRole('textbox', { name: /^Title/ })
    return { api, user: userEvent.setup() }
  }
  const approved = { results: [{ listingId: ids.listing(1, 1), decision: 'approved' as const, revisionId: 'r3', revisionNumber: 3, code: null, currentPayloadHash: 'c'.repeat(64), issues: [] }] }

  it('while checks run, Approve and Run checks are off; the result lands on top of the current panel', async () => {
    let release: (v: unknown) => void = () => {}
    const { api, user } = await open(undefined, { validate: vi.fn(() => new Promise((r) => { release = r })) as never })
    await user.click(screen.getByRole('button', { name: 'Run checks again' }))
    expect(isOff(screen.getByRole('button', { name: 'Approve current content' }))).toBe(true)
    expect(isOff(screen.getByRole('button', { name: 'Run checks again' }))).toBe(true)
    expect(api.approve).not.toHaveBeenCalled()
    await act(async () => { release({ items: [cell(1, 1, 'draft')] }) })
    expect(await screen.findByText(/Checks refreshed/)).toBeTruthy()
    expect(isOff(screen.getByRole('button', { name: 'Run checks again' }))).toBe(false)
  })

  it('while saving, checks and Approve are off', async () => {
    let release: (v: unknown) => void = () => {}
    const { user } = await open(channelDto(cell(1, 1, 'draft')), { updateOverrides: vi.fn(() => new Promise((r) => { release = r })) as never })
    await user.type(screen.getByRole('textbox', { name: /^Title/ }), 'A')
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    await waitFor(() => expect((screen.getByRole('textbox', { name: /^Title/ }) as HTMLInputElement).readOnly).toBe(true))
    expect(isOff(screen.getByRole('button', { name: 'Run checks again' }))).toBe(true)
    expect(isOff(screen.getByRole('button', { name: 'Approve current content' }))).toBe(true)
    await act(async () => { release({ ok: false, code: 'invalid_override', issues: [] }) })
  })

  it('while approving, checks and Save are off', async () => {
    let release: (v: unknown) => void = () => {}
    const { api, user } = await open(undefined, { approve: vi.fn(() => new Promise((r) => { release = r })) as never })
    await user.click(screen.getByRole('button', { name: 'Approve current content' }))
    expect(isOff(screen.getByRole('button', { name: 'Run checks again' }))).toBe(true)
    expect(isOff(screen.getByRole('button', { name: 'Save overrides' }))).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Run checks again' }))
    expect(api.validate).not.toHaveBeenCalled()
    api.channel.mockResolvedValue(channelDto(cell(1, 1, 'draft')))
    await act(async () => { release(approved) })
    expect(await screen.findByText('Revision 3 approved')).toBeTruthy()
  })

  it('a failed refresh AFTER a successful approval is not shown as an approval error', async () => {
    const { api, user } = await open(undefined, { approve: vi.fn(async () => approved) as never })
    api.channel.mockRejectedValue(new Error('internal_error'))
    await user.click(screen.getByRole('button', { name: 'Approve current content' }))
    expect(await screen.findByText('Approved. The panel could not refresh')).toBeTruthy()
    const section = document.getElementById('channel-approval')!.closest('section')!
    expect(within(section).queryByText(/Something went wrong on our side/)).toBeNull()
    expect(within(section).queryByText(/Not approved/)).toBeNull()
    expect(api.approve).toHaveBeenCalledTimes(1)
    // the channel query is asked again (invalidated), the approval is not repeated
    await waitFor(() => expect(api.channel.mock.calls.length).toBeGreaterThan(2))
    expect(api.approve).toHaveBeenCalledTimes(1)
  })
})

describe('6. the delist reason is fixed after the first attempt', () => {
  it('a retry after a network error sends the same batch id AND the same reason; the reason cannot be edited in between', async () => {
    const live = activeCell(2, 1)
    const request = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({ batchId: ids.batch, results: [result(live, 'queued', [], 'end')] })
    const api = fakeApi({ matrix: serve(matrix(columns, [row(2, [live, unpreparedCell(2, 2)])])) as never, preview: vi.fn(async () => ({ results: [result(live, 'would_queue', [], 'end')] })) as never, request: request as never })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^Delist P-2/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Delist this listing' })
    const reason = await within(dialog).findByRole('combobox', { name: /Why are you ending it/ })
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: delist 1 listing' }))
    await within(dialog).findByRole('alert')
    fireEvent.change(reason, { target: { value: 'out_of_stock' } })
    expect((reason as HTMLSelectElement).value).toBe('owner_request')
    expect(reason.getAttribute('aria-readonly')).toBe('true')
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: delist 1 listing' }))
    await within(dialog).findByRole('list', { name: 'Result for each listing' })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1]![0]).toEqual(request.mock.calls[0]![0])
  })
})

describe('7. selection belongs to what is on screen', () => {
  it('closing the dialog after a send clears the selection; closing a preview keeps it', async () => {
    const api = dialogApi()
    const { user, dialog } = await openPublishDialog(api)
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('region', { name: 'Selected listings' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Publish selected' }))
    const again = await screen.findByRole('dialog')
    await user.click(await within(again).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    await within(again).findByRole('list', { name: 'Result for each listing' })
    await user.click(within(again).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByRole('region', { name: 'Selected listings' })).toBeNull()
  })

  it('a changed filter, page or view starts with nothing selected', async () => {
    function Harness() {
      const [search, setSearch] = useState<ListingsSearch>({})
      return <ListingsScreen search={search} go={(next) => setSearch(next)} change={(patch) => setSearch((s) => withListingFilters(s, patch))} breakpoint="lg" />
    }
    const api = fakeApi({ matrix: vi.fn(serve(matrix(columns, draftRows(), { total: 80, pageCount: 4 }))) as never, flat: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 25, pageCount: 0 })) as never })
    await renderWithProvider(<Harness />, api)
    const user = userEvent.setup()
    const select = async () => user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Harbour Market/ }))
    await select()
    expect(screen.getByRole('region', { name: 'Selected listings' })).toBeTruthy()
    await user.selectOptions(byLabel('Drift'), 'drifted')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Selected listings' })).toBeNull())
    await select()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Selected listings' })).toBeNull())
    await select()
    await user.click(screen.getByRole('tab', { name: 'Flat list' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Selected listings' })).toBeNull())
  })

  it('names the cap before anything is selected', async () => {
    await renderScreen(fakeApi({ matrix: serve(matrix(columns, draftRows())) as never }))
    await screen.findByRole('table')
    expect(screen.getByText(/Select up to 200 listings at a time/)).toBeTruthy()
  })
})

describe('8. values from a newer server never crash the screen', () => {
  it('an unknown state, approval, command, action and health read as "not confirmed" warnings', async () => {
    const odd = cell(1, 1, 'brand_new_state' as never, {
      approval: { ...cell(1, 1, 'draft').approval, status: 'weird' as never },
      lastIntent: { command: 'mystery' as never, status: 'pending', code: null, completedAt: null },
      actions: [{ action: 'teleport' as never, allowed: true, reasons: [] }, { action: 'retry', allowed: true, reasons: [], command: 'mystery' as never }, { action: 'delist', allowed: true, reasons: [] }],
    })
    await renderScreen(fakeApi({ matrix: serve(matrix([columns[0]!], [row(1, [odd])])) as never }))
    const table = await screen.findByRole('table')
    const state = within(table).getByText('Unknown', { selector: 'span' })
    expect(state.className).toMatch(/yellow/)
    expect(within(table).getByText(/Not confirmed with the marketplace/)).toBeTruthy()
    const approval = within(table).getByText('Approval not confirmed')
    expect(approval.className).toMatch(/yellow/)
    expect(within(table).getByText('An operation queued.')).toBeTruthy()
    expect(within(table).queryByRole('button', { name: /Teleport|undefined|Retry/ })).toBeNull()
    expect(within(table).getByRole('button', { name: /^Delist/ })).toBeTruthy()
  })

  it('an unknown batch status or decision is a warning badge, not gray', async () => {
    const api = dialogApi({
      request: vi.fn(async () => ({ batchId: ids.batch, results: [{ ...result(c11, 'queued'), decision: 'strange' as never }] })) as never,
      batch: vi.fn(async () => batch([{ intentId: 'i1', listingId: c11.listingId, command: 'publish', status: 'paused', code: null, attempts: 0, completedAt: null }], false)) as never,
    })
    const { user, dialog } = await openPublishDialog(api)
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    const list = await within(dialog).findByRole('list', { name: 'Result for each listing' })
    const badge = await within(list).findByText('Not confirmed')
    expect(badge.className).toMatch(/yellow/)
  })

  it('an unknown revision status in the channel panel does not crash', async () => {
    const revision = { id: 'r9', revisionNumber: 9, productVersion: 1, payloadHash: 'a'.repeat(64), approvedAt: null, approvedBy: null, status: 'quantum' as never, isPublished: false, validation: null }
    const channel = channelDto(cell(1, 1, 'draft'), { revisions: [revision] })
    await renderWithProvider(<ChannelPanel listingId={channel.listing.id} label="P-1" onClose={vi.fn()} />, fakeApi({ channel: vi.fn(async () => channel) as never }))
    expect((await screen.findByText('Status not confirmed')).className).toMatch(/yellow/)
  })
})

describe('9. no dead or false controls', () => {
  it('Retry that is allowed but carries no command is not rendered', async () => {
    const failed = cell(1, 1, 'failed', { lastError: 'rate_limited', actions: [{ action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'retry', allowed: true, reasons: [] }] })
    await renderScreen(fakeApi({ matrix: serve(matrix([columns[0]!], [row(1, [failed])])) as never }))
    await screen.findByRole('table')
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull()
  })

  it('a blocked "open" with a real reason shows the reason and no live link', async () => {
    const blocked = activeCell(1, 1, { actions: [{ action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'open', allowed: false, reasons: ['account_reauth_required'] }] })
    await renderScreen(fakeApi({ matrix: serve(matrix([columns[0]!], [row(1, [blocked])])) as never }))
    const table = await screen.findByRole('table')
    expect(within(table).queryByRole('link', { name: /Open on marketplace/ })).toBeNull()
    expect(within(table).getByText(/must be reconnected/)).toBeTruthy()
  })

  it('an address that is not http(s) is never a link', async () => {
    const bad = activeCell(1, 1, { externalUrl: 'javascript:alert(1)' })
    await renderScreen(fakeApi({ matrix: serve(matrix([columns[0]!], [row(1, [bad])])) as never }))
    const table = await screen.findByRole('table')
    expect(within(table).queryByRole('link', { name: /Open on marketplace/ })).toBeNull()
  })
})

describe('10. focus', () => {
  it('after Confirm the dialog moves to the results and focus goes to their heading, not to the page', async () => {
    const api = dialogApi()
    const { user, dialog } = await openPublishDialog(api)
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    const heading = await within(dialog).findByRole('heading', { name: 'Results' })
    await waitFor(() => expect(document.activeElement).toBe(heading))
  })

  it('closing the results after a send (the selection and its bulk bar are gone) returns focus to the listing the owner worked on, not to the page', async () => {
    const { user, dialog } = await openPublishDialog(dialogApi())
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    await within(dialog).findByRole('list', { name: 'Result for each listing' })
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Channel settings and checks for P-1 Candle holder 1 on Harbour Market/ })))
  })

  it('a version conflict moves focus to its heading', async () => {
    const base = channelDto(cell(1, 1, 'draft'))
    const latest = { ...channelDto(cell(1, 1, 'draft')), listing: { ...base.listing, version: 4 }, fields: base.fields.map((f) => (f.field === 'title' ? { ...f, override: 'Theirs', overridden: true, effective: 'Theirs' } : f)) }
    const api = fakeApi({ channel: vi.fn(async () => base) as never, updateOverrides: vi.fn(async () => ({ ok: false as const, code: 'version_conflict' as const, latest })) as never })
    await renderWithProvider(<ChannelPanel listingId={base.listing.id} label="P-1" onClose={vi.fn()} />, api)
    const user = userEvent.setup()
    await user.type(await screen.findByRole('textbox', { name: /^Title/ }), 'Mine')
    await user.click(screen.getByRole('button', { name: 'Save overrides' }))
    const heading = await screen.findByRole('heading', { name: 'This listing changed since you opened it' })
    await waitFor(() => expect(document.activeElement).toBe(heading))
  })

  it('after an approval removed the Approve button that opened the panel, focus returns to that cell\'s Channel settings button', async () => {
    const stale: CellDto = cell(3, 1, 'draft', { approval: { ...cell(3, 1, 'draft').approval, status: 'stale' }, actions: [{ action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'validate', allowed: true, reasons: [] }, { action: 'approve', allowed: true, reasons: [] }] })
    const done: CellDto = cell(3, 1, 'draft', { actions: [{ action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'validate', allowed: true, reasons: [] }, { action: 'approve', allowed: false, reasons: ['approval_current'] }] })
    let approvedYet = false
    const api = fakeApi({
      matrix: (async (input: { pageSize?: number }) => { const m = matrix([columns[0]!], [row(3, [approvedYet ? done : stale])]); return input.pageSize === 1 ? m : m }) as never,
      channel: vi.fn(async () => channelDto(approvedYet ? done : stale)) as never,
      approve: vi.fn(async () => { approvedYet = true; return { results: [{ listingId: stale.listingId!, decision: 'approved' as const, revisionId: 'r3', revisionNumber: 3, code: null, currentPayloadHash: 'c'.repeat(64), issues: [] }] } }) as never,
    })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^Approve P-3/ }))
    await user.click(await screen.findByRole('button', { name: 'Approve current content' }))
    await screen.findByText('Revision 3 approved')
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Approve P-3/ })).toBeNull())
    await user.click(screen.getByRole('button', { name: 'Close channel settings' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Channel settings and checks for P-3/ })))
  })
})

describe('11 to 14. labels, targets, controls and tabs', () => {
  it('the header "select all" checkbox name contains its visible text (WCAG 2.5.3) and still says which account', async () => {
    await renderScreen(fakeApi({ matrix: serve(matrix(columns, draftRows())) as never }))
    const boxes = await screen.findAllByRole('checkbox', { name: /Select all on this page/ })
    expect(boxes).toHaveLength(2)
    for (const box of boxes) {
      const visible = box.closest('label')!.textContent!.trim()
      expect(visible).toBe('Select all on this page')
      expect(box.getAttribute('aria-label')).toContain(visible)
    }
    expect(boxes[0]!.getAttribute('aria-label')).toMatch(/Harbour Market/)
  })

  it('link-style controls keep a 24px target (inline link and Channel settings, Clear filters, Clear selection)', async () => {
    const api = fakeApi({ matrix: serve(matrix(columns, [row(1, [activeCell(1, 1), cell(1, 2, 'draft')])])) as never })
    await renderScreen(api, { search: { state: 'active' } })
    const table = await screen.findByRole('table')
    expect(within(table).getByRole('link', { name: /Open on marketplace/ }).className).toMatch(/min-h-6/)
    expect(within(table).getAllByRole('button', { name: /^Channel settings/ })[0]!.className).toMatch(/min-h-6/)
    expect(within(table).getByRole('link', { name: 'Candle holder 1' }).className).toMatch(/min-h-6/)
    expect(within(table).getAllByRole('checkbox', { name: /^Select all on this page/ })[0]!.closest('label')!.className).toMatch(/min-h-6/)
    expect(screen.getByRole('button', { name: 'Clear all filters' }).className).toMatch(/min-h-6/)
    await userEvent.setup().click(within(table).getAllByRole('checkbox', { name: /^Select P-1/ })[0]!)
    expect(screen.getByRole('button', { name: 'Clear selection' }).className).toMatch(/min-h-6/)
  })

  it('"Reset to inherited" keeps a 24px target in the channel panel', async () => {
    const channel = channelDto(cell(1, 1, 'draft'))
    await renderWithProvider(<ChannelPanel listingId={channel.listing.id} label="P-1" onClose={vi.fn()} />, fakeApi({ channel: vi.fn(async () => channel) as never }))
    expect((await screen.findByRole('button', { name: 'Reset Title to inherited' })).className).toMatch(/min-h-6/)
  })

  it('aria-controls only names an element that exists', async () => {
    await renderInRouter(<ListingsToolbar search={{}} accounts={columns} onChange={vi.fn()} onClear={vi.fn()} breakpoint="base" />)
    const button = screen.getByRole('button', { name: 'Filters' })
    expect(button.getAttribute('aria-controls')).toBeNull()
    await userEvent.setup().click(button)
    const id = button.getAttribute('aria-controls')
    expect(id).toBeTruthy()
    expect(document.getElementById(id!)).not.toBeNull()
  })

  it('arrow keys on the view tabs replace the history entry instead of pushing one per keypress', async () => {
    const { change } = await renderScreen(fakeApi({ matrix: serve(matrix(columns, draftRows())) as never }))
    await screen.findByRole('table')
    const user = userEvent.setup()
    screen.getByRole('tab', { name: 'Matrix' }).focus()
    await user.keyboard('{ArrowRight}')
    expect(change).toHaveBeenCalledWith({ view: 'flat' }, { replace: true })
  })
})
