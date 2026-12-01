// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axeViolations, byLabel } from './dom'
import { conflictDetail, fakeSalesApi, previewDto, recordedDto, salesList, sale, sid } from './sales-fixtures'
import { renderSales } from './sales-dom'

type Api = ReturnType<typeof fakeSalesApi>
async function openDialog(api: Api) {
  const result = await renderSales(api)
  const user = userEvent.setup()
  await user.click((await screen.findAllByRole('button', { name: 'Record a manual sale' }))[0]!)
  const dialog = await screen.findByRole('dialog', { name: 'Record a manual sale' })
  return { ...result, user, dialog }
}
async function fill(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
  await user.type(byLabel('SKU'), 'P-1')
  await user.clear(byLabel('Units sold'))
  await user.type(byLabel('Units sold'), '1')
  await user.type(byLabel('Price per unit'), '35.00')
  await user.selectOptions(within(dialog).getByLabelText(/^Currency/), 'EUR')
  await user.type(within(dialog).getByRole('textbox', { name: /^Note/ }), 'Sold at the market stall')
}
const base = () => fakeSalesApi({ list: vi.fn(async () => salesList([sale(1)])) as never })
const check = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: 'Check what would happen' })

describe('manual sale', () => {
  it('validates before asking the server, with errors next to their fields', async () => {
    const api = base()
    const { user, dialog } = await openDialog(api)
    await user.click(check(dialog))
    expect(within(dialog).getByText('Enter the SKU of the product that was sold.')).toBeTruthy()
    expect(within(dialog).getByText('Choose a currency.')).toBeTruthy()
    expect(within(dialog).getByText('Enter an amount.')).toBeTruthy()
    expect(within(dialog).getByText(/Write a note of at least 3 characters/)).toBeTruthy()
    expect(api.previewManualSale).not.toHaveBeenCalled()
    expect(byLabel('SKU').getAttribute('aria-invalid')).toBe('true')
  })

  it('preview shows the stock effect and which listings would be withdrawn, then explicit confirm records once with one key across a double click, and results get focus', async () => {
    let release: (v: unknown) => void = () => {}
    const api = fakeSalesApi({
      list: vi.fn(async () => salesList([sale(1)])) as never,
      previewManualSale: vi.fn(async () => previewDto()) as never,
      recordManualSale: vi.fn(() => new Promise((r) => { release = r })) as never,
    })
    const { user, dialog } = await openDialog(api)
    await fill(user, dialog)
    await user.click(check(dialog))
    const group = await within(dialog).findByRole('group', { name: 'What recording this sale would do' })
    expect(api.previewManualSale).toHaveBeenCalledWith(expect.objectContaining({ sku: 'P-1', quantity: 1, unitPrice: { minor: '3500', currency: 'EUR' }, source: 'in_person', reason: 'Sold at the market stall', soldAt: expect.stringMatching(/Z$/) }))
    expect(group.textContent).toContain('Stock goes from 1 to 0 on hand')
    expect(group.textContent).toContain('becomes Sold')
    const withdrawn = within(group).getByRole('list', { name: 'Listings that would be withdrawn' })
    expect(withdrawn.textContent).toContain('Craft Corner')
    expect(withdrawn.textContent).toContain('Will be withdrawn')
    expect(withdrawn.textContent).toContain('Harbour Market')
    expect(withdrawn.textContent).toContain('Cannot be withdrawn automatically')
    expect(withdrawn.textContent).toContain('What the marketplace shows is unknown')
    expect(withdrawn.textContent).not.toContain('remote_state_unknown')
    expect(api.recordManualSale).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(within(group).getByRole('heading', { name: 'What would happen' }))
    // fields are read-only (not disabled) while the preview is shown
    expect(byLabel('SKU').readOnly).toBe(true)
    expect(byLabel('SKU').disabled).toBe(false)

    const confirm = within(dialog).getByRole('button', { name: 'Confirm: record 1 unit sold' })
    // two presses in the SAME tick
    await act(async () => { fireEvent.click(confirm); fireEvent.click(confirm) })
    expect(api.recordManualSale).toHaveBeenCalledTimes(1)
    const sent = api.recordManualSale.mock.calls[0]![0] as { idempotencyKey: string }
    expect(sent.idempotencyKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    await act(async () => { release(recordedDto()) })
    const heading = await within(dialog).findByRole('heading', { name: 'Sale recorded' })
    expect(document.activeElement).toBe(heading)
    expect(heading.closest('[role="status"]')!.textContent).toContain('Withdrawal queued')
    expect(await axeViolations(dialog, false)).toEqual([])
    expect(await axeViolations(dialog, true)).toEqual([])
  })

  it('a retry after a network error reuses the key and the same request; a new key only after success or a deliberate reset', async () => {
    const record = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(recordedDto({ replayed: true }))
    const api = fakeSalesApi({ list: vi.fn(async () => salesList([sale(1)])) as never, recordManualSale: record as never })
    const { user, dialog } = await openDialog(api)
    await fill(user, dialog)
    await user.click(check(dialog))
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: record 1 unit sold' }))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Could not reach the server')
    expect(byLabel('SKU').readOnly).toBe(true)
    // the request is fixed now: no way back to edit under the same key
    expect(within(dialog).queryByRole('button', { name: 'Back to edit' })).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: record 1 unit sold' }))
    await within(dialog).findByRole('heading', { name: 'Already recorded' })
    expect(record.mock.calls[0]![0]).toEqual(record.mock.calls[1]![0])
    // "record another" starts a new form with a new key
    await user.click(within(dialog).getByRole('button', { name: 'Record another sale' }))
    await fill(user, dialog)
    await user.click(check(dialog))
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: record 1 unit sold' }))
    await waitFor(() => expect(record).toHaveBeenCalledTimes(3))
    expect(record.mock.calls[2]![0].idempotencyKey).not.toBe(record.mock.calls[0]![0].idempotencyKey)
  })

  it('idempotency_mismatch says nothing new was written and offers a new form with a new key', async () => {
    const record = vi.fn().mockRejectedValueOnce(new Error('idempotency_mismatch')).mockResolvedValue(recordedDto())
    const api = fakeSalesApi({ list: vi.fn(async () => salesList([sale(1)])) as never, recordManualSale: record as never })
    const { user, dialog } = await openDialog(api)
    await fill(user, dialog)
    await user.click(check(dialog))
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: record 1 unit sold' }))
    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toContain('Nothing new was written')
    expect(alert.textContent).not.toContain('idempotency_mismatch')
    await user.click(within(dialog).getAllByRole('button', { name: 'Start a new form' })[0]!)
    await user.click(check(dialog))
    await user.click(await within(dialog).findByRole('button', { name: 'Confirm: record 1 unit sold' }))
    await within(dialog).findByRole('heading', { name: 'Sale recorded' })
    expect(record.mock.calls[1]![0].idempotencyKey).not.toBe(record.mock.calls[0]![0].idempotencyKey)
  })

  it('a sale that loses the last unit says plainly that it becomes an order conflict, before and after', async () => {
    const api = fakeSalesApi({
      list: vi.fn(async () => salesList([sale(1)])) as never,
      previewManualSale: vi.fn(async () => previewDto({}, { outcome: 'partial_conflict', requested: 2, allocated: 1, unfulfilled: 1, createsConflict: true, after: { onHand: 0, reserved: 0, available: 0 } })) as never,
      recordManualSale: vi.fn(async () => recordedDto({ outcome: 'conflict', allocated: 1, unfulfilled: 1, conflictId: sid.conflict(1) })) as never,
      conflict: vi.fn(async () => conflictDetail()) as never,
    })
    const { user, dialog } = await openDialog(api)
    await fill(user, dialog)
    await user.clear(byLabel('Units sold'))
    await user.type(byLabel('Units sold'), '2')
    await user.click(check(dialog))
    const notice = await within(dialog).findByText('Not enough stock: this creates an order conflict')
    expect(notice.parentElement!.textContent).toContain('Only 1 of 2 units are in stock, so 1 unit would be kept as an order conflict')
    expect(notice.parentElement!.textContent).toContain('nothing is cancelled or refunded')
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: record 2 units sold' }))
    const heading = await within(dialog).findByRole('heading', { name: 'Recorded as an order conflict' })
    expect(heading.parentElement!.textContent).toContain('could not be fulfilled')
    await user.click(within(dialog).getByRole('button', { name: 'Open the conflict' }))
    expect(await screen.findByRole('dialog', { name: /^Conflict/ })).toBeTruthy()
    expect(api.conflict).toHaveBeenCalledWith(sid.conflict(1))
  })

  it.each([
    ['product_archived', /archived/],
    ['not_found', /No product has that SKU/],
    ['currency_mismatch', /currency does not match/],
  ])('%s from the preview lands next to its field', async (code, text) => {
    const api = fakeSalesApi({ list: vi.fn(async () => salesList([sale(1)])) as never, previewManualSale: vi.fn(async () => { throw new Error(code) }) as never })
    const { user, dialog } = await openDialog(api)
    await fill(user, dialog)
    await user.click(check(dialog))
    await waitFor(() => expect(dialog.textContent).toMatch(text))
    expect(dialog.textContent).not.toContain(code)
    expect(api.recordManualSale).not.toHaveBeenCalled()
  })

  it('warns when the currency differs from the product and never converts', async () => {
    const api = fakeSalesApi({ list: vi.fn(async () => salesList([sale(1)])) as never, previewManualSale: vi.fn(async () => previewDto({ currencyDiffersFromProduct: true })) as never })
    const { user, dialog } = await openDialog(api)
    await fill(user, dialog)
    await user.click(check(dialog))
    expect(await within(dialog).findByText(/never converted/)).toBeTruthy()
  })

  it('asks before discarding typed input, and Cancel with nothing typed closes at once', async () => {
    const api = base()
    const { user, dialog } = await openDialog(api)
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Record a manual sale' })).toBeNull())
    await user.click(screen.getAllByRole('button', { name: 'Record a manual sale' })[0]!)
    const again = await screen.findByRole('dialog', { name: 'Record a manual sale' })
    await user.type(byLabel('SKU'), 'P-9')
    await user.click(within(again).getByRole('button', { name: 'Cancel' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Discard this sale?' })
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('dialog', { name: 'Record a manual sale' })).toBeTruthy()
    await user.click(within(again).getByRole('button', { name: 'Cancel' }))
    await user.click(within(await screen.findByRole('alertdialog', { name: 'Discard this sale?' })).getByRole('button', { name: 'Discard and close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Record a manual sale' })).toBeNull())
  })
})
