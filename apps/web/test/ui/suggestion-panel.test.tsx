// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { SuggestionPanel, type ApplyRequest } from '../../src/components/app/suggestion-panel'
import type { ApplySuggestionResultDto, SuggestionPanelDto } from '../../src/server/suggestion-dto'
import { axeViolations, renderInRouter } from './dom'
import { emptyPanel, product, readyPanel, suggestionField } from './fixtures'

type Props = Parameters<typeof SuggestionPanel>[0]
const GEN = '00000000-0000-4000-8000-0000000000aa'

function setup(over: Partial<Props> = {}, data: SuggestionPanelDto | undefined = readyPanel()) {
  const apply = vi.fn(async (r: ApplyRequest): Promise<ApplySuggestionResultDto> => ({
    ok: true, unchanged: false, product: product({ version: 4 }), appliedFields: r.fields, skippedFields: [], replacedStale: r.confirmStale, editImpact: { kind: 'material', invalidatesApproval: true },
  }))
  const dismiss = vi.fn(async () => {})
  const regenerate = vi.fn(async () => ({ ok: true as const, reason: 'inputs_changed' as const, requestedAt: '2026-11-29T10:00:00.000Z' }))
  const onChanged = vi.fn()
  const withdraw = vi.fn(async () => {})
  const props: Props = { status: 'ready', data, sku: 'P-1', timeZone: 'UTC', locale: 'en', onRetry: vi.fn(), onOpenOverview: vi.fn(), apply, dismiss, regenerate, withdraw, onChanged, ...over }
  return { props, apply, dismiss, regenerate, withdraw, onChanged }
}
const show = (s: ReturnType<typeof setup>) => renderInRouter(<SuggestionPanel {...s.props} />)
const box = (name: RegExp | string) => screen.getByRole('checkbox', { name })

describe('SuggestionPanel states', () => {
  const states: Record<string, () => ReturnType<typeof setup>> = {
    loading: () => setup({ status: 'loading', data: undefined }),
    error: () => setup({ status: 'error', data: undefined, error: 'Something went wrong on our side. Try again in a moment.' }),
    'AI not set up': () => setup({}, emptyPanel({ ai: { enabled: false, reason: 'not_configured' }, regenerate: { allowed: false, reason: 'ai_disabled', lastCost: null } })),
    'AI turned off': () => setup({}, emptyPanel({ ai: { enabled: false, reason: 'disabled' }, regenerate: { allowed: false, reason: 'ai_disabled', lastCost: null } })),
    'none yet': () => setup({}, emptyPanel()),
    pending: () => setup({}, emptyPanel({ attempt: { status: 'pending', reason: 'failed', errorCode: null, provider: 'p', model: 'm', createdAt: '2026-11-29T09:00:00.000Z' }, regenerate: { allowed: false, reason: 'generation_in_progress', lastCost: null } })),
    failed: () => setup({}, emptyPanel({ attempt: { status: 'failed', reason: 'failed', errorCode: 'provider_timeout', provider: 'p', model: 'm', createdAt: '2026-11-29T09:00:00.000Z' }, regenerate: { allowed: true, reason: 'previous_failed', lastCost: null } })),
    'failed (unreadable result)': () => setup({}, emptyPanel({ attempt: { status: 'failed', reason: 'unreadable', errorCode: null, provider: 'p', model: 'm', createdAt: '2026-11-29T09:00:00.000Z' }, regenerate: { allowed: true, reason: 'previous_failed', lastCost: null } })),
    dismissed: () => setup({}, emptyPanel({ dismissedAt: '2026-11-29T09:00:00.000Z', regenerate: { allowed: true, reason: 'dismissed', lastCost: null } })),
    'regeneration requested': () => setup({}, emptyPanel({ requestedAt: '2026-11-29T09:00:00.000Z', regenerate: { allowed: false, reason: 'already_requested', lastCost: null } })),
    ready: () => setup(),
    'ready with a newer failed attempt, AI off': () => setup({}, readyPanel({ ai: { enabled: false, reason: 'disabled' }, attempt: { status: 'failed', reason: 'failed', errorCode: null, provider: 'p', model: 'm', createdAt: '2026-11-29T09:00:00.000Z' }, regenerate: { allowed: false, reason: 'ai_disabled', lastCost: null } })),
  }

  for (const [name, build] of Object.entries(states)) {
    it(`${name}: no axe violations in light and dark`, async () => {
      const { container } = await show(build())
      expect(await axeViolations(container, false)).toEqual([])
      expect(await axeViolations(container, true)).toEqual([])
    })
  }

  it('AI off with nothing saved: says so plainly and points to manual editing; regeneration is unavailable with its reason visible', async () => {
    const s = setup({}, emptyPanel({ ai: { enabled: false, reason: 'not_configured' }, regenerate: { allowed: false, reason: 'ai_disabled', lastCost: null } }))
    await show(s)
    expect(screen.getByText('AI suggestions are not set up yet.')).toBeTruthy()
    expect(screen.getByText(/Not available: AI suggestions are off/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Request a/ })).toBeNull() // hidden while AI is off; the reason stays as text
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Open the details form' })[0]!)
    expect(s.props.onOpenOverview).toHaveBeenCalled()
  })

  it('failed: names the reason and says nothing changed; the safe code is mapped, never raw text', async () => {
    await show(setup({}, emptyPanel({ attempt: { status: 'failed', reason: 'failed', errorCode: 'provider_timeout', provider: 'p', model: 'm', createdAt: '2026-11-29T09:00:00.000Z' }, regenerate: { allowed: true, reason: 'previous_failed', lastCost: null } })))
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('did not answer in time')
    expect(alert.textContent).toContain('Nothing on the product was changed')
    expect((screen.getByRole('button', { name: 'Request a new suggestion' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('pending is announced and regeneration is refused while it runs', async () => {
    await show(setup({}, emptyPanel({ attempt: { status: 'pending', reason: 'failed', errorCode: null, provider: 'p', model: 'm', createdAt: '2026-11-29T09:00:00.000Z' }, regenerate: { allowed: false, reason: 'generation_in_progress', lastCost: null } })))
    expect(screen.getByText('A suggestion is being generated')).toBeTruthy()
    expect(screen.getByText(/Not available: a suggestion is being generated/)).toBeTruthy()
  })

  it('error state offers Try again and keeps the manual route', async () => {
    const s = setup({ status: 'error', data: undefined, error: 'Something went wrong.' })
    await show(s)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(s.props.onRetry).toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Open the details form' })).toBeTruthy()
  })
})

describe('SuggestionPanel dialogs', () => {
  it('the confirm step (with an agreement checkbox) and the dismiss step have no axe violations in light and dark', async () => {
    const user = userEvent.setup()
    await show(setup())
    await user.click(box('Description'))
    await user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    const dialog = await screen.findByRole('alertdialog')
    expect(await axeViolations(dialog, false)).toEqual([])
    expect(await axeViolations(dialog, true)).toEqual([])
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await user.click(screen.getByRole('button', { name: 'Dismiss suggestion' }))
    const second = await screen.findByRole('alertdialog')
    expect(await axeViolations(second, false)).toEqual([])
    expect(await axeViolations(second, true)).toEqual([])
  })
})

describe('SuggestionPanel review', () => {
  it('labels the suggestion as AI, shows provenance, cost and the advisory verification list', async () => {
    await show(setup())
    expect(screen.getAllByText('AI suggestion').length).toBeGreaterThan(1)
    expect(screen.getByText('fixture-provider, fixture-model')).toBeTruthy()
    expect(screen.getByText(/1,800 input tokens, 420 output tokens/)).toBeTruthy()
    expect(screen.getByText(/€0\.0123/)).toBeTruthy()
    const verification = screen.getByText('Verification required').parentElement!.parentElement!
    expect(within(verification).getByText('Age')).toBeTruthy()
    expect(verification.textContent).toContain('advisory')
    expect(screen.getByText('Light tarnish on the base')).toBeTruthy()
  })

  it('shows unknown values as unknown and never fills them in', async () => {
    await show(setup())
    expect(screen.getAllByText(/Unknown/).length).toBeGreaterThan(0)
    expect(screen.getByText('Year made')).toBeTruthy()
    expect(screen.getByText(/Unknown \(not applied\)/)).toBeTruthy()
    expect(screen.getByText(/The back of the base is not visible/)).toBeTruthy()
    expect(screen.getByText(/the model did not provide this/)).toBeTruthy()
    expect((box('Condition') as HTMLInputElement).disabled).toBe(true)
  })

  it('ticks only additive fields by default; replacing and edited-since fields start unticked', async () => {
    await show(setup())
    expect((box('Title') as HTMLInputElement).checked).toBe(true)
    expect((box('Keywords') as HTMLInputElement).checked).toBe(true)
    expect((box('Attributes') as HTMLInputElement).checked).toBe(true)
    expect((box('Category') as HTMLInputElement).checked).toBe(false)
    expect((box('Description') as HTMLInputElement).checked).toBe(false)
    expect(screen.getByRole('button', { name: 'Apply selected fields (3)' })).toBeTruthy()
  })

  it('every status has text, not colour alone; the stale field says why', async () => {
    await show(setup())
    expect(screen.getByText('You edited this after the suggestion was made')).toBeTruthy()
    expect(screen.getByText('You edited')).toBeTruthy()
    expect(screen.getByText(/This field was changed after the suggestion was made/)).toBeTruthy()
    expect(screen.getByText('Replaces the current value')).toBeTruthy()
    expect(box('Description').getAttribute('aria-describedby')).toBeTruthy()
  })

  it('can be operated with the keyboard alone: Space toggles, Tab skips the disabled Condition, Enter on Apply opens the confirm step', async () => {
    const user = userEvent.setup()
    await show(setup())
    box('Title').focus()
    await user.keyboard(' ')
    expect((box('Title') as HTMLInputElement).checked).toBe(false)
    expect(screen.getByRole('button', { name: 'Apply selected fields (2)' })).toBeTruthy()
    await user.tab()
    expect(document.activeElement).toBe(box('Description'))
    await user.keyboard(' ')
    expect((box('Description') as HTMLInputElement).checked).toBe(true)
    await user.tab()
    expect(document.activeElement).toBe(box('Category'))
    await user.tab() // Condition is disabled (unknown): it is skipped
    expect(document.activeElement).toBe(box('Keywords'))
    expect((box('Condition') as HTMLInputElement).disabled).toBe(true)
    await user.tab()
    expect(document.activeElement).toBe(box('Attributes'))
    await user.tab()
    const apply = screen.getByRole('button', { name: 'Apply selected fields (3)' })
    expect(document.activeElement).toBe(apply)
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('alertdialog')).toBeTruthy()
  })

  it('the confirm step names exactly the fields that change, applies only those, and moves focus to the result', async () => {
    const user = userEvent.setup()
    const s = setup()
    await show(s)
    await user.click(box('Category')) // replaces
    await user.click(box('Attributes')) // untick
    await user.click(screen.getByRole('button', { name: 'Apply selected fields (3)' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByRole('heading', { name: 'Apply 3 fields to P-1?' })).toBeTruthy()
    const items = within(dialog).getAllByRole('listitem').map((li) => li.textContent ?? '')
    expect(items).toHaveLength(3)
    expect(items[0]).toBe('TitleEmpty to Brass candle holder, two arm')
    expect(items[1]).toBe('CategoryHomeware to Candle holdersThis replaces a value that is on the product now.')
    expect(items[2]).toBe('KeywordsAdds candle, holder. Existing keywords stay.')
    expect(dialog.textContent).toContain('Title')
    expect(dialog.textContent).toContain('Empty to Brass candle holder, two arm')
    expect(dialog.textContent).toContain('Category')
    expect(dialog.textContent).toContain('Homeware to Candle holders')
    expect(dialog.textContent).toContain('This replaces a value that is on the product now.')
    expect(dialog.textContent).toContain('Adds candle, holder')
    expect(dialog.textContent).not.toContain('Material')
    expect(dialog.textContent).not.toContain('Description')

    await user.click(within(dialog).getByRole('button', { name: 'Apply 3 fields' }))
    await waitFor(() => expect(s.apply).toHaveBeenCalledTimes(1))
    expect(s.apply).toHaveBeenCalledWith({ generationId: GEN, expectedVersion: 3, fields: ['title', 'category', 'keywords'], confirmStale: [] })
    const status = await screen.findByTestId('suggestion-status')
    await waitFor(() => expect(status.textContent).toContain('Updated title, category, and keywords on P-1'))
    expect(status.textContent).not.toMatch(/version/i)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'AI suggestions' })))
    expect(s.onChanged).toHaveBeenCalled()
  })

  it('Escape closes the confirm step without applying, and focus returns to the Apply button', async () => {
    const user = userEvent.setup()
    const s = setup()
    await show(s)
    const trigger = screen.getByRole('button', { name: /Apply selected fields/ })
    await user.click(trigger)
    await screen.findByRole('alertdialog')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(s.apply).not.toHaveBeenCalled()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('a field edited since the suggestion needs its own agreement before the confirm button works', async () => {
    const user = userEvent.setup()
    const s = setup()
    await show(s)
    await user.click(box('Description'))
    await user.click(screen.getByRole('button', { name: 'Apply selected fields (4)' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByText('You edited this field after the suggestion was made')).toBeTruthy()
    const confirm = within(dialog).getByRole('button', { name: 'Apply 4 fields' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    await user.click(within(dialog).getByRole('checkbox', { name: 'Replace my edit of description' }))
    expect(confirm.disabled).toBe(false)
    await user.click(confirm)
    await waitFor(() => expect(s.apply).toHaveBeenCalledTimes(1))
    expect(s.apply.mock.calls[0]![0]).toMatchObject({ fields: ['title', 'description', 'keywords', 'attributes'], confirmStale: ['description'] })
    expect(screen.getByTestId('suggestion-status').textContent).toContain('Updated title, description, keywords, and attributes')
  })

  it('agreement is asked again each time the confirm step opens', async () => {
    const user = userEvent.setup()
    await show(setup())
    await user.click(box('Description'))
    const open = () => user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    await open()
    let dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('checkbox', { name: 'Replace my edit of description' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await open()
    dialog = await screen.findByRole('alertdialog')
    expect((within(dialog).getByRole('checkbox', { name: 'Replace my edit of description' }) as HTMLInputElement).checked).toBe(false)
  })

  it('a stale answer from the server applies nothing and says which fields', async () => {
    const user = userEvent.setup()
    const s = setup()
    s.apply.mockResolvedValueOnce({ ok: false, code: 'stale_fields', fields: ['title'], latest: product({ version: 4 }) })
    await show(s)
    await user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^Apply \d fields$/ }))
    const alert = await screen.findByText(/You edited title after this suggestion was made/)
    expect(alert.closest('[role="alert"]')).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('a version conflict applies nothing and asks the owner to check again', async () => {
    const user = userEvent.setup()
    const s = setup()
    s.apply.mockResolvedValueOnce({ ok: false, code: 'version_conflict', latest: product({ version: 9 }) })
    await show(s)
    await user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^Apply \d fields$/ }))
    expect(await screen.findByText(/changed elsewhere/)).toBeTruthy()
    expect(screen.getByText(/compared again/)).toBeTruthy()
  })

  it('a failing request keeps the confirm step open with the public message', async () => {
    const user = userEvent.setup()
    const s = setup()
    s.apply.mockRejectedValueOnce(new Error('internal_error'))
    await show(s)
    await user.click(screen.getByRole('button', { name: /Apply selected fields/ }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: /^Apply \d fields$/ }))
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('Nothing was applied. Something went wrong on our side'))
  })

  it('nothing selected: Apply is unavailable and the count says so', async () => {
    const user = userEvent.setup()
    await show(setup())
    for (const name of ['Title', 'Keywords', 'Attributes']) await user.click(box(name))
    expect((screen.getByRole('button', { name: 'Apply selected fields' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('No field is selected.')).toBeTruthy()
  })

  it('a field that already matches cannot be ticked and says so', async () => {
    const data = readyPanel()
    data.suggestion!.fields[2] = suggestionField('category', { status: 'same', current: 'Homeware', suggested: 'Homeware', after: 'Homeware' })
    data.suggestion!.appliedFields = ['category']
    await show(setup({}, data))
    expect((box('Category') as HTMLInputElement).disabled).toBe(true)
    expect(screen.getByText(/Already matches the product \(applied from this suggestion\)/)).toBeTruthy()
  })

  it('dismiss asks first, names the effect, then records and announces', async () => {
    const user = userEvent.setup()
    const s = setup()
    await show(s)
    await user.click(screen.getByRole('button', { name: 'Dismiss suggestion' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('Nothing on P-1 changes')
    await user.click(within(dialog).getByRole('button', { name: 'Dismiss suggestion' }))
    await waitFor(() => expect(s.dismiss).toHaveBeenCalledWith(GEN))
    await waitFor(() => expect(screen.getByTestId('suggestion-status').textContent).toContain('Suggestion dismissed'))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'AI suggestions' })))
  })

  it('regeneration shows why it is refused (unchanged input, cached) and stays unavailable', async () => {
    const s = setup()
    await show(s)
    expect(screen.getByText(/the saved suggestion is reused at no cost/)).toBeTruthy()
    const button = screen.getByRole('button', { name: 'Request a new suggestion' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('aria-describedby')).toBeTruthy()
    expect(s.regenerate).not.toHaveBeenCalled()
  })

  it('regeneration, when allowed, states the reason and last cost, records one request and announces it', async () => {
    const user = userEvent.setup()
    const s = setup({}, readyPanel({ regenerate: { allowed: true, reason: 'inputs_changed', lastCost: { micros: '12300', currency: 'EUR' } } }))
    await show(s)
    expect(screen.getByText(/Photos or the title changed after this suggestion was made/)).toBeTruthy()
    expect(screen.queryByText(/Regenerate/)).toBeNull()
    expect(screen.getByText(/The last run cost about €0\.0123/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Request a new suggestion' }))
    await waitFor(() => expect(s.regenerate).toHaveBeenCalledTimes(1))
    const status = screen.getByTestId('suggestion-status')
    await waitFor(() => expect(status.textContent).toContain('Request recorded'))
    expect(status.textContent).toContain('Nothing will run until AI generation is switched on')
    expect(status.textContent).not.toMatch(/picks it up|AI service/)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'AI suggestions' })))
  })

  it('a refused regeneration (rules changed meanwhile) shows the reason instead of failing silently', async () => {
    const user = userEvent.setup()
    const s = setup({}, readyPanel({ regenerate: { allowed: true, reason: 'inputs_changed', lastCost: null } }))
    s.regenerate.mockResolvedValueOnce({ ok: false, reason: 'already_requested' } as never)
    await show(s)
    await user.click(screen.getByRole('button', { name: 'Request a new suggestion' }))
    await waitFor(() => expect(screen.getByTestId('suggestion-status').textContent).toContain('a request is already recorded'))
  })

  it('the live region exists from the start (so announcements are read) and is empty until something happens', async () => {
    await show(setup())
    const status = screen.getByTestId('suggestion-status')
    expect(status.getAttribute('role')).toBe('status')
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.textContent).toBe('')
    expect(status.className).toContain('sr-only') // hidden from sight while empty, still in the accessibility tree
  })
})
