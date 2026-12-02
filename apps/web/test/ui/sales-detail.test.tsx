// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axeViolations, byLabel } from './dom'
import { conflictDetail, detail, fakeSalesApi, mixedSales, removal, restockPreview, sale, salesList, sid } from './sales-fixtures'
import { renderSales } from './sales-dom'

async function openSale(api: ReturnType<typeof fakeSalesApi>, orderReference = 'HM-1001', options: Parameters<typeof renderSales>[1] = {}) {
  const result = await renderSales(api, options)
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: new RegExp(`^${orderReference}`) }))
  const drawer = await screen.findByRole('dialog', { name: `Sale ${orderReference}` })
  return { ...result, user, drawer }
}
const listOf = () => vi.fn(async () => salesList(mixedSales())) as never

describe('sale detail drawer', () => {
  it('shows line items, the finance timeline with notes and sources, stock movements, removal progress and the audit trail', async () => {
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => detail(sale(1))) as never })
    const { drawer } = await openSale(api)
    expect(await within(drawer).findByRole('heading', { name: 'Line item' })).toBeTruthy()
    expect(api.detail).toHaveBeenCalledWith(sid.line(1))
    expect(within(drawer).getByText('Marketplace SKU')).toBeTruthy()
    expect(within(drawer).getByText('MK-77')).toBeTruthy()
    expect(within(drawer).getByText('Buyer reference')).toBeTruthy()
    const finance = within(drawer).getByRole('list', { name: 'Finance entries' })
    expect(within(finance).getByText('Sale revenue')).toBeTruthy()
    expect(within(finance).getByText(/Imported from the marketplace/)).toBeTruthy()
    expect(within(finance).getByText(/Entered by you/)).toBeTruthy()
    expect(within(finance).getByText('Reason: Fee from the statement')).toBeTruthy()
    expect(within(drawer).getByRole('list', { name: 'Stock movements' }).textContent).toContain('Units sold')
    const removals = within(drawer).getByRole('list', { name: 'Removal on other marketplaces' })
    expect(removals.textContent).toContain('Craft Corner')
    expect(removals.textContent).toContain('Remove the listing: in progress.')
    expect(within(drawer).getByRole('list', { name: 'Audit trail, newest first' }).textContent).toContain('Stock taken for the sale')
    expect(drawer.textContent).not.toMatch(/listing\.delist|stock\.sale_committed|in_progress|sale\b.*_/)
    expect(await axeViolations(document.body, false)).toEqual([])
    expect(await axeViolations(document.body, true)).toEqual([])
  })

  it('only an http(s) address becomes a link, opened with noopener noreferrer', async () => {
    const api = fakeSalesApi({
      list: listOf(),
      detail: vi.fn(async () => detail(sale(1), { listing: { id: 'l', externalUrl: 'javascript:alert(1)' }, removals: [removal({ externalUrl: 'https://market.example/item/9' }), removal({ listingId: 'x', externalUrl: 'data:text/html,hi' })] })) as never,
    })
    const { drawer } = await openSale(api)
    await within(drawer).findByRole('heading', { name: 'Line item' })
    const links = within(drawer).getAllByRole('link').filter((a) => a.getAttribute('target') === '_blank')
    expect(links.length).toBe(1)
    expect(links[0]!.getAttribute('href')).toBe('https://market.example/item/9')
    expect(links[0]!.getAttribute('rel')).toBe('noopener noreferrer')
    expect(drawer.querySelector('a[href^="javascript"], a[href^="data"]')).toBeNull()
  })

  it('names the removal outcome of every other listing with fixed-code sentences, never the code', async () => {
    const api = fakeSalesApi({
      list: listOf(),
      detail: vi.fn(async () => detail(sale(1), { sale: sale(1, { syncState: 'attention' }), removals: [
        removal({ intents: [{ intentId: 'a', operationType: 'listing.delist', status: 'failed', code: 'auth_expired', attempts: 3, completedAt: null }], lastError: 'auth_expired' }),
        removal({ listingId: 'b', account: { ...sale(1).account, displayName: 'Source Shop' }, isSourceListing: true, intents: [] }),
        removal({ listingId: 'c', intents: [{ intentId: 'c1', operationType: 'listing.sync_quantity', status: 'uncertain', code: 'zzz_unknown_code', attempts: 1, completedAt: null }] }),
      ] })) as never,
    })
    const { drawer } = await openSale(api)
    const removals = await within(drawer).findByRole('list', { name: 'Removal on other marketplaces' })
    expect(removals.textContent).toContain('The account sign-in expired. Reconnect the account.')
    expect(removals.textContent).toContain('The marketplace ends it by itself.')
    expect(removals.textContent).toContain('Outcome being checked')
    expect(removals.textContent).toContain('this screen does not recognise')
    expect(removals.textContent).not.toContain('auth_expired')
    expect(removals.textContent).not.toContain('zzz_unknown_code')
  })

  it('the newest intent decides the sentence (the server lists them oldest first)', async () => {
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => detail(sale(1), { removals: [removal({ intents: [
      { intentId: 'a', operationType: 'listing.delist', status: 'failed', code: 'unavailable', attempts: 1, completedAt: null },
      { intentId: 'b', operationType: 'listing.delist', status: 'succeeded', code: null, attempts: 2, completedAt: '2026-11-20T10:50:00.000Z' },
    ] })] })) as never })
    const { drawer } = await openSale(api)
    const removals = await within(drawer).findByRole('list', { name: 'Removal on other marketplaces' })
    expect(removals.textContent).toContain('Remove the listing: done.')
  })

  it('polls while a removal is in flight, stops once it settles, and gives up after repeated failures', async () => {
    const inFlight = detail(sale(1), { sale: sale(1, { syncState: 'in_progress' }) })
    const done = detail(sale(1), { sale: sale(1, { syncState: 'complete' }), removals: [removal({ intents: [{ intentId: 'i1', operationType: 'listing.delist', status: 'succeeded', code: null, attempts: 1, completedAt: '2026-11-20T10:40:00.000Z' }] })] })
    const answers = [inFlight, inFlight, done]
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => answers.shift() ?? done) as never })
    const { drawer } = await openSale(api)
    await waitFor(() => expect(api.detail.mock.calls.length).toBeGreaterThanOrEqual(3))
    await within(drawer).findByText('Done')
    const settled = api.detail.mock.calls.length
    await act(async () => { await new Promise((r) => setTimeout(r, 100)) })
    expect(api.detail.mock.calls.length).toBe(settled)
  })

  it('gives up polling after repeated failures in a row and says so', async () => {
    const inFlight = detail(sale(1), { sale: sale(1, { syncState: 'in_progress' }) })
    const flaky = fakeSalesApi({ list: listOf(), detail: vi.fn().mockResolvedValueOnce(inFlight).mockRejectedValue(new TypeError('Failed to fetch')) as never })
    const second = await openSale(flaky)
    await within(second.drawer).findByText(/Showing older details/, undefined, { timeout: 3000 })
    await act(async () => { await new Promise((r) => setTimeout(r, 250)) })
    const calls = flaky.detail.mock.calls.length
    expect(calls).toBeLessThanOrEqual(1 + 3 + 1)
    await act(async () => { await new Promise((r) => setTimeout(r, 120)) })
    expect(flaky.detail.mock.calls.length).toBe(calls)
    expect(within(second.drawer).getByText(/stopped checking automatically/)).toBeTruthy()
  })

  it('stops polling when the drawer is closed', async () => {
    const inFlight = detail(sale(1), { sale: sale(1, { syncState: 'in_progress' }) })
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => inFlight) as never })
    const { user, drawer } = await openSale(api)
    await within(drawer).findByRole('heading', { name: 'Line item' })
    await user.click(within(drawer).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sale HM-1001' })).toBeNull())
    await act(async () => { await new Promise((r) => setTimeout(r, 60)) })
    const calls = api.detail.mock.calls.length
    await act(async () => { await new Promise((r) => setTimeout(r, 120)) })
    expect(api.detail.mock.calls.length).toBe(calls)
  })

  it('unmatched sale: explained, nothing to restock, no stock movement', async () => {
    const un = mixedSales()[2]!
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => detail(un, { product: null, listing: null, movements: [], removals: [], restock: { sold: 0, restocked: 0, restockable: 0, republishRequiresApproval: true } })) as never })
    const { drawer, user } = await openSale(api, 'HM-1003')
    expect(await within(drawer).findByText('Unmatched sale')).toBeTruthy()
    expect(within(drawer).getByText(/No local listing matched; no stock taken\. Nothing was taken from stock/)).toBeTruthy()
    await user.click(within(drawer).getByRole('button', { name: 'Put units back in stock' }))
    expect(within(drawer).getByText(/matched no local listing, so no stock was taken/)).toBeTruthy()
    expect(within(drawer).queryByRole('button', { name: 'Check what would happen' })).toBeNull()
  })

  it('an open conflict links to the conflict drawer', async () => {
    const row = mixedSales()[4]!
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => detail(row, { conflictId: sid.conflict(1) })) as never, conflict: vi.fn(async () => conflictDetail()) as never })
    const { drawer, user } = await openSale(api, 'HM-1005')
    await user.click(await within(drawer).findByRole('button', { name: 'Open the conflict' }))
    expect(await screen.findByRole('dialog', { name: /^Conflict/ })).toBeTruthy()
    expect(api.conflict).toHaveBeenCalledWith(sid.conflict(1))
  })

  it('opens from the keyboard, keeps focus inside, and Tab stays in the drawer', async () => {
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => detail(sale(1))) as never })
    await renderSales(api)
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: /^HM-1001/ })
    button.focus()
    await user.keyboard('{Enter}')
    const drawer = await screen.findByRole('dialog', { name: 'Sale HM-1001' })
    await within(drawer).findByRole('heading', { name: 'Line item' })
    expect(drawer.contains(document.activeElement)).toBe(true)
    for (let i = 0; i < 12; i++) { await user.tab(); expect(drawer.contains(document.activeElement)).toBe(true) }
    await user.tab({ shift: true })
    expect(drawer.contains(document.activeElement)).toBe(true)
  })

  it('returns focus to the row button on close, and to the page title when that button is gone', async () => {
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => detail(sale(1))) as never })
    const { user, drawer } = await openSale(api)
    await within(drawer).findByRole('heading', { name: 'Line item' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sale HM-1001' })).toBeNull())
    await waitFor(() => expect((document.activeElement as HTMLElement | null)?.getAttribute('data-sale-open')).toBe(sid.line(1)))
  })
})

describe('adjustments', () => {
  async function openForm(api: ReturnType<typeof fakeSalesApi>) {
    const { drawer, user } = await openSale(api)
    await user.click(await within(drawer).findByRole('button', { name: 'Record a correction' }))
    return { drawer, user, form: within(drawer).getByRole('form', { name: 'Record a finance correction' }) }
  }
  it('explains that entries are append-only, validates, and sends one signed amount with a reason and one key across a double click', async () => {
    let release: (v: unknown) => void = () => {}
    const api = fakeSalesApi({
      list: listOf(), detail: vi.fn(async () => detail(sale(1))) as never,
      recordAdjustment: vi.fn(() => new Promise((r) => { release = r })) as never,
    })
    const { drawer, user, form } = await openForm(api)
    expect(within(form).getByText(/Earlier entries stay as they were/)).toBeTruthy()
    expect(within(form).getByText(/does not change the order, put units back in stock or publish anything/)).toBeTruthy()
    await user.click(within(form).getByRole('button', { name: 'Record correction' }))
    expect(within(form).getByText('Enter an amount.')).toBeTruthy()
    expect(within(form).getByText(/Write a reason of at least 3 characters/)).toBeTruthy()
    expect(api.recordAdjustment).not.toHaveBeenCalled()
    await user.type(byLabel('Amount in EUR'), '-1.50')
    await user.type(within(form).getByRole('textbox', { name: /^Reason/ }), 'Fee from the statement')
    const submit = within(form).getByRole('button', { name: 'Record correction' })
    // two presses in the same tick
    await act(async () => { fireEvent.click(submit); fireEvent.click(submit) })
    expect(api.recordAdjustment).toHaveBeenCalledTimes(1)
    const sent = api.recordAdjustment.mock.calls[0]![0] as Record<string, unknown>
    expect(sent).toMatchObject({ orderLineId: sid.line(1), kind: 'fee', amount: { minor: '-150', currency: 'EUR' }, reason: 'Fee from the statement' })
    expect(sent.idempotencyKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    await act(async () => { release({ ok: true, replayed: false, entry: { id: 'e', entryType: 'fee', amount: { minor: '-150', currency: 'EUR' }, effectiveAt: '2026-11-25T00:00:00.000Z', source: 'manual', completeness: 'complete' }, stockChanged: false, orderStateChanged: false }) })
    const status = await within(drawer).findByText('Correction recorded')
    expect(status.closest('[role="status"]')!.textContent).toContain('Stock and the order state were not changed.')
    expect(document.activeElement).toBe(status)
  })
  it.each([
    ['sign_not_allowed', /negative amount/, '1.50'],
    ['zero_amount', /cannot be zero/, '5'],
    ['currency_mismatch', /currency of the order line/, '5'],
  ])('surfaces %s next to the amount field', async (code, text, amount) => {
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => detail(sale(1))) as never, recordAdjustment: vi.fn(async () => { throw new Error(code) }) as never })
    const { drawer, user, form } = await openForm(api)
    await user.type(byLabel('Amount in EUR'), amount)
    await user.type(within(form).getByRole('textbox', { name: /^Reason/ }), 'A reason')
    await user.click(within(form).getByRole('button', { name: 'Record correction' }))
    const field = byLabel('Amount in EUR')
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'))
    expect(drawer.textContent).toMatch(text)
    expect(drawer.textContent).not.toContain(code)
  })
  it('idempotency_mismatch offers a new form, and a retry after an error reuses the key', async () => {
    const recordAdjustment = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new Error('idempotency_mismatch'))
    const api = fakeSalesApi({ list: listOf(), detail: vi.fn(async () => detail(sale(1))) as never, recordAdjustment: recordAdjustment as never })
    const { drawer, user, form } = await openForm(api)
    await user.type(byLabel('Amount in EUR'), '-2')
    await user.type(within(form).getByRole('textbox', { name: /^Reason/ }), 'Statement')
    await user.click(within(form).getByRole('button', { name: 'Record correction' }))
    await within(drawer).findByText(/Could not reach the server/)
    await user.click(within(form).getByRole('button', { name: 'Record correction' }))
    await within(drawer).findByRole('button', { name: 'Start a new form' })
    expect(recordAdjustment.mock.calls[0]![0].idempotencyKey).toBe(recordAdjustment.mock.calls[1]![0].idempotencyKey)
    expect(drawer.textContent).toContain('already used to record a different')
  })
})

describe('cancellation, refund and restock', () => {
  it('states that a cancellation or refund is finance only, and that restock is a separate action', async () => {
    const row = sale(1, { paymentState: 'refunded', cancellationState: 'cancelled' })
    const api = fakeSalesApi({ list: vi.fn(async () => salesList([row])) as never, detail: vi.fn(async () => detail(row)) as never })
    const { drawer, user } = await openSale(api)
    expect(await within(drawer).findByText('Cancelled or refunded: finance only')).toBeTruthy()
    expect(drawer.textContent).toContain('did not put units back in stock and it did not publish the product again')
    await user.click(within(drawer).getByRole('button', { name: 'Put units back in stock' }))
    expect(within(drawer).getByText('A cancellation or refund does not put units back')).toBeTruthy()
  })

  it('preview, then an explicit approval naming the effect, then confirm with a literal true and one key; never offers a publish', async () => {
    const api = fakeSalesApi({
      list: listOf(), detail: vi.fn(async () => detail(sale(1))) as never,
      previewRestock: vi.fn(async () => restockPreview({ statusHeldBack: 'remote_state_not_verified', statusAfter: 'SOLD', liveListings: 1 })) as never,
      confirmRestock: vi.fn(async () => ({ ok: true as const, replayed: false, movementId: 'mv', product: { onHand: 1, reserved: 0, available: 1, status: 'SOLD' }, statusChanged: false, statusHeldBack: 'remote_state_not_verified' as const, republishRequiresApproval: true as const })) as never,
    })
    const { drawer, user } = await openSale(api)
    await user.click(await within(drawer).findByRole('button', { name: 'Put units back in stock' }))
    const form = within(drawer).getByRole('form', { name: 'Put units back in stock' })
    expect(within(form).getByText(/1 sold, 0 already put back. You can put back at most 1/)).toBeTruthy()
    await user.click(within(form).getByRole('button', { name: 'Check what would happen' }))
    expect(within(form).getByText(/Write a reason note of at least 3 characters/)).toBeTruthy()
    expect(api.previewRestock).not.toHaveBeenCalled()
    await user.type(within(form).getByRole('textbox', { name: /^Note/ }), 'Returned unopened')
    await user.click(within(form).getByRole('button', { name: 'Check what would happen' }))
    expect(api.previewRestock).toHaveBeenCalledWith({ orderLineId: sid.line(1), quantity: 1 })
    const group = await within(form).findByRole('group', { name: 'What putting the units back would do' })
    expect(group.textContent).toContain('goes from 0 to 1 on hand')
    expect(group.textContent).toContain('stays marked Sold because what the marketplaces show for it is not verified')
    expect(group.textContent).toContain('Selling it again needs a new approval of its listings.')
    expect(group.textContent).toContain('1 listing is still live or pending')
    expect(document.activeElement).toBe(within(group).getByRole('heading', { name: 'What would happen' }))
    const confirm = within(form).getByRole('button', { name: 'Put 1 unit back in stock' })
    expect(confirm.hasAttribute('disabled') || confirm.getAttribute('aria-disabled') === 'true' || (confirm as HTMLButtonElement).disabled).toBe(true)
    await user.click(within(form).getByRole('checkbox', { name: /Yes, put 1 unit of P-1 back in stock\. Do not publish it\./ }))
    await act(async () => { fireEvent.click(confirm); fireEvent.click(confirm) })
    expect(api.confirmRestock).toHaveBeenCalledTimes(1)
    expect(api.confirmRestock).toHaveBeenCalledWith({ orderLineId: sid.line(1), reason: 'cancellation', quantity: 1, restockApproved: true, note: 'Returned unopened', idempotencyKey: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) })
    const result = await within(drawer).findByText('Units put back in stock')
    const box = result.closest('[role="status"]') as HTMLElement
    expect(box.textContent).toContain('does not publish the product again on any marketplace')
    expect(box.textContent).toContain('always a new approval')
    expect(document.activeElement).toBe(result)
    // never a one-click publish: only a link to the product's listings tab
    expect(within(drawer).queryByRole('button', { name: /^Publish/ })).toBeNull()
    const link = within(box).getByRole('link', { name: "Go to the product's listings" })
    expect(link.getAttribute('href')).toBe(`/products/${sid.product(1)}?tab=listings`)
    expect(await axeViolations(drawer, false)).toEqual([])
    expect(await axeViolations(drawer, true)).toEqual([])
  })

  it('a refused preview shows the reason and offers no confirm; a changed quantity drops the approval', async () => {
    const two = sale(1, { units: 2, stock: { sold: 2, restocked: 0, restockable: 2 } })
    const api = fakeSalesApi({
      list: vi.fn(async () => salesList([two])) as never,
      detail: vi.fn(async () => detail(two, { restock: { sold: 2, restocked: 0, restockable: 2, republishRequiresApproval: true } })) as never,
      previewRestock: vi.fn().mockResolvedValueOnce(restockPreview({ allowed: true, sold: 2, maxQuantity: 2 })).mockResolvedValueOnce(restockPreview({ allowed: false, refusal: 'exceeds_restockable', maxQuantity: 2 })) as never,
    })
    const { drawer, user } = await openSale(api)
    await user.click(await within(drawer).findByRole('button', { name: 'Put units back in stock' }))
    const form = within(drawer).getByRole('form', { name: 'Put units back in stock' })
    await user.type(within(form).getByRole('textbox', { name: /^Note/ }), 'Counted on the shelf')
    await user.click(within(form).getByRole('button', { name: 'Check what would happen' }))
    await user.click(await within(form).findByRole('checkbox', { name: /Yes, put 2 units/ }))
    await user.clear(byLabel('Units to put back'))
    await user.type(byLabel('Units to put back'), '1')
    expect(within(form).queryByRole('checkbox')).toBeNull()
    expect(within(form).queryByRole('button', { name: /back in stock$/ })).toBeNull()
    await user.click(within(form).getByRole('button', { name: 'Check what would happen' }))
    expect(await within(form).findByText(/more than the units still sold and not yet put back/)).toBeTruthy()
    expect(within(form).queryByRole('button', { name: /^Put \d unit/ })).toBeNull()
  })

  it.each([
    ['nothing_to_restock', /Nothing is left to put back/],
    ['exceeds_restockable', /more than the units still sold/],
    ['unmatched', /matched no local listing/],
    ['restock_not_approved', /approve putting the units back/],
  ])('a refusal %s from confirm is a sentence, not a code', async (code, text) => {
    const api = fakeSalesApi({
      list: listOf(), detail: vi.fn(async () => detail(sale(1))) as never,
      confirmRestock: vi.fn(async () => ({ ok: false as const, code, maxQuantity: 0 })) as never,
    })
    const { drawer, user } = await openSale(api)
    await user.click(await within(drawer).findByRole('button', { name: 'Put units back in stock' }))
    const form = within(drawer).getByRole('form', { name: 'Put units back in stock' })
    await user.type(within(form).getByRole('textbox', { name: /^Note/ }), 'Some note')
    await user.click(within(form).getByRole('button', { name: 'Check what would happen' }))
    await user.click(await within(form).findByRole('checkbox'))
    await user.click(within(form).getByRole('button', { name: 'Put 1 unit back in stock' }))
    const alert = await within(form).findByRole('alert')
    expect(alert.textContent).toMatch(text)
    expect(alert.textContent).not.toContain(code)
  })
})
