// @vitest-environment jsdom
// Review-pass tests of the AI suggestion panel: refetch while the owner is working, stale agreements, announcements and focus, locale, hostile text.
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { SuggestionPanel, type ApplyRequest } from '../../src/components/app/suggestion-panel'
import { formatCostMicros } from '../../src/lib/suggestions'
import type { ApplySuggestionResultDto, SuggestionPanelDto } from '../../src/server/suggestion-dto'
import { axeViolations, renderInRouter } from './dom'
import { emptyPanel, product, readyPanel, suggestionField } from './fixtures'

type Props = Parameters<typeof SuggestionPanel>[0]
const box = (name: RegExp | string) => screen.getByRole('checkbox', { name })
const heading = () => screen.getByRole('heading', { name: 'AI suggestions' })

const baseProps = (over: Partial<Props> = {}): Props => ({
  status: 'ready', data: readyPanel(), sku: 'P-1', timeZone: 'UTC', locale: 'en', onRetry: vi.fn(), onOpenOverview: vi.fn(),
  apply: vi.fn(async (r: ApplyRequest): Promise<ApplySuggestionResultDto> => ({ ok: true, unchanged: false, product: product({ version: 4 }), appliedFields: r.fields, skippedFields: [], replacedStale: r.confirmStale, editImpact: { kind: 'material', invalidatesApproval: true } })),
  dismiss: vi.fn(async () => {}), regenerate: vi.fn(async () => ({ ok: true as const, reason: 'inputs_changed' as const, requestedAt: '2026-11-29T10:00:00.000Z' })),
  withdraw: vi.fn(async () => {}), onChanged: vi.fn(), ...over,
})

// Holds the data in state so a test can feed the panel a newer product version, like the page does after a refetch.
let setHost!: (change: { data?: SuggestionPanelDto; updating?: boolean }) => void
function Host({ initial, props }: { initial: SuggestionPanelDto; props: Props }) {
  const [state, set] = useState<{ data: SuggestionPanelDto; updating: boolean }>({ data: initial, updating: false })
  setHost = (c) => set((cur) => ({ data: c.data ?? cur.data, updating: c.updating ?? cur.updating }))
  return <SuggestionPanel {...props} data={state.data} updating={state.updating} />
}

describe('a refetch while the owner is working', () => {
  it('keeps the ticks and an open confirm dialog; a field whose status changed is un-ticked; writes pause while updating', async () => {
    const user = userEvent.setup()
    const props = baseProps()
    await renderInRouter(<Host initial={readyPanel()} props={props} />)
    // ticked by default: title, keywords, attributes. Tick category too.
    await user.click(box('Category'))
    await user.click(screen.getByRole('button', { name: 'Apply selected fields (4)' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(4)

    // new product version arrives: same suggestion, but keywords became edited-since; the data is a placeholder for a moment
    const next = readyPanel({ productVersion: 4 })
    next.suggestion!.fields = next.suggestion!.fields.map((f) => (f.field === 'keywords' ? { ...f, status: 'stale' as const, changedSince: true } : f))
    await act(async () => setHost({ updating: true }))
    expect((within(screen.getByRole('alertdialog')).getByRole('button', { name: /^Apply \d fields$/ }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => setHost({ data: next, updating: false }))

    expect(screen.getByRole('alertdialog')).toBeTruthy() // the refetch did not close it
    const items = within(screen.getByRole('alertdialog')).getAllByRole('listitem').map((li) => li.textContent ?? '')
    expect(items.some((t) => t.startsWith('Keywords'))).toBe(false) // status changed: needs a fresh decision
    expect(items.some((t) => t.startsWith('Title'))).toBe(true)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect((box('Title') as HTMLInputElement).checked).toBe(true) // kept
    expect((box('Category') as HTMLInputElement).checked).toBe(true) // kept
    expect((box('Keywords') as HTMLInputElement).checked).toBe(false) // dropped
    expect(props.apply).not.toHaveBeenCalled()
  })

  it('while updating, Apply and Dismiss are unavailable and the section says it is busy', async () => {
    await renderInRouter(<SuggestionPanel {...baseProps({ updating: true })} />)
    expect((screen.getByRole('button', { name: /Apply selected fields/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Dismiss suggestion' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('region', { name: 'AI suggestions' }).getAttribute('aria-busy')).toBe('true')
    expect(screen.getAllByText('Updating…').length).toBeGreaterThan(0)
  })

  it('a new product version with the same suggestion does not reset the selection (the review is keyed on the generation only)', async () => {
    const user = userEvent.setup()
    await renderInRouter(<Host initial={readyPanel()} props={baseProps()} />)
    await user.click(box('Title')) // untick
    await act(async () => setHost({ data: readyPanel({ productVersion: 9 }) }))
    expect((box('Title') as HTMLInputElement).checked).toBe(false)
  })
})

describe('edited-since agreements in the confirm step', () => {
  const twoStale = () => {
    const data = readyPanel()
    const f = data.suggestion!.fields
    f[4] = suggestionField('keywords', { status: 'stale', current: ['brass'], suggested: ['brass', 'candle'], after: ['brass', 'candle'], added: ['candle'], changedSince: true })
    return data
  }

  it('each edited-since field needs its own agreement; the helper text is tied to the disabled confirm button; wording follows the field type', async () => {
    const user = userEvent.setup()
    await renderInRouter(<SuggestionPanel {...baseProps({ data: twoStale() })} />)
    await user.click(box('Description'))
    await user.click(box('Keywords'))
    await user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    const dialog = await screen.findByRole('alertdialog')
    const confirm = within(dialog).getByRole('button', { name: /^Apply \d fields$/ }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    const help = document.getElementById(confirm.getAttribute('aria-describedby')!)!
    expect(help.textContent).toBe('Tick each box above to continue.')
    expect(within(dialog).getByRole('checkbox', { name: 'Replace my edit of description' })).toBeTruthy() // text field
    expect(within(dialog).getByRole('checkbox', { name: 'Apply anyway: I edited keywords after this suggestion was made' })).toBeTruthy() // additive field
    expect(within(dialog).queryByRole('checkbox', { name: /Replace my edit of keywords/ })).toBeNull()
    await user.click(within(dialog).getByRole('checkbox', { name: 'Replace my edit of description' }))
    expect(confirm.disabled).toBe(true) // one of two is not enough
    await user.click(within(dialog).getByRole('checkbox', { name: /Apply anyway/ }))
    expect(confirm.disabled).toBe(false)
    expect(confirm.getAttribute('aria-describedby')).toBeNull() // nothing left to explain
  })

  it('shows the FULL current and new values of an edited-since field (no clamping) and puts focus on Cancel, with the body as the dialog description', async () => {
    const user = userEvent.setup()
    const long = `${'A very long description sentence. '.repeat(30)}END`
    const data = readyPanel()
    data.suggestion!.fields[1] = suggestionField('description', { status: 'stale', current: `${long} mine`, suggested: `${long} theirs`, after: `${long} theirs`, changedSince: true })
    await renderInRouter(<SuggestionPanel {...baseProps({ data })} />)
    await user.click(box('Description'))
    await user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain(`${long} mine`)
    expect(dialog.textContent).toContain(`${long} theirs`)
    expect(dialog.innerHTML).not.toContain('line-clamp')
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(document.getElementById(dialog.getAttribute('aria-describedby')!)!.textContent).toContain('Only these fields change')
  })
})

describe('announcements and focus', () => {
  it('the live region is always present; success goes inside it, an error is a separate alert outside it; nothing is nested', async () => {
    const user = userEvent.setup()
    const props = baseProps({ regenerate: vi.fn(async () => { throw new Error('internal_error') }) })
    await renderInRouter(<SuggestionPanel {...props} data={readyPanel({ regenerate: { allowed: true, reason: 'inputs_changed', lastCost: null } })} />)
    const status = screen.getByTestId('suggestion-status')
    expect(status.className).toContain('sr-only')
    await user.click(screen.getByRole('button', { name: 'Request a new suggestion' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not record the request')
    expect(status.contains(alert)).toBe(false)
    expect(status.querySelector('[role="alert"], [role="status"]')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(heading()))
  })

  it('after a dialog action focus goes to the panel heading once the dialog has left (apply, dismiss)', async () => {
    const user = userEvent.setup()
    await renderInRouter(<SuggestionPanel {...baseProps()} />)
    await user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^Apply \d fields$/ }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(heading()))
    expect(screen.getByTestId('suggestion-status').textContent).toContain('Applied')
  })

  it('dismiss: after the data changes to the dismissed state the focus is still on a real element (the heading), never the page body', async () => {
    const user = userEvent.setup()
    const props = baseProps()
    await renderInRouter(<Host initial={readyPanel()} props={props} />)
    await user.click(screen.getByRole('button', { name: 'Dismiss suggestion' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Dismiss suggestion' }))
    await act(async () => setHost({ data: emptyPanel({ dismissedAt: '2026-11-29T09:00:00.000Z', regenerate: { allowed: true, reason: 'dismissed', lastCost: null } }) }))
    await waitFor(() => expect(document.activeElement).toBe(heading()))
    expect(screen.getByText('Suggestion dismissed', { selector: 'h2' })).toBeTruthy()
  })

  it('an open request can be withdrawn; focus stays in the panel', async () => {
    const user = userEvent.setup()
    const props = baseProps({ data: emptyPanel({ requestedAt: '2026-11-29T09:00:00.000Z', regenerate: { allowed: false, reason: 'already_requested', lastCost: null } }) })
    await renderInRouter(<SuggestionPanel {...props} />)
    expect(screen.getByText(/Nothing will run until AI generation is switched on/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Withdraw request' }))
    await waitFor(() => expect(props.withdraw).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('suggestion-status').textContent).toContain('Request withdrawn'))
    await waitFor(() => expect(document.activeElement).toBe(heading()))
  })
})

describe('content safety and locale', () => {
  it('hostile text from a model is shown as text, never as markup', async () => {
    const data = readyPanel()
    data.suggestion!.fields[0] = suggestionField('title', { status: 'adds', suggested: '<img src=x onerror=alert(1)>', after: '<img src=x onerror=alert(1)>' })
    data.suggestion!.verificationItems = ['<script>alert(2)</script>']
    const { container } = await renderInRouter(<SuggestionPanel {...baseProps({ data })} />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy()
    expect(screen.getByText('<script>alert(2)</script>')).toBeTruthy()
  })

  it('dates use the given locale and the workspace time zone: just before midnight UTC is the next day in Helsinki', async () => {
    const data = readyPanel()
    data.suggestion!.createdAt = '2026-11-28T22:30:00.000Z'
    await renderInRouter(<SuggestionPanel {...baseProps({ data, locale: 'fi-FI', timeZone: 'Europe/Helsinki' })} />)
    expect(screen.getByText(/29\.11\.2026/)).toBeTruthy()
  })

  it('cost follows the locale, stays exact for 12+ digits and falls back for an unknown currency', () => {
    expect(formatCostMicros('12300', 'EUR', 'de')).toBe('0,0123 €')
    expect(formatCostMicros('123456789012', 'EUR', 'en')).toBe('€123,456.789012')
    expect(formatCostMicros('9007199254740993', 'EUR', 'en')).toBe('€9,007,199,254.740993')
    expect(formatCostMicros('12300', 'XXXX', 'en')).toBe('0.0123 XXXX')
  })

  it('the applied label shows only while the field still matches; a field applied and edited later is shown as edited, not applied', async () => {
    const data = readyPanel()
    data.suggestion!.appliedFields = ['title']
    data.suggestion!.fields[0] = suggestionField('title', { status: 'stale', current: 'Edited again', suggested: 'X', after: 'X', changedSince: true })
    await renderInRouter(<SuggestionPanel {...baseProps({ data })} />)
    expect(screen.queryByText(/applied from this suggestion/)).toBeNull()
  })

  it('React keys survive duplicate list items from a model', async () => {
    const data = readyPanel()
    data.suggestion!.verificationItems = ['Age', 'Age']
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await renderInRouter(<SuggestionPanel {...baseProps({ data })} />)
    expect(spy.mock.calls.filter((c) => String(c[0]).includes('same key'))).toHaveLength(0)
    spy.mockRestore()
  })
})

describe('more states with zero axe violations (light and dark)', () => {
  const noSelectable = () => {
    const data = readyPanel()
    data.suggestion!.fields = data.suggestion!.fields.map((f) => suggestionField(f.field, { status: f.field === 'condition' ? 'unavailable' : 'same', current: f.current, suggested: f.suggested, after: f.current }))
    return data
  }
  it('no selectable fields', async () => {
    const { container } = await renderInRouter(<SuggestionPanel {...baseProps({ data: noSelectable() })} />)
    expect((screen.getByRole('button', { name: 'Apply selected fields' }) as HTMLButtonElement).disabled).toBe(true)
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })
  it('after a success announcement and after an error announcement', async () => {
    const user = userEvent.setup()
    const { container } = await renderInRouter(<SuggestionPanel {...baseProps()} />)
    await user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^Apply \d fields$/ }))
    await screen.findByText('Applied')
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })
  it('after an error announcement', async () => {
    const user = userEvent.setup()
    const props = baseProps({ data: readyPanel({ regenerate: { allowed: true, reason: 'inputs_changed', lastCost: null } }), regenerate: vi.fn(async () => { throw new Error('internal_error') }) })
    const { container } = await renderInRouter(<SuggestionPanel {...props} />)
    await user.click(screen.getByRole('button', { name: 'Request a new suggestion' }))
    await screen.findByRole('alert')
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })
  it('updating', async () => {
    const { container } = await renderInRouter(<SuggestionPanel {...baseProps({ updating: true })} />)
    expect(await axeViolations(container, false)).toEqual([])
    expect(await axeViolations(container, true)).toEqual([])
  })
})

describe('confirm dialog layout contract (geometry itself is measured in a real browser: jsdom has no layout)', () => {
  it('the footer with Cancel and confirm is a sticky, padded block inside the scrolling dialog, and focused fields scroll clear of it', async () => {
    const user = userEvent.setup()
    await renderInRouter(<SuggestionPanel {...baseProps()} />)
    await user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    const dialog = await screen.findByRole('alertdialog')
    const footer = dialog.querySelector('[data-dialog-footer]')!
    expect(footer.className).toMatch(/sticky/)
    expect(footer.className).toMatch(/bottom-0/)
    expect(footer.className).toMatch(/pb-6/)
    expect(dialog.className).toMatch(/scroll-pb-/)
    expect(within(footer as HTMLElement).getByRole('button', { name: 'Cancel' })).toBeTruthy()
    expect(within(footer as HTMLElement).getByRole('button', { name: /^Apply \d fields$/ })).toBeTruthy()
  })
})
