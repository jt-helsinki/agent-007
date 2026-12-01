// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axeViolations } from './dom'
import { activeCell, batch, cell, column, fakeApi, ids, matrix, result, row, unpreparedCell } from './listing-fixtures'
import { renderScreen, serve } from './listing-dom'
import type { MatrixRowDto } from '../../src/server/listing-dto'

const columns = [column(1, { displayName: 'Harbour Market' }), column(2, { displayName: 'Craft Corner' })]
const c11 = cell(1, 1, 'draft')
const c12 = cell(1, 2, 'draft', { actions: cell(1, 2, 'draft').actions.map((a) => (a.action === 'publish' ? { ...a, allowed: false, reasons: ['approval_stale'] } : a)) })
const draftRows = (): MatrixRowDto[] => [row(1, [c11, c12]), row(2, [activeCell(2, 1), unpreparedCell(2, 2)])]
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

async function selectTwo(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Harbour Market/ }))
  await user.click(screen.getByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Craft Corner/ }))
}

describe('selection and the bulk bar', () => {
  it('selects listings explicitly, names the scope per account, clears, and has no checkbox where nothing is prepared', async () => {
    await renderScreen(fakeApi({ matrix: serve(matrix(columns, draftRows())) as never }))
    const user = userEvent.setup()
    await selectTwo(user)
    const bar = screen.getByRole('region', { name: 'Selected listings' })
    expect(bar.textContent).toMatch(/2 listings selected \(1 on Craft Corner, 1 on Harbour Market\)/)
    expect(screen.queryByRole('checkbox', { name: /Select P-2 .* on Craft Corner/ })).toBeNull()
    await user.click(within(bar).getByRole('button', { name: 'Clear selection' }))
    expect(screen.queryByRole('region', { name: 'Selected listings' })).toBeNull()
  })
  it('the column checkbox selects every prepared listing of that account on the page', async () => {
    await renderScreen(fakeApi({ matrix: serve(matrix(columns, draftRows())) as never }))
    await userEvent.setup().click(await screen.findByRole('checkbox', { name: /^Select all on this page, Harbour Market$/ }))
    expect(screen.getByRole('region', { name: 'Selected listings' }).textContent).toMatch(/2 listings selected \(2 on Harbour Market\)/)
  })
})

describe('preview, confirm, results', () => {
  it('previews per target with the reasons, sends only what can be queued, once, with one batch id, and shows every target result', async () => {
    const api = fakeApi({
      matrix: vi.fn(serve(matrix(columns, draftRows()))) as never,
      preview: vi.fn(async () => ({ results: [result(c11, 'would_queue'), result(c12, 'refused', [{ code: 'approval_stale' }, { code: 'missing_channel_fields', fields: ['category'] }])] })) as never,
      request: vi.fn(async () => ({ batchId: ids.batch, results: [result(c11, 'queued')] })) as never,
      batch: vi.fn(async () => batch([{ intentId: 'i1', listingId: c11.listingId, command: 'publish', status: 'in_progress', code: null, attempts: 0, completedAt: null }], false)) as never,
    })
    const { container } = await renderScreen(api)
    const user = userEvent.setup()
    await selectTwo(user)
    await user.click(screen.getByRole('button', { name: 'Publish selected' }))
    const dialog = await screen.findByRole('dialog', { name: 'Publish 2 listings' })
    expect(api.preview).toHaveBeenCalledWith({ command: 'publish', targets: [{ listingId: c11.listingId }, { listingId: c12.listingId }] })
    expect(await within(dialog).findByText(/1 of 2 can be queued, 1 cannot. Nothing is sent until you confirm./)).toBeTruthy()
    expect(within(dialog).getByText(/The approval is out of date/)).toBeTruthy()
    expect(within(dialog).getByText(/These fields are blank: category/)).toBeTruthy()
    expect(within(dialog).getByText('Not possible')).toBeTruthy()
    expect(api.request).not.toHaveBeenCalled()
    expect(await axeViolations(document.body, false)).toEqual([])
    expect(await axeViolations(document.body, true)).toEqual([])

    const confirm = within(dialog).getByRole('button', { name: 'Confirm: publish 1 listing' })
    await user.dblClick(confirm)
    await waitFor(() => expect(within(dialog).getByRole('list', { name: 'Result for each listing' })).toBeTruthy())
    expect(api.request).toHaveBeenCalledTimes(1)
    expect(api.request).toHaveBeenCalledWith({ command: 'publish', targets: [{ listingId: c11.listingId }], batchId: expect.stringMatching(uuid) })
    const list = within(dialog).getByRole('list', { name: 'Result for each listing' })
    expect(await within(list).findByText('In progress')).toBeTruthy()
    expect(within(list).getByText('Not sent')).toBeTruthy()
    expect(within(list).getByText(/The approval is out of date/)).toBeTruthy()
    // the matrix behind the dialog is asked again, and only its answer changes a cell
    await waitFor(() => expect((api.matrix as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(2))
  })

  it('polls until every target settles, shows a failure beside a success, then stops polling', async () => {
    const items = (second: 'in_progress' | 'failed') => [
      { intentId: 'i1', listingId: c11.listingId, command: 'publish' as const, status: 'succeeded', code: null, attempts: 1, completedAt: '2026-12-01T10:00:00.000Z' },
      { intentId: 'i2', listingId: c12.listingId, command: 'publish' as const, status: second, code: second === 'failed' ? 'validation_rejected' : null, attempts: 1, completedAt: null },
    ]
    let n = 0
    const api = fakeApi({
      matrix: serve(matrix(columns, draftRows())) as never,
      preview: vi.fn(async () => ({ results: [result(c11, 'would_queue'), result(c12, 'would_queue')] })) as never,
      request: vi.fn(async () => ({ batchId: ids.batch, results: [result(c11, 'queued'), result(c12, 'queued')] })) as never,
      batch: vi.fn(async () => (++n < 3 ? batch(items('in_progress'), false) : batch(items('failed'), true))) as never,
    })
    await renderScreen(api)
    const user = userEvent.setup()
    await selectTwo(user)
    await user.click(screen.getByRole('button', { name: 'Publish selected' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 2 listings' }))
    const list = await within(dialog).findByRole('list', { name: 'Result for each listing' })
    await waitFor(() => expect(within(list).getByText('Failed')).toBeTruthy(), { timeout: 3000 })
    expect(within(list).getByText('Done')).toBeTruthy()
    expect(within(list).getByText(/The marketplace rejected the content/)).toBeTruthy()
    expect(list.textContent).not.toContain('validation_rejected')
    expect(within(dialog).getByText(/Finished: 2 of 2 settled/)).toBeTruthy()
    const calls = (api.batch as ReturnType<typeof vi.fn>).mock.calls.length
    await act(async () => { await new Promise((r) => setTimeout(r, 120)) })
    expect((api.batch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls)
    expect(api.batch).toHaveBeenCalledWith(ids.batch)
  })

  it('shows an uncertain outcome as being checked, never as failed or done', async () => {
    const api = fakeApi({
      matrix: serve(matrix(columns, draftRows())) as never,
      preview: vi.fn(async () => ({ results: [result(c11, 'would_queue')] })) as never,
      request: vi.fn(async () => ({ batchId: ids.batch, results: [result(c11, 'queued')] })) as never,
      batch: vi.fn(async () => batch([{ intentId: 'i1', listingId: c11.listingId, command: 'publish', status: 'uncertain', code: 'timeout_after_write', attempts: 1, completedAt: null }], false)) as never,
    })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Harbour Market/ }))
    await user.click(screen.getByRole('button', { name: 'Publish selected' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    const list = await within(dialog).findByRole('list', { name: 'Result for each listing' })
    expect(await within(list).findByText('Checking the outcome')).toBeTruthy()
    expect(within(list).queryByText('Failed')).toBeNull()
    expect(within(list).queryByText('Done')).toBeNull()
    expect(within(dialog).getByText(/Waiting for the marketplaces/)).toBeTruthy()
  })

  it('stops polling when the dialog is closed', async () => {
    const api = fakeApi({
      matrix: serve(matrix(columns, draftRows())) as never,
      preview: vi.fn(async () => ({ results: [result(c11, 'would_queue')] })) as never,
      request: vi.fn(async () => ({ batchId: ids.batch, results: [result(c11, 'queued')] })) as never,
      batch: vi.fn(async () => batch([{ intentId: 'i1', listingId: c11.listingId, command: 'publish', status: 'pending', code: null, attempts: 0, completedAt: null }], false)) as never,
    })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Harbour Market/ }))
    await user.click(screen.getByRole('button', { name: 'Publish selected' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    await waitFor(() => expect((api.batch as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1))
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const calls = (api.batch as ReturnType<typeof vi.fn>).mock.calls.length
    await act(async () => { await new Promise((r) => setTimeout(r, 120)) })
    expect((api.batch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls)
  })

  it('a network failure on confirm keeps the dialog, and pressing confirm again reuses the SAME batch id', async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ batchId: ids.batch, results: [result(c11, 'queued')] })
    const api = fakeApi({
      matrix: serve(matrix(columns, draftRows())) as never,
      preview: vi.fn(async () => ({ results: [result(c11, 'would_queue')] })) as never,
      request: request as never,
      batch: vi.fn(async () => batch([{ intentId: 'i1', listingId: c11.listingId, command: 'publish', status: 'succeeded', code: null, attempts: 1, completedAt: null }], true)) as never,
    })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Harbour Market/ }))
    await user.click(screen.getByRole('button', { name: 'Publish selected' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' }))
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/Could not reach the server/)
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: publish 1 listing' }))
    await within(dialog).findByRole('list', { name: 'Result for each listing' })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[0]![0].batchId).toBe(request.mock.calls[1]![0].batchId)
  })

  it('Escape closes the preview without sending anything; confirm works from the keyboard', async () => {
    const api = fakeApi({
      matrix: serve(matrix(columns, draftRows())) as never,
      preview: vi.fn(async () => ({ results: [result(c11, 'would_queue')] })) as never,
      request: vi.fn(async () => ({ batchId: ids.batch, results: [result(c11, 'queued')] })) as never,
    })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Harbour Market/ }))
    await user.click(screen.getByRole('button', { name: 'Update selected' }))
    await screen.findByRole('dialog', { name: 'Update this listing' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.request).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Update selected' }))
    const dialog = await screen.findByRole('dialog')
    const confirm = await within(dialog).findByRole('button', { name: 'Confirm: update 1 listing' })
    confirm.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1))
  })

  it('nothing to queue: no confirm is possible and the dialog says so', async () => {
    const api = fakeApi({ matrix: serve(matrix(columns, draftRows())) as never, preview: vi.fn(async () => ({ results: [result(c12, 'refused', [{ code: 'approval_stale' }])] })) as never })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Craft Corner/ }))
    await user.click(screen.getByRole('button', { name: 'Publish selected' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/Nothing can be queued/)).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: /^Confirm/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('a preview that fails to load says so with the public message and offers no confirm', async () => {
    const api = fakeApi({ matrix: serve(matrix(columns, draftRows())) as never, preview: vi.fn(async () => { throw new Error('invalid_input') }) as never })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Craft Corner/ }))
    await user.click(screen.getByRole('button', { name: 'Publish selected' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Could not check these listings')).toBeTruthy()
    expect(within(dialog).getByText(/Some of the values were not accepted/)).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: /^Confirm/ })).toBeNull()
    expect(api.request).not.toHaveBeenCalled()
  })

  it('two presses of Confirm in the SAME tick (before any re-render) send ONE request', async () => {
    let release: (v: unknown) => void = () => {}
    const request = vi.fn(() => new Promise((r) => { release = r }))
    const api = fakeApi({
      matrix: serve(matrix(columns, draftRows())) as never,
      preview: vi.fn(async () => ({ results: [result(c11, 'would_queue')] })) as never,
      request: request as never,
    })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: /^Select P-1 Candle holder 1 on Harbour Market/ }))
    await user.click(screen.getByRole('button', { name: 'Publish selected' }))
    const dialog = await screen.findByRole('dialog')
    const confirm = await within(dialog).findByRole('button', { name: 'Confirm: publish 1 listing' })
    // fireEvent inside ONE act: React cannot re-render (and disable the button) between the two clicks, so only the guard in the handler stops the second.
    act(() => { fireEvent.click(confirm); fireEvent.click(confirm) })
    expect(request).toHaveBeenCalledTimes(1)
    await act(async () => { release({ batchId: ids.batch, results: [result(c11, 'queued')] }) })
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('delist', () => {
  it('names the target and the effect, asks the reason, and sends it', async () => {
    const live = activeCell(2, 1)
    const api = fakeApi({
      matrix: serve(matrix(columns, draftRows())) as never,
      preview: vi.fn(async () => ({ results: [result(live, 'would_queue', [], 'end')] })) as never,
      request: vi.fn(async () => ({ batchId: ids.batch, results: [result(live, 'queued', [], 'end')] })) as never,
    })
    await renderScreen(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^Delist P-2 Candle holder 2 on Harbour Market/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Delist this listing' })
    expect(await within(dialog).findByText(/ends the live listing on the marketplace/i)).toBeTruthy()
    expect(within(dialog).getAllByText(/P-2 Candle holder 2 on Harbour Market/).length).toBeGreaterThan(0)
    await user.selectOptions(within(dialog).getByRole('combobox', { name: /Why are you ending it/ }), 'Sold elsewhere')
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: delist 1 listing' }))
    await waitFor(() => expect(api.request).toHaveBeenCalledWith({ command: 'delist', targets: [{ listingId: live.listingId }], reason: 'sold_elsewhere', batchId: expect.stringMatching(uuid) }))
  })
})

describe('single cell commands and prepare', () => {
  it('Retry repeats the failed command from the cell', async () => {
    const failed = cell(2, 1, 'failed', { lastError: 'rate_limited', actions: [{ action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'retry', allowed: true, reasons: [], command: 'publish' }] })
    const api = fakeApi({ matrix: serve(matrix(columns, [row(2, [failed, unpreparedCell(2, 2)])])) as never, preview: vi.fn(async () => ({ results: [result(failed, 'would_queue')] })) as never })
    await renderScreen(api)
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Retry publish P-2/ }))
    await screen.findByRole('dialog', { name: 'Publish this listing' })
    expect(api.preview).toHaveBeenCalledWith({ command: 'publish', targets: [{ listingId: failed.listingId }] })
  })

  it('Prepare creates the empty listing for that account only and says it is not published', async () => {
    const api = fakeApi({
      matrix: vi.fn(serve(matrix(columns, draftRows()))) as never,
      prepare: vi.fn(async () => ({ results: [{ accountId: ids.acc(2), decision: 'created' as const, listingId: ids.listing(2, 2), code: null }] })) as never,
    })
    await renderScreen(api)
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Prepare P-2 Candle holder 2 on Craft Corner/ }))
    await waitFor(() => expect(api.prepare).toHaveBeenCalledWith({ productId: unpreparedCell(2, 2).productId, accountIds: [ids.acc(2)] }))
    expect(await screen.findByText('Listing prepared')).toBeTruthy()
    expect(screen.getByText(/It is not published/)).toBeTruthy()
  })

  it('a refused prepare shows the reason in words', async () => {
    const api = fakeApi({ matrix: serve(matrix(columns, draftRows())) as never, prepare: vi.fn(async () => ({ results: [{ accountId: ids.acc(2), decision: 'refused' as const, listingId: null, code: 'account_reauth_required' }] })) as never })
    await renderScreen(api)
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Prepare P-2/ }))
    expect(await screen.findByText(/must be reconnected/)).toBeTruthy()
  })

  it('the Approve action opens the channel panel for review instead of approving blind', async () => {
    const stale = cell(3, 1, 'draft', { approval: { ...cell(3, 1, 'draft').approval, status: 'stale' }, actions: [{ action: 'prepare', allowed: false, reasons: ['already_prepared'] }, { action: 'approve', allowed: true, reasons: [] }] })
    const api = fakeApi({ matrix: serve(matrix(columns, [row(3, [stale, unpreparedCell(3, 2)])])) as never, channel: vi.fn(async () => { throw new Error('not_found') }) as never })
    await renderScreen(api)
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Approve P-3/ }))
    expect(await screen.findByRole('dialog', { name: /Channel settings for P-3/ })).toBeTruthy()
    expect(api.approve).not.toHaveBeenCalled()
  })
})
