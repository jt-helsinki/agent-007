// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ProductEditor } from '../../src/components/app/product-editor'
import type { ProductDto, UpdateProductResultDto } from '../../src/server/product-dto'
import type { UpdateProductInput } from '../../src/server/product-schemas'
import { byLabel, findByLabel, renderInRouter } from './dom'
import { product } from './fixtures'

const IMPACT = { kind: 'material', invalidatesApproval: true } as const

// Holds the product prop in state so a test can feed the editor a newer or an older product, like the page does when its data changes.
let setHostProduct!: (p: ProductDto) => void
function Host({ initial, save }: { initial: ProductDto; save: Parameters<typeof ProductEditor>[0]['save'] }) {
  const [p, set] = useState(initial)
  setHostProduct = set
  return <ProductEditor product={p} save={save} />
}

describe('ProductEditor', () => {
  it('after a save, a render with the OLD product prop does not overwrite the draft (stale prop regression)', async () => {
    const user = userEvent.setup()
    const v1 = product()
    const saved = product({ title: 'Brass candle holder', version: 2 })
    const save = vi.fn(async (_input: UpdateProductInput): Promise<UpdateProductResultDto> => ({ ok: true, unchanged: false, product: saved, changedFields: ['title'], editImpact: IMPACT }))
    await renderInRouter(<Host initial={v1} save={save} />)
    await user.type(await findByLabel('Title'), 'Brass candle holder')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0]?.[0]).toMatchObject({ expectedVersion: 1, patch: { title: 'Brass candle holder' } })
    await screen.findByText('Saved')
    // The page still holds the old product for a moment (version 1): the form must keep what it saved.
    await act(async () => setHostProduct(v1))
    expect(byLabel('Title').value).toBe('Brass candle holder')
    expect(screen.queryByText(/changed since you opened/)).toBeNull()
  })

  it('follows a NEWER product when nothing was edited', async () => {
    await renderInRouter(<Host initial={product()} save={vi.fn()} />)
    await findByLabel('Title')
    await act(async () => setHostProduct(product({ title: 'Changed elsewhere', version: 2 })))
    await waitFor(() => expect(byLabel('Title').value).toBe('Changed elsewhere'))
  })

  it('a version conflict opens the panel, focuses its heading, and saves nothing until the owner chooses and saves again', async () => {
    const user = userEvent.setup()
    const latest = product({ title: 'Their title', version: 5 })
    const calls: UpdateProductInput[] = []
    const save = vi.fn(async (input: UpdateProductInput): Promise<UpdateProductResultDto> => {
      calls.push(input)
      return calls.length === 1 ? { ok: false, code: 'version_conflict', latest } : { ok: true, unchanged: false, product: product({ title: 'My title', version: 6 }), changedFields: ['title'], editImpact: IMPACT }
    })
    await renderInRouter(<ProductEditor product={product()} save={save} />)
    await user.type(await findByLabel('Title'), 'My title')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    const heading = await screen.findByRole('heading', { name: /changed since you opened/ })
    await waitFor(() => expect(document.activeElement).toBe(heading))
    expect(screen.getByRole('alert').textContent).toMatch(/Not saved/)
    expect(save).toHaveBeenCalledTimes(1)
    // The latest value is shown next to mine.
    const row = within(screen.getByRole('table')).getByRole('row', { name: /Title/ })
    expect(row.textContent).toContain('Their title')
    expect(row.textContent).toContain('My title')

    await user.click(screen.getByRole('button', { name: /Keep my changes on version 5/ }))
    expect(save).toHaveBeenCalledTimes(1) // nothing was saved by choosing
    expect(byLabel('Title').value).toBe('My title')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(calls[1]).toMatchObject({ expectedVersion: 5, patch: { title: 'My title' } })
  })

  it('"Discard my changes" loads the latest values and saves nothing', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async (): Promise<UpdateProductResultDto> => ({ ok: false, code: 'version_conflict', latest: product({ title: 'Their title', version: 3 }) }))
    await renderInRouter(<ProductEditor product={product()} save={save} />)
    await user.type(await findByLabel('Title'), 'Mine')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    await user.click(await screen.findByRole('button', { name: 'Discard my changes' }))
    expect(byLabel('Title').value).toBe('Their title')
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('"Use latest" on a row keeps focus inside the panel', async () => {
    const user = userEvent.setup()
    const latest = product({ title: 'T2', category: 'C2', version: 2 })
    const save = vi.fn(async (): Promise<UpdateProductResultDto> => ({ ok: false, code: 'version_conflict', latest }))
    await renderInRouter(<ProductEditor product={product()} save={save} />)
    await user.type(await findByLabel('Title'), 'Mine')
    const category = byLabel('Category')
    await user.clear(category)
    await user.type(category, 'Mine too')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    const first = await screen.findByRole('button', { name: /latest value for Title/ })
    await user.click(first)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /latest value for Category/ })))
    await user.click(screen.getByRole('button', { name: /latest value for Category/ }))
    await waitFor(() => expect(document.activeElement?.id).toBe('conflict-title'))
  })

  it('does not disable the fields while saving (read-only, aria-busy) so focus is kept', async () => {
    const user = userEvent.setup()
    let release!: (r: UpdateProductResultDto) => void
    const save = vi.fn(() => new Promise<UpdateProductResultDto>((resolve) => (release = resolve)))
    await renderInRouter(<ProductEditor product={product()} save={save} />)
    const title = await findByLabel('Title')
    await user.type(title, 'X')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
    const form = screen.getByRole('form', { name: 'Product details' })
    expect(form.getAttribute('aria-busy')).toBe('true')
    expect((title as HTMLInputElement).disabled).toBe(false)
    expect((title as HTMLInputElement).readOnly).toBe(true)
    await act(async () => release({ ok: true, unchanged: false, product: product({ title: 'X', version: 2 }), changedFields: ['title'], editImpact: IMPACT }))
    await waitFor(() => expect(form.getAttribute('aria-busy')).toBe('false'))
  })

  it('shows the material-edit notice in a persistent live region before saving', async () => {
    const user = userEvent.setup()
    await renderInRouter(<ProductEditor product={product()} save={vi.fn()} />)
    const regions = () => screen.getAllByRole('status')
    expect(regions().length).toBeGreaterThanOrEqual(2)
    await user.type(await findByLabel('Title'), 'New');
    expect(screen.getByText('Material edit')).toBeTruthy()
  })
})
