// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { ReportExportApi } from '../../src/lib/report-export-api'
import type { ReportSearch } from '../../src/lib/reports'
import { axeViolations } from './dom'
import { fakeReportsApi } from './report-fixtures'
import { renderReports } from './reports-dom'
import { exportDto, fakeSavedApi, listDto, runDto, savedDto, sid } from './saved-fixtures'

const text = (el: HTMLElement) => el.textContent ?? ''
const field = (scope: HTMLElement, name: string) => within(scope).getByLabelText(new RegExp(`^${name}\\*?$`)) as HTMLInputElement
const panel = async () => screen.findByRole('region', { name: 'Saved reports' })
const row = async (name: string) => (await panel()).querySelector<HTMLElement>(`[data-saved-report="${name}"]`)!
const exportApi = (): ReportExportApi => ({ request: vi.fn(), get: vi.fn() })

async function show(saved = fakeSavedApi([savedDto()]), options: Parameters<typeof renderReports>[1] = {}) {
  const view = await renderReports(fakeReportsApi(), { saved, exportApi: exportApi(), pollMs: 20, ...options })
  return { ...view, saved, user: userEvent.setup() }
}

describe('the list', () => {
  it('shows each report with its period, filters, schedule, next run, newest run with its download link, and the limits', async () => {
    await show(fakeSavedApi([
      savedDto(),
      savedDto({ id: sid(2), name: 'Q3 fixed', period: { kind: 'fixed', from: '2026-07-01', to: '2026-09-30' }, resolved: { from: '2026-07-01', to: '2026-09-30', timezone: 'Europe/Helsinki' }, schedule: null, scheduleText: null, scheduleStatus: 'none', nextRunAt: null, lastRun: null, format: 'pdf', scope: { timezone: 'Europe/Helsinki', dateBasis: 'paid', currency: 'EUR', accountIds: null, category: 'Lamps', groupBy: 'month' } }),
    ]))
    const a = await row('Monthly sales')
    expect(text(a)).toContain('Last month, now Nov 1, 2026 to Nov 30, 2026')
    expect(text(a)).toContain('Every Monday at 08:30 (Europe/Helsinki).')
    expect(text(a)).toMatch(/Next run Dec 7, 2026, 8:30/)
    expect(text(a)).toContain('Scheduled')
    expect(a.querySelector('[data-last-run="Ready"]')).toBeTruthy()
    expect(within(a).getByRole('link', { name: /Download report-2026-11-01-to-2026-11-30\.xlsx/ }).getAttribute('href')).toBe('/api/exports/30000000-0000-4000-8000-000000000001')
    const b = await row('Q3 fixed')
    expect(text(b)).toContain('Jul 1, 2026 to Sep 30, 2026')
    expect(text(b)).toContain('PDF')
    expect(text(b)).toContain('payment date, EUR only, all accounts, category Lamps, by month')
    expect(text(b)).toContain('Not run yet.')
    expect(within(b).queryByRole('button', { name: /schedule/ })).toBeNull()
    expect(text(await panel())).toContain('2 of 50 saved reports, 1 of 10 schedules on.')
  })

  it('shows a preparing run, a failed run with its fixed reason, an expired file and a run that could not start', async () => {
    await show(fakeSavedApi([
      savedDto({ id: sid(1), name: 'Prep', lastRun: runDto({ export: exportDto({ status: 'generating', downloadUrl: null, fileName: null }) }) }),
      savedDto({ id: sid(2), name: 'Broken file', lastRun: runDto({ export: exportDto({ status: 'failed', errorCode: 'storage_write_failed', errorMessage: 'The file could not be written to storage.', downloadUrl: null, fileName: null }) }) }),
      savedDto({ id: sid(3), name: 'Old file', lastRun: runDto({ export: exportDto({ status: 'expired', downloadUrl: null, fileName: null }) }) }),
      savedDto({ id: sid(4), name: 'Refused', lastRun: runDto({ outcome: 'refused', errorCode: 'range_reversed', errorMessage: 'The start date is after the end date.', export: null }) }),
    ]))
    expect(text(await row('Prep'))).toMatch(/Last run\s*Preparing/)
    expect(text(await row('Broken file'))).toContain('The file could not be written to storage.')
    expect(text(await row('Old file'))).toContain('removed after its retention period')
    expect(text(await row('Refused'))).toMatch(/Not run.*The start date is after the end date\./)
  })

  it('a schedule the scheduler switched off says why and what to do, in words', async () => {
    await show(fakeSavedApi([savedDto({ scheduleStatus: 'disabled', nextRunAt: null, disabledReason: 'account_missing', disabledMessage: 'A marketplace account in the filters no longer exists.' })]))
    const r = await row('Monthly sales')
    expect(text(r)).toContain('Schedule switched off')
    expect(text(r)).toContain('This schedule was switched off')
    expect(text(r)).toContain('A marketplace account in the filters no longer exists. Nothing was prepared.')
    expect(within(r).queryByRole('button', { name: 'Pause schedule' })).toBeNull()
  })

  it('an unreadable saved scope is named, and Open says why it cannot show it', async () => {
    const { user } = await show(fakeSavedApi([savedDto({ readable: false, period: null, scope: null, resolved: null, problem: 'scope_unreadable', problemMessage: 'The saved filters could not be read (they were saved by another version of the app).' })]))
    const r = await row('Monthly sales')
    expect(text(r)).toContain('The saved filters could not be read')
    await user.click(within(r).getByRole('button', { name: 'Open' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/cannot be shown here because its saved filters could not be read/)
  })

  it('has an empty state that teaches the next step', async () => {
    await show(fakeSavedApi([]))
    expect(text(await panel())).toContain('No saved reports yet. Set the filters you want, then choose “Save this report”.')
  })

  it('without a saved-reports API the panel and the export button are not shown (older embedders keep working)', async () => {
    await renderReports(fakeReportsApi())
    await screen.findByRole('heading', { name: 'Reports' })
    expect(screen.queryByRole('region', { name: 'Saved reports' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Export' })).toBeNull()
  })
})

describe('loading and failure of the list', () => {
  it('a failed load shows the sentence with Try again, and Try again loads it', async () => {
    const saved = fakeSavedApi([savedDto()])
    saved.list.mockRejectedValueOnce(new Error('internal_error'))
    const { user } = await show(saved)
    const alert = await screen.findByText('Saved reports could not be loaded')
    expect(alert.closest('[role=alert]')!.textContent).toContain('Something went wrong on our side')
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await row('Monthly sales')).toBeTruthy()
  })

  it('a failed refresh keeps the last list visible and says so', async () => {
    const saved = fakeSavedApi([savedDto()])
    const { user, queryClient } = await show(saved)
    await row('Monthly sales')
    saved.list.mockRejectedValue(new Error('internal_error'))
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ['reports', 'saved'] }) })
    await screen.findByText('Showing the last list; the refresh failed')
    expect(await row('Monthly sales')).toBeTruthy()
    saved.list.mockImplementation(async () => listDto([savedDto()]))
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText('Showing the last list; the refresh failed')).toBeNull())
  })

  it('reads the list again while a run is being prepared and shows it ready when it is', async () => {
    const preparing = savedDto({ lastRun: runDto({ export: exportDto({ status: 'requested', downloadUrl: null, fileName: null }) }) })
    const saved = fakeSavedApi([preparing])
    saved.list.mockResolvedValueOnce(listDto([preparing])).mockResolvedValue(listDto([savedDto()]))
    await show(saved)
    await waitFor(() => expect(text(screen.getByRole('region', { name: 'Saved reports' }))).toMatch(/Last run\s*Preparing/))
    await waitFor(() => expect(text(screen.getByRole('region', { name: 'Saved reports' }))).toMatch(/Last run\s*Ready/))
    expect(saved.list.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

describe('save this report', () => {
  it('saves the screen filters with a relative period, the section metrics and a weekly schedule', async () => {
    const saved = fakeSavedApi([])
    const { user } = await show(saved, { search: { cur: 'EUR', basis: 'paid', group: 'month', cat: 'Lamps' } })
    await user.click(await screen.findByRole('button', { name: 'Save this report' }))
    const dialog = await screen.findByRole('dialog', { name: 'Save this report' })
    expect(text(within(dialog).getByText(/paid|payment/, { selector: '[data-saved-filters]' }))).toBe('payment date, EUR only, all accounts, category Lamps, by month')
    await user.type(field(screen.getByRole('dialog'), 'Name'), '  Monthly   sales ')
    await user.selectOptions(field(dialog, 'Period'), 'lastMonth')
    expect(within(dialog).queryByLabelText(/^From\*?$/)).toBeNull()
    await user.click(within(dialog).getByRole('checkbox', { name: /Prepare this report on a schedule/ }))
    await user.selectOptions(field(dialog, 'On'), '1')
    await user.clear(field(screen.getByRole('dialog'), 'At'))
    await user.type(field(screen.getByRole('dialog'), 'At'), '08:30')
    await user.click(within(dialog).getByRole('button', { name: /Save report/ }))
    await waitFor(() => expect(saved.create).toHaveBeenCalledTimes(1))
    expect(saved.create).toHaveBeenCalledWith({
      name: 'Monthly sales', format: 'xlsx', metricIds: ['sales.revenue', 'sales.contribution', 'finance.fees_refunds'],
      scope: { period: { kind: 'relative', preset: 'lastMonth' }, dateBasis: 'paid', currency: 'EUR', category: 'Lamps', groupBy: 'month' },
      schedule: { cadence: 'weekly', time: '08:30', timezone: 'Europe/Helsinki', weekday: 1 }, enabled: true,
    })
    expect((await within(await panel()).findByRole('status')).textContent).toContain('Saved “Monthly sales”.')
    expect(await row('Monthly sales')).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: 'Save this report' })).toBeNull()
  })

  it('saves exact dates from the screen period without a schedule', async () => {
    const saved = fakeSavedApi([])
    const { user } = await show(saved, { search: { from: '2026-05-01', to: '2026-05-31' } })
    await user.click(await screen.findByRole('button', { name: 'Save this report' }))
    await user.type(field(screen.getByRole('dialog'), 'Name'), 'May')
    expect((field(screen.getByRole('dialog'), 'From')).value).toBe('2026-05-01')
    await user.click(screen.getByRole('button', { name: /Save report/ }))
    await waitFor(() => expect(saved.create).toHaveBeenCalled())
    expect(saved.create.mock.calls[0]![0]).toMatchObject({ name: 'May', scope: { period: { kind: 'fixed', from: '2026-05-01', to: '2026-05-31' } } })
    expect(saved.create.mock.calls[0]![0]).not.toHaveProperty('schedule')
  })

  it('checks the form before sending: name, dates and schedule fields are named, nothing is sent', async () => {
    const saved = fakeSavedApi([])
    const { user } = await show(saved)
    await user.click(await screen.findByRole('button', { name: 'Save this report' }))
    const dialog = await screen.findByRole('dialog', { name: 'Save this report' })
    await user.click(within(dialog).getByRole('button', { name: /Save report/ }))
    expect(text(dialog)).toContain('Enter a name for this report.')
    await user.type(field(screen.getByRole('dialog'), 'Name'), 'X')
    await user.clear(field(screen.getByRole('dialog'), 'From'))
    await user.click(within(dialog).getByRole('checkbox', { name: /Prepare this report on a schedule/ }))
    await user.clear(field(screen.getByRole('dialog'), 'At'))
    await user.click(within(dialog).getByRole('button', { name: /Save report/ }))
    expect(text(dialog)).toContain('Enter a real calendar date.')
    expect(text(dialog)).toContain('Enter the time as hours and minutes')
    expect(saved.create).not.toHaveBeenCalled()
  })

  it('a refusal stays in the dialog next to its field (name taken), an unexpected error is a sentence, and the second try succeeds', async () => {
    const saved = fakeSavedApi([])
    saved.create.mockRejectedValueOnce(new Error('name_taken')).mockRejectedValueOnce(new Error('internal_error')).mockRejectedValueOnce(new TypeError('fetch failed'))
    const { user } = await show(saved)
    await user.click(await screen.findByRole('button', { name: 'Save this report' }))
    const dialog = await screen.findByRole('dialog', { name: 'Save this report' })
    await user.type(field(screen.getByRole('dialog'), 'Name'), 'Same')
    await user.click(within(dialog).getByRole('button', { name: /Save report/ }))
    await waitFor(() => expect(text(dialog)).toContain('Another saved report already has this name'))
    expect(field(screen.getByRole('dialog'), 'Name').getAttribute('aria-invalid')).toBe('true')
    await user.click(within(dialog).getByRole('button', { name: /Save report/ }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Something went wrong on our side. Try again in a moment.')
    await user.click(within(dialog).getByRole('button', { name: /Save report/ }))
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('Could not reach the server'))
    await user.click(within(dialog).getByRole('button', { name: /Save report/ }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Save this report' })).toBeNull())
    expect(saved.create).toHaveBeenCalledTimes(4)
  })

  it('asks before discarding typed work', async () => {
    const { user } = await show(fakeSavedApi([]))
    await user.click(await screen.findByRole('button', { name: 'Save this report' }))
    await user.type(field(screen.getByRole('dialog'), 'Name'), 'Draft')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await screen.findByRole('alertdialog', { name: 'Discard your changes?' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Discard and close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Save this report' })).toBeNull())
  })
})

describe('edit', () => {
  it('sends the version and only what changed; a changed period sends the stored filters whole', async () => {
    const saved = fakeSavedApi([savedDto({ scope: { timezone: 'Europe/Helsinki', dateBasis: 'paid', currency: 'EUR', accountIds: null, category: null, groupBy: 'none' } })])
    const { user } = await show(saved)
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit saved report' })
    expect((field(screen.getByRole('dialog'), 'Name')).value).toBe('Monthly sales')
    await user.clear(field(screen.getByRole('dialog'), 'Name'))
    await user.type(field(screen.getByRole('dialog'), 'Name'), 'Renamed')
    await user.selectOptions(field(dialog, 'Period'), 'last30')
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(saved.update).toHaveBeenCalledTimes(1))
    expect(saved.update).toHaveBeenCalledWith({
      id: sid(1), version: 3, name: 'Renamed', format: 'xlsx', scope: { period: { kind: 'relative', preset: 'last30' }, timezone: 'Europe/Helsinki', dateBasis: 'paid', currency: 'EUR', accountIds: null, category: null, groupBy: 'none' },
      schedule: { cadence: 'weekly', time: '08:30', timezone: 'Europe/Helsinki', weekday: 1 }, enabled: true,
    })
    expect((await within(await panel()).findByRole('status')).textContent).toContain('Saved changes to “Renamed”.')
  })

  it('removes the schedule when it is switched off in the form', async () => {
    const saved = fakeSavedApi([savedDto()])
    const { user } = await show(saved)
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit saved report' })
    await user.click(within(dialog).getByRole('checkbox', { name: /Prepare this report on a schedule/ }))
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(saved.update).toHaveBeenCalled())
    expect(saved.update.mock.calls[0]![0]).toMatchObject({ schedule: null })
    expect(saved.update.mock.calls[0]![0]).not.toHaveProperty('scope')
  })

  it('can replace the saved filters with the ones on screen', async () => {
    const saved = fakeSavedApi([savedDto()])
    const { user } = await show(saved, { search: { cur: 'USD' } })
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit saved report' })
    await user.click(within(dialog).getByRole('checkbox', { name: /Replace the saved filters/ }))
    expect(text(dialog.querySelector('[data-saved-filters]') as HTMLElement)).toBe('order date, USD only, all accounts')
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(saved.update).toHaveBeenCalled())
    expect(saved.update.mock.calls[0]![0].scope).toMatchObject({ period: { kind: 'relative', preset: 'lastMonth' }, currency: 'USD' })
  })

  it('a report changed elsewhere reloads the latest values into the form and asks for a second look', async () => {
    const saved = fakeSavedApi([savedDto()])
    const { user } = await show(saved)
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit saved report' })
    saved.update.mockResolvedValueOnce({ ok: false, code: 'version_conflict', latest: savedDto({ name: 'Changed elsewhere', version: 4 }) })
    await user.clear(field(screen.getByRole('dialog'), 'Name'))
    await user.type(field(screen.getByRole('dialog'), 'Name'), 'Mine')
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('changed elsewhere')
    expect(field(screen.getByRole('dialog'), 'Name').value).toBe('Changed elsewhere')
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(saved.update).toHaveBeenCalledTimes(2))
    expect(saved.update.mock.calls[1]![0]).toMatchObject({ version: 4, name: 'Changed elsewhere' })
  })

  it('a refusal while saving (account gone) is shown in the dialog, which stays open', async () => {
    const saved = fakeSavedApi([savedDto()])
    saved.update.mockRejectedValueOnce(new Error('account_missing'))
    const { user } = await show(saved)
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Edit' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit saved report' })
    await user.clear(field(screen.getByRole('dialog'), 'Name'))
    await user.type(field(screen.getByRole('dialog'), 'Name'), 'X')
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe('A marketplace account in the filters no longer exists.')
    expect(screen.getByRole('dialog', { name: 'Edit saved report' })).toBeTruthy()
  })
})

describe('run now, pause and resume, open, delete', () => {
  it('Run now queues the report and says it is being prepared', async () => {
    const { user, saved } = await show()
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(saved.run).toHaveBeenCalledWith(sid(1)))
    expect((await within(await panel()).findByRole('status')).textContent).toContain('Preparing “Monthly sales”.')
    await waitFor(() => expect(text(screen.getByRole('region', { name: 'Saved reports' }))).toMatch(/Last run\s*Preparing/))
  })

  it('a transient failure of Run now says so and Try again repeats it; a refusal has no Try again', async () => {
    const saved = fakeSavedApi([savedDto()])
    saved.run.mockRejectedValueOnce(new Error('internal_error')).mockRejectedValueOnce(new Error('scope_unreadable'))
    const { user } = await show(saved)
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Run now' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Something went wrong on our side')
    await user.click(within(alert).getByRole('button', { name: 'Try again' }))
    const second = await screen.findByText(/could not be read/)
    expect(second.closest('[role=alert]')!.textContent).not.toContain('Try again')
    await user.click(within(second.closest('[role=alert]') as HTMLElement).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('too many open exports is a retryable sentence', async () => {
    const saved = fakeSavedApi([savedDto()])
    saved.run.mockRejectedValueOnce(new Error('too_many_open'))
    const { user } = await show(saved)
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Run now' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Five exports are already being prepared')
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('pauses and resumes the schedule with the version, and says what happened', async () => {
    const { user, saved } = await show()
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Pause schedule' }))
    await waitFor(() => expect(saved.update).toHaveBeenCalledWith({ id: sid(1), version: 3, enabled: false }))
    expect((await within(await panel()).findByRole('status')).textContent).toContain('The schedule of “Monthly sales” is paused.')
    expect(text(await row('Monthly sales'))).toContain('Paused: it will not run until you resume it.')
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Resume schedule' }))
    await waitFor(() => expect(saved.update).toHaveBeenLastCalledWith({ id: sid(1), version: 4, enabled: true }))
    expect((await within(await panel()).findByRole('status')).textContent).toMatch(/is on\. Next run/)
  })

  it('a conflict while pausing reloads the list and says so; a server error offers Try again', async () => {
    const saved = fakeSavedApi([savedDto()])
    saved.update.mockResolvedValueOnce({ ok: false, code: 'version_conflict', latest: savedDto({ version: 9 }) }).mockRejectedValueOnce(new Error('internal_error'))
    const { user } = await show(saved)
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Pause schedule' }))
    expect((await screen.findByRole('alert')).textContent).toContain('was changed elsewhere')
    await user.click(screen.getByRole('button', { name: 'Dismiss' }))
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Pause schedule' }))
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('Open applies the saved filters with the period resolved now, keeping the section', async () => {
    const onSearch = vi.fn()
    const { user } = await show(fakeSavedApi([savedDto({ scope: { timezone: 'Europe/Helsinki', dateBasis: 'paid', currency: 'EUR', accountIds: ['10000000-0000-4000-8000-000000000001'], category: 'Lamps', groupBy: 'month' } })]), { search: { tab: 'inventory' }, onSearch })
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Open' }))
    expect(onSearch).toHaveBeenCalledWith({ tab: 'inventory', from: '2026-11-01', to: '2026-11-30', basis: 'paid', cur: 'EUR', acct: '10000000-0000-4000-8000-000000000001', cat: 'Lamps', group: 'month' } satisfies ReportSearch)
  })

  it('Open refuses plainly when the report filters several accounts', async () => {
    const { user } = await show(fakeSavedApi([savedDto({ scope: { timezone: 'Europe/Helsinki', dateBasis: 'ordered', currency: null, accountIds: ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'], category: null, groupBy: 'none' } })]))
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Open' }))
    expect((await screen.findByRole('alert')).textContent).toContain('filters several accounts')
  })

  it('Delete asks first, then removes; a failure stays in the dialog and Delete again retries', async () => {
    const saved = fakeSavedApi([savedDto()])
    saved.remove.mockRejectedValueOnce(new Error('internal_error'))
    const { user } = await show(saved)
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Delete' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete this saved report?' })
    expect(text(dialog)).toContain('Files it already prepared stay available until they expire.')
    await user.click(within(dialog).getByRole('button', { name: 'Delete saved report' }))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Press Delete again to retry.')
    await user.click(within(dialog).getByRole('button', { name: 'Delete saved report' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect((await within(await panel()).findByRole('status')).textContent).toContain('Deleted “Monthly sales”.')
    expect(text(await panel())).toContain('No saved reports yet.')
  })

  it('deleting a report that is already gone closes the dialog and reloads the list', async () => {
    const saved = fakeSavedApi([savedDto()])
    saved.remove.mockRejectedValueOnce(new Error('not_found'))
    const { user } = await show(saved)
    await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Delete' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete saved report' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(saved.list.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

describe('run history', () => {
  const history = [
    runDto({ id: sid(21), missedRuns: 2 }),
    runDto({ id: sid(22), trigger: 'manual', scheduledFor: null, export: exportDto({ id: sid(32), status: 'failed', errorCode: 'generation_failed', errorMessage: 'The file could not be generated. Try again.', downloadUrl: null, fileName: null }) }),
    runDto({ id: sid(23), export: exportDto({ id: sid(33), status: 'generating', downloadUrl: null, fileName: null }) }),
    runDto({ id: sid(24), outcome: 'refused', errorCode: 'invalid_account', errorMessage: 'An account filter is not valid.', export: null }),
    runDto({ id: sid(25), export: exportDto({ id: sid(35), status: 'expired', downloadUrl: null, fileName: null }) }),
  ]
  const open = async (api = fakeSavedApi([savedDto()], { runs: vi.fn(async () => ({ runs: history })) })) => {
    const view = await show(api)
    await view.user.click(within(await row('Monthly sales')).getByRole('button', { name: 'History' }))
    return { ...view, dialog: await screen.findByRole('dialog', { name: 'History of Monthly sales' }) }
  }

  it('lists scheduled and manual runs with each status, the download link, the missed-run note and every failure reason', async () => {
    const { dialog } = await open()
    const items = within(dialog).getAllByRole('listitem')
    expect(items.map((i) => i.getAttribute('data-run-status'))).toEqual(['Ready', 'Failed', 'Preparing', 'Not run', 'Expired'])
    expect(text(items[0]!)).toContain('Scheduled for Dec 1, 2026')
    expect(text(items[0]!)).toContain('also covers 2 earlier scheduled runs')
    expect(text(items[0]!)).toContain('It ran once, not 3 times.')
    expect(text(items[0]!)).toContain('Period Nov 1, 2026 to Nov 30, 2026 (Europe/Helsinki)')
    expect(within(items[0]!).getByRole('link', { name: /Download report-2026-11-01/ }).getAttribute('href')).toContain('/api/exports/')
    expect(text(items[0]!)).toContain('available until 2026-12-08')
    expect(text(items[1]!)).toContain('Run now,')
    expect(within(items[1]!).getByRole('alert').textContent).toContain('The file could not be generated.')
    expect(text(items[3]!)).toContain('An account filter is not valid.')
    expect(within(items[3]!).queryByRole('button', { name: 'Run again' })).toBeNull()
    expect(within(items[4]!).getByRole('button', { name: 'Run again' })).toBeTruthy()
  })

  it('Run again queues a new run and a failure shows its sentence with Try again', async () => {
    const api = fakeSavedApi([savedDto()], { runs: vi.fn(async () => ({ runs: history })) })
    api.run.mockRejectedValueOnce(new Error('internal_error'))
    const { dialog, user } = await open(api)
    await user.click(within(dialog).getAllByRole('button', { name: 'Run again' })[0]!)
    const alert = await within(dialog).findByText('The report could not be started')
    expect(alert.closest('[role=alert]')!.textContent).toContain('Something went wrong on our side')
    await user.click(within(alert.closest('[role=alert]') as HTMLElement).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(api.run).toHaveBeenCalledTimes(2))
  })

  it('a failed load has Try again, an empty history says what to do, and a failed refresh keeps the old runs', async () => {
    const api = fakeSavedApi([savedDto()], { runs: vi.fn().mockRejectedValueOnce(new Error('internal_error')).mockResolvedValueOnce({ runs: [] }).mockResolvedValue({ runs: history }) })
    const { dialog, user, queryClient } = await open(api)
    await within(dialog).findByText('The history could not be loaded')
    await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
    await within(dialog).findByText(/No runs yet\./)
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ['reports', 'saved', 'runs', sid(1)] }) })
    await within(dialog).findAllByRole('listitem')
    api.runs.mockRejectedValue(new Error('internal_error'))
    await act(async () => { await queryClient.invalidateQueries({ queryKey: ['reports', 'saved', 'runs', sid(1)] }) })
    await within(dialog).findByText('Showing the last list; the refresh failed')
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(5)
  })
})

describe('export button (RPT03 mounted)', () => {
  it('exports the scope and the sections of the current tab', async () => {
    const api: ReportExportApi = { request: vi.fn().mockResolvedValue(exportDto({ status: 'requested' })), get: vi.fn().mockResolvedValue(exportDto({ status: 'requested' })) }
    const { user } = await show(fakeSavedApi([]), { exportApi: api, search: { tab: 'inventory', from: '2026-05-01', to: '2026-05-31', cur: 'EUR', basis: 'paid' } })
    await user.click(await screen.findByRole('button', { name: 'Export' }))
    await user.click(await screen.findByRole('button', { name: 'Request export' }))
    expect(api.request).toHaveBeenCalledWith({ format: 'xlsx', scope: { from: '2026-05-01', to: '2026-05-31', dateBasis: 'paid', currency: 'EUR' }, metricIds: ['inventory.valuation', 'inventory.age', 'inventory.sell_through'] })
  })
})

describe('accessibility (axe), light and dark', () => {
  for (const dark of [false, true]) {
    const mode = dark ? 'dark' : 'light'
    it(`the panel with every kind of report, ${mode}`, async () => {
      const view = await show(fakeSavedApi([
        savedDto(),
        savedDto({ id: sid(2), name: 'Switched off', scheduleStatus: 'disabled', nextRunAt: null, disabledReason: 'invalid_date', disabledMessage: 'A date is not a real calendar date.', lastRun: runDto({ outcome: 'refused', errorCode: 'invalid_date', errorMessage: 'A date is not a real calendar date.', export: null }) }),
        savedDto({ id: sid(3), name: 'Failed one', lastRun: runDto({ export: exportDto({ status: 'failed', errorMessage: 'The file could not be generated.', downloadUrl: null, fileName: null }) }) }),
        savedDto({ id: sid(4), name: 'Plain', schedule: null, scheduleText: null, scheduleStatus: 'none', lastRun: null }),
      ]))
      await row('Monthly sales')
      expect(await axeViolations(view.container, dark)).toEqual([])
    })
    it(`the empty panel, ${mode}`, async () => {
      const empty = await show(fakeSavedApi([]))
      await panel()
      expect(await axeViolations(empty.container, dark)).toEqual([])
    })
    it(`a failed load, ${mode}`, async () => {
      const failing = fakeSavedApi([savedDto()])
      failing.list.mockRejectedValue(new Error('internal_error'))
      const failed = await show(failing)
      await screen.findByText('Saved reports could not be loaded')
      expect(await axeViolations(failed.container, dark)).toEqual([])
    })
    it(`a failed action, ${mode}`, async () => {
      const action = fakeSavedApi([savedDto()])
      action.run.mockRejectedValue(new Error('internal_error'))
      const acted = await show(action)
      await acted.user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Run now' }))
      await screen.findByText('That did not work')
      expect(await axeViolations(acted.container, dark)).toEqual([])
    })
    it(`the save dialog with a schedule and an error, ${mode}`, async () => {
      const saved = fakeSavedApi([])
      saved.create.mockRejectedValueOnce(new Error('too_many_reports'))
      const { user } = await show(saved)
      await user.click(await screen.findByRole('button', { name: 'Save this report' }))
      await user.type(field(screen.getByRole('dialog'), 'Name'), 'A')
      await user.click(screen.getByRole('checkbox', { name: /Prepare this report on a schedule/ }))
      await user.click(screen.getByRole('button', { name: /Save report/ }))
      await screen.findByText(/limit of 50 saved reports/)
      // The dialog itself: react-aria's off-screen live announcer (a sibling of the app, `role=log`) is not part of the page content and is flagged by axe while it holds a message.
      expect(await axeViolations(screen.getByRole('dialog'), dark)).toEqual([])
    })
    it(`the history and delete dialogs, ${mode}`, async () => {
      const api = fakeSavedApi([savedDto()], { runs: vi.fn(async () => ({ runs: [runDto(), runDto({ id: sid(22), outcome: 'refused', errorCode: 'invalid_date', errorMessage: 'A date is not a real calendar date.', export: null })] })) })
      const { user } = await show(api)
      await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'History' }))
      await screen.findByRole('dialog', { name: 'History of Monthly sales' })
      await screen.findAllByRole('listitem')
      expect(await axeViolations(screen.getByRole('dialog'), dark)).toEqual([])
      await user.click(screen.getByRole('button', { name: 'Close' }))
      await user.click(within(await row('Monthly sales')).getByRole('button', { name: 'Delete' }))
      expect(await axeViolations(await screen.findByRole('alertdialog'), dark)).toEqual([])
    })
  }
})
