// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axeViolations } from './dom'
import { conflictDetail, conflictList, conflictRow, fakeSalesApi, mixedSales, salesList, sid } from './sales-fixtures'
import { renderSales } from './sales-dom'

type Api = ReturnType<typeof fakeSalesApi>
const base = (over: Record<string, unknown> = {}): Api => fakeSalesApi({
  list: vi.fn(async () => salesList(mixedSales())) as never,
  conflicts: vi.fn(async () => conflictList([conflictRow(1)])) as never,
  conflict: vi.fn(async () => conflictDetail()) as never,
  ...over,
})
async function openConflict(api: Api) {
  const result = await renderSales(api, { search: { tab: 'conflicts' } })
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: /^HM-1005/ }))
  const drawer = await screen.findByRole('dialog', { name: 'Conflict HM-1005' })
  await within(drawer).findByRole('heading', { name: 'The two orders' })
  return { ...result, user, drawer }
}
const choose = async (user: ReturnType<typeof userEvent.setup>, drawer: HTMLElement, label: RegExp, note: string) => {
  await user.click(within(drawer).getByRole('radio', { name: label }))
  await user.type(within(drawer).getByRole('textbox', { name: /^Note/ }), note)
}

describe('conflicts tab', () => {
  it('has a count badge from one cheap read, is not polled, and lists open conflicts with the plain statement', async () => {
    const api = base()
    const { container } = await renderSales(api)
    const tab = await screen.findByRole('tab', { name: /Conflicts/ })
    await waitFor(() => expect(tab.textContent).toContain('1'))
    expect(api.conflicts).toHaveBeenCalledWith({ status: 'open', page: 1, pageSize: 1 })
    const calls = api.conflicts.mock.calls.length
    await act(async () => { await new Promise((r) => setTimeout(r, 150)) })
    expect(api.conflicts.mock.calls.length).toBe(calls)
    await userEvent.setup().click(tab)
    const list = await screen.findByRole('list', { name: 'Conflicts' })
    expect(list.textContent).toContain('HM-1005')
    expect(list.textContent).toContain('Ordered 2, in stock 1, short 1.')
    expect(screen.getByText(/No buyer order is cancelled or refunded automatically/)).toBeTruthy()
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })

  it('empty, error and the Closed filter', async () => {
    const conflicts = vi.fn(async (input: { status?: string }) => (input.status === 'closed' ? conflictList([conflictRow(2, { status: 'resolved', resolutionNote: 'Shipped the first' })]) : conflictList([])))
    const api = base({ conflicts })
    await renderSales(api, { search: { tab: 'conflicts' } })
    expect(await screen.findByRole('heading', { name: 'No open conflicts' })).toBeTruthy()
    await userEvent.setup().selectOptions(screen.getByLabelText(/^Show/), 'Closed conflicts')
    await waitFor(() => expect(api.conflicts).toHaveBeenCalledWith(expect.objectContaining({ status: 'closed' })))
    expect((await screen.findByRole('list', { name: 'Conflicts' })).textContent).toContain('Note: Shipped the first')
  })

  it('an error is announced with a retry', async () => {
    let failures = 1
    const conflicts = vi.fn(async (input: { pageSize?: number }) => {
      if (input.pageSize === 1) return conflictList([conflictRow(1)])
      if (failures-- > 0) throw new Error('internal_error')
      return conflictList([conflictRow(1)])
    })
    await renderSales(base({ conflicts }), { search: { tab: 'conflicts' } })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not load the conflicts')
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('list', { name: 'Conflicts' })).toBeTruthy()
  })
})

describe('conflict drawer', () => {
  it('shows both orders side by side, the stock now, the plain no-automation statement, and is accessible', async () => {
    const { drawer } = await openConflict(base())
    expect(within(drawer).getByRole('heading', { name: 'Earlier orders that took the units' })).toBeTruthy()
    expect(within(drawer).getByRole('heading', { name: 'This order, which came after' })).toBeTruthy()
    expect(within(drawer).getByRole('button', { name: 'CC-2001' })).toBeTruthy()
    expect(drawer.textContent).toContain('P-1')
    expect(drawer.textContent).toContain('0 on hand, 0 reserved, 0 available')
    expect(drawer.textContent).toContain('No buyer order is cancelled or refunded automatically')
    expect(drawer.textContent).toContain('records your decision only')
    expect(await axeViolations(drawer, false)).toEqual([])
    expect(await axeViolations(drawer, true)).toEqual([])
  })

  it('offers exactly the closed set of kinds and refuses an empty choice or note', async () => {
    const { drawer, user } = await openConflict(base())
    const radios = within(drawer).getAllByRole('radio').map((r) => (r as HTMLInputElement).value)
    expect(radios).toEqual(['fulfilled_first', 'refund_second', 'restocked', 'ignored'])
    await user.click(within(drawer).getByRole('button', { name: 'Record my decision' }))
    expect(within(drawer).getByText('Choose how it was settled.')).toBeTruthy()
    expect(within(drawer).getByText(/Write a note of at least 3 characters/)).toBeTruthy()
  })

  it('resolves with the previewed version, once for a double click, then shows the closed state and focuses the result', async () => {
    const closed = conflictDetail({ resolutionKind: 'fulfilled_first', actions: { canResolve: false } }, { status: 'resolved', version: 2, resolutionNote: 'Shipped CC-2001 first', resolvedAt: '2026-11-23T10:00:00.000Z' })
    let release: (v: unknown) => void = () => {}
    let current = conflictDetail()
    const api = base({ resolveConflict: vi.fn(() => new Promise((r) => { release = r })), conflict: vi.fn(async () => current) })
    const { drawer, user } = await openConflict(api)
    await choose(user, drawer, /I fulfilled the first order/, 'Shipped CC-2001 first')
    const button = within(drawer).getByRole('button', { name: 'Record my decision' })
    await act(async () => { fireEvent.click(button); fireEvent.click(button) })
    expect(api.resolveConflict).toHaveBeenCalledTimes(1)
    expect(api.resolveConflict).toHaveBeenCalledWith({ conflictId: sid.conflict(1), expectedVersion: 1, kind: 'fulfilled_first', note: 'Shipped CC-2001 first' })
    current = closed
    await act(async () => { release({ ok: true, replayed: false, closedAs: 'resolved', detail: closed }) })
    const heading = await within(drawer).findByRole('heading', { name: 'Conflict resolved' })
    expect(document.activeElement).toBe(heading)
    expect(heading.parentElement!.textContent).toContain('No buyer order is cancelled or refunded automatically')
    expect(within(drawer).queryByRole('button', { name: 'Record my decision' })).toBeNull()
    expect(drawer.textContent).toContain('I fulfilled the first order')
    expect(drawer.textContent).toContain('Note: Shipped CC-2001 first')
    // the lists are read again
    await waitFor(() => expect(api.conflicts.mock.calls.length).toBeGreaterThan(1))
  })

  it('already_resolved shows the latest state, writes nothing and offers no form', async () => {
    const latest = conflictDetail({ resolutionKind: 'refund_second', actions: { canResolve: false } }, { status: 'resolved', version: 2, resolutionNote: 'Refunded by message' })
    const api = base({ resolveConflict: vi.fn(async () => ({ ok: false, code: 'already_resolved', latest })), conflict: vi.fn().mockResolvedValueOnce(conflictDetail()).mockResolvedValue(latest) })
    const { drawer, user } = await openConflict(api)
    await choose(user, drawer, /The stock was topped up/, 'Found a unit')
    await user.click(within(drawer).getByRole('button', { name: 'Record my decision' }))
    const heading = await within(drawer).findByRole('heading', { name: 'Already closed' })
    expect(heading.parentElement!.textContent).toContain('nothing was changed')
    expect(drawer.textContent).toContain('I refunded the later order')
    expect(drawer.textContent).toContain('Note: Refunded by message')
    expect(within(drawer).queryByRole('button', { name: 'Record my decision' })).toBeNull()
    expect(drawer.textContent).not.toContain('already_resolved')
  })

  it('version_conflict shows the latest, keeps what was typed, and the next attempt carries the latest version (never a silent overwrite)', async () => {
    const latest = conflictDetail({}, { version: 2, status: 'open' })
    const resolve = vi.fn().mockResolvedValueOnce({ ok: false, code: 'version_conflict', latest }).mockResolvedValueOnce({ ok: true, replayed: false, closedAs: 'dismissed', detail: conflictDetail({ resolutionKind: 'ignored', actions: { canResolve: false } }, { status: 'dismissed', version: 3 }) })
    const closedLater = conflictDetail({ resolutionKind: 'ignored', actions: { canResolve: false } }, { status: 'dismissed', version: 3 })
    const api = base({ resolveConflict: resolve, conflict: vi.fn().mockResolvedValueOnce(conflictDetail()).mockResolvedValueOnce(latest).mockResolvedValue(latest) })
    void closedLater
    const { drawer, user } = await openConflict(api)
    await choose(user, drawer, /Ignore this conflict/, 'Not a real conflict')
    await user.click(within(drawer).getByRole('button', { name: 'Record my decision' }))
    const heading = await within(drawer).findByRole('heading', { name: 'This conflict changed' })
    expect(heading.parentElement!.textContent).toContain('What you typed is kept')
    expect(drawer.textContent).toContain('Version 2')
    expect((within(drawer).getByRole('radio', { name: /Ignore this conflict/ }) as HTMLInputElement).checked).toBe(true)
    expect((within(drawer).getByRole('textbox', { name: /^Note/ }) as HTMLTextAreaElement).value).toBe('Not a real conflict')
    expect(resolve).toHaveBeenCalledTimes(1)
    await user.click(within(drawer).getByRole('button', { name: 'Record my decision' }))
    await within(drawer).findByRole('heading', { name: 'Conflict dismissed' })
    expect(resolve.mock.calls[1]![0]).toMatchObject({ expectedVersion: 2, kind: 'ignored', note: 'Not a real conflict' })
  })

  it('closing with typed input asks first', async () => {
    const { drawer, user } = await openConflict(base())
    await choose(user, drawer, /Ignore this conflict/, 'Draft note')
    await user.keyboard('{Escape}')
    const confirm = await screen.findByRole('alertdialog', { name: 'Discard what you typed?' })
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('dialog', { name: 'Conflict HM-1005' })).toBeTruthy()
  })
})

describe('conflict load error', () => {
  it('is announced with Retry and Close', async () => {
    const api = base({ conflict: vi.fn().mockRejectedValueOnce(new Error('not_found')).mockResolvedValue(conflictDetail()) })
    await renderSales(api, { search: { tab: 'conflicts' } })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^HM-1005/ }))
    const drawer = await screen.findByRole('dialog', { name: 'Conflict HM-1005' })
    const alert = await within(drawer).findByRole('alert')
    expect(alert.textContent).toContain('Could not load this conflict')
    await user.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await within(drawer).findByRole('heading', { name: 'The two orders' })).toBeTruthy()
  })
})
