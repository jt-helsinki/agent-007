// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { alert, alertList, aid, calm, detail, failedFile, fakeAutomationApi, job, jobList, mixedJobs, troubled } from './automation-fixtures'
import { renderAutomation } from './automation-dom'
import { axeViolations, byLabel } from './dom'

const text = (el: HTMLElement) => el.textContent ?? ''

describe('status tab', () => {
  it('says plainly when nothing needs attention and shows the worker, sync and queue facts', async () => {
    const api = fakeAutomationApi()
    await renderAutomation(api)
    expect(await screen.findByText(/Nothing needs your attention/)).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Worker and syncing' })).toBeTruthy()
    expect(screen.getAllByText('Running').length).toBeGreaterThan(0)
    expect(screen.getByText(/Harbour Market: Orders/)).toBeTruthy()
    expect(screen.getByText('Up to date')).toBeTruthy()
    expect(screen.getByText('Waiting').closest('div')!.textContent).toContain('2')
    expect(screen.getByText('Nothing has been retried recently.')).toBeTruthy()
  })

  it('lists what needs attention with sentences, rate limits as information, sync behind, comparison codes and unknown values as not confirmed', async () => {
    await renderAutomation(fakeAutomationApi({ overview: vi.fn(async () => troubled()) as never }))
    const list = await screen.findByRole('list', { name: 'Needs your attention' })
    expect(within(list).getByText('The background worker is not responding')).toBeTruthy()
    expect(within(list).getByText('2 tasks have failed')).toBeTruthy()
    expect(within(list).getByText('1 marketplace change has an outcome that is not confirmed')).toBeTruthy()
    expect(within(list).getByText('Something needs attention')).toBeTruthy()
    expect(screen.getByText('Behind')).toBeTruthy()
    expect(screen.getByText(/The account needs to be reconnected/)).toBeTruthy()
    expect(screen.getByText('Marketplace is slow')).toBeTruthy()
    expect(screen.getByText(/The marketplace asked us to slow down\. Work resumes in 10 minutes \(3 times in a row\)/)).toBeTruthy()
    expect(screen.getByText('Partly checked')).toBeTruthy()
    expect(screen.getByText('Check not confirmed')).toBeTruthy()
    expect(screen.getAllByText('Outcome not confirmed').length).toBeGreaterThan(0)
    expect(text(document.body)).not.toMatch(/new_reason|new_outcome|brand_new|something_new/)
    // the tab shows how many need attention
    expect(screen.getByRole('tab', { name: /Status/ }).textContent).toMatch(/\d/)
  })

  it('repairs only after a confirmation that names the effect, and shows the counts it returns', async () => {
    const api = fakeAutomationApi({ repair: vi.fn(async () => ({ kind: 'media' as const, counts: { downloads: 2, derives: 1 } })) as never })
    await renderAutomation(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Restart stuck photo work' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Restart stuck photo work' })
    expect(api.repair).not.toHaveBeenCalled()
    expect(within(dialog).getByText(/Nothing is sent to a marketplace/)).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: 'Restart stuck photo work' }))
    await waitFor(() => expect(api.repair).toHaveBeenCalledWith('media'))
    expect(await screen.findByText('Restarted 2 downloads and 1 photo task.')).toBeTruthy()
    expect(api.repair).toHaveBeenCalledTimes(1)
  })

  it('keeps the confirmation open and shows the public message when a repair fails; Cancel changes nothing', async () => {
    const api = fakeAutomationApi({ repair: vi.fn(async () => { throw new Error('internal_error') }) as never })
    await renderAutomation(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Check the job record' }))
    let dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(api.repair).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Check the job record' }))
    dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Check the job record' }))
    expect(await within(dialog).findByText(/Something went wrong/)).toBeTruthy()
  })

  it('shows loading, then an error with Try again, and keeps older data with a notice when a refresh fails', async () => {
    let fail = true
    const api = fakeAutomationApi({ overview: vi.fn(async () => { if (fail) throw new Error('internal_error'); return calm() }) as never })
    await renderAutomation(api)
    expect(screen.getByRole('status', { name: 'Loading status' })).toBeTruthy()
    const alertBox = await screen.findByRole('alert')
    expect(alertBox.textContent).toMatch(/Could not load the status/)
    fail = false
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText(/Nothing needs your attention/)).toBeTruthy()
    fail = true
    await userEvent.setup().click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('Showing the last known status')).toBeTruthy()
    expect(screen.getByText(/Nothing needs your attention/)).toBeTruthy()
  })

  it('is read again on a timer while open', async () => {
    const api = fakeAutomationApi()
    await renderAutomation(api, { pollMs: 40 })
    await screen.findByText(/Nothing needs your attention/)
    await waitFor(() => expect(api.overview.mock.calls.length).toBeGreaterThan(1))
  })
})

describe('tasks tab', () => {
  const tasksApi = (over = {}) => fakeAutomationApi({ jobs: vi.fn(async () => jobList(mixedJobs())) as never, ...over })

  it('lists tasks with a status, the reason as a sentence, attempts and an honest label for what it does not know', async () => {
    const api = tasksApi()
    await renderAutomation(api, { search: { tab: 'tasks' } })
    const table = await screen.findByRole('table')
    expect(api.jobs).toHaveBeenCalledWith({ view: 'attention', page: 1, pageSize: 25 })
    expect(within(table).getByText('Read new orders')).toBeTruthy()
    expect(within(table).getByText('Remove a listing')).toBeTruthy()
    expect(within(table).getAllByText('The marketplace asked us to slow down.').length).toBeGreaterThan(0)
    expect(within(table).getByText('Retrying')).toBeTruthy()
    expect(within(table).getByText('Running')).toBeTruthy()
    expect(within(table).getByText('Task not recognised')).toBeTruthy()
    expect(within(table).getByText('Status not confirmed')).toBeTruthy()
    expect(within(table).getAllByText('Attempt 3 of 3').length).toBeGreaterThan(0)
    expect(text(table)).not.toMatch(/brand_new_code|some\.future_task|weird_new_state/)
    expect(within(table).getByText(/Due since/)).toBeTruthy()
  })

  it('uses cards on a narrow screen', async () => {
    await renderAutomation(tasksApi(), { search: { tab: 'tasks' }, breakpoint: 'base' })
    expect(await screen.findByRole('list', { name: 'Tasks' })).toBeTruthy()
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('has empty states that teach the next step, an error with Try again, and a stale notice', async () => {
    const api = tasksApi({ jobs: vi.fn(async () => jobList([])) as never })
    const first = await renderAutomation(api, { search: { tab: 'tasks' } })
    expect(await screen.findByText('No task needs a look')).toBeTruthy()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Show all tasks' }))
    await waitFor(() => expect(api.jobs).toHaveBeenLastCalledWith({ view: 'all', page: 1, pageSize: 25 }))
    expect(await screen.findByText('No tasks match')).toBeTruthy()
    first.unmount()

    let fail = true
    const api2 = tasksApi({ jobs: vi.fn(async () => { if (fail) throw new Error('busy'); return jobList(mixedJobs()) }) as never })
    await renderAutomation(api2, { search: { tab: 'tasks' } })
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not load the tasks/)
    fail = false
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('table')).toBeTruthy()
  })

  it('filters by kind through the URL state and shows a one-chain notice for a reference', async () => {
    const seen: unknown[] = []
    const api = tasksApi()
    await renderAutomation(api, { search: { tab: 'tasks', corr: 'sale-1', view: 'all' }, onSearch: (s) => seen.push(s) })
    expect(await screen.findByText('Showing one chain of work')).toBeTruthy()
    expect(api.jobs).toHaveBeenCalledWith({ view: 'all', correlationId: 'sale-1', page: 1, pageSize: 25 })
    await userEvent.setup().selectOptions(byLabel('Kind of task'), 'listing.delist')
    await waitFor(() => expect(seen.at(-1)).toMatchObject({ type: 'listing.delist' }))
    await userEvent.setup().click(screen.getByRole('button', { name: /Show all tasks again/ }))
    await waitFor(() => expect(seen.at(-1)).not.toHaveProperty('corr'))
  })

  it('opens a drawer with the reason, the retry history and the reference, and closes with focus back on the opener', async () => {
    const api = tasksApi()
    await renderAutomation(api, { search: { tab: 'tasks' } })
    const user = userEvent.setup()
    const opener = (await screen.findAllByRole('button', { name: 'Read new orders' }))[0]!
    await user.click(opener)
    const drawer = await screen.findByRole('dialog', { name: 'Task: Read new orders' })
    await within(drawer).findByRole('heading', { name: 'Summary' })
    expect(api.job).toHaveBeenCalledWith(aid.job(1))
    expect(within(drawer).getByText('Why it failed')).toBeTruthy()
    const history = within(drawer).getByRole('list', { name: 'Retry history' })
    expect(within(history).getByText('Will retry')).toBeTruthy()
    expect(within(history).getByText('Gave up')).toBeTruthy()
    expect(within(drawer).getByText('sale-1')).toBeTruthy()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(opener))
  })

  it('retries only after an explicit confirmation, once, and tells the owner what happened', async () => {
    const api = tasksApi()
    await renderAutomation(api, { search: { tab: 'tasks' } })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: 'Read new orders' }))[0]!)
    const drawer = await screen.findByRole('dialog', { name: 'Task: Read new orders' })
    await user.click(await within(drawer).findByRole('button', { name: 'Retry this task' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Retry this task?' })
    expect(api.retryJob).not.toHaveBeenCalled()
    expect(within(confirm).getByText(/No new task is created/)).toBeTruthy()
    await user.click(within(confirm).getByRole('button', { name: 'Retry this task' }))
    await waitFor(() => expect(api.retryJob).toHaveBeenCalledWith(aid.job(1)))
    expect(await within(drawer).findByText(/task was handed back to the queue/)).toBeTruthy()
    expect(api.retryJob).toHaveBeenCalledTimes(1)
  })

  it('states the idempotency rule for a task that carries a marketplace change', async () => {
    const api = tasksApi({ job: vi.fn(async () => detail({ job: job(2, { jobType: 'listing.delist', hasIntent: true }), intent: { id: 'i', operationType: 'listing.delist', status: 'in_progress', attempts: 2, errorCode: 'timeout_after_write', completedAt: null } })) as never })
    await renderAutomation(api, { search: { tab: 'tasks' } })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Remove a listing' }))
    const drawer = await screen.findByRole('dialog', { name: 'Task: Remove a listing' })
    expect(await within(drawer).findByText('Marketplace change')).toBeTruthy()
    await user.click(within(drawer).getByRole('button', { name: 'Retry this task' }))
    expect((await screen.findByRole('alertdialog')).textContent).toMatch(/same idempotency key, so nothing is done twice/)
  })

  it('shows the refusal sentence instead of a retry button for an uncertain change, a gone job or a job not failed', async () => {
    for (const [code, expected] of [['intent_uncertain', /never repeated blindly/], ['no_queue_job', /gone from the queue/], ['intent_not_open', /already closed/]] as const) {
      const api = tasksApi({ job: vi.fn(async () => detail({ retry: { allowed: false, code } })) as never })
      const view = await renderAutomation(api, { search: { tab: 'tasks' } })
      await userEvent.setup().click((await screen.findAllByRole('button', { name: 'Read new orders' }))[0]!)
      const drawer = await screen.findByRole('dialog', { name: 'Task: Read new orders' })
      expect(await within(drawer).findByText('This task cannot be retried from here')).toBeTruthy()
      expect(within(drawer).getByText(expected)).toBeTruthy()
      expect(within(drawer).queryByRole('button', { name: 'Retry this task' })).toBeNull()
      view.unmount()
    }
  })

  it('shows the server refusal when the state changed between the read and the click', async () => {
    const api = tasksApi({ retryJob: vi.fn(async () => ({ ok: false as const, code: 'not_failed' as const })) as never })
    await renderAutomation(api, { search: { tab: 'tasks' } })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: 'Read new orders' }))[0]!)
    const drawer = await screen.findByRole('dialog', { name: 'Task: Read new orders' })
    await user.click(await within(drawer).findByRole('button', { name: 'Retry this task' }))
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Retry this task' }))
    expect(await within(drawer).findByText(/not failed \(it may already be retrying\)/)).toBeTruthy()
  })

  it('shows linked activity on demand and can narrow the list to the reference', async () => {
    const seen: unknown[] = []
    const api = tasksApi()
    await renderAutomation(api, { search: { tab: 'tasks' }, onSearch: (s) => seen.push(s) })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: 'Read new orders' }))[0]!)
    const drawer = await screen.findByRole('dialog', { name: 'Task: Read new orders' })
    expect(api.correlation).not.toHaveBeenCalled()
    await user.click(await within(drawer).findByRole('button', { name: 'Show linked activity' }))
    expect(await within(drawer).findByText('Recorded changes (2)')).toBeTruthy()
    expect(api.correlation).toHaveBeenCalledWith('sale-1')
    expect(within(drawer).getByText('A sale was recorded', { exact: false })).toBeTruthy()
    expect(within(drawer).getByText('a.future_action', { exact: false })).toBeTruthy()
    expect(within(drawer).getByText('Two sales for one unit')).toBeTruthy()
    expect(within(drawer).getByText('Outcome not confirmed')).toBeTruthy()
    await user.click(within(drawer).getByRole('button', { name: 'List only these tasks' }))
    await waitFor(() => expect(seen.at(-1)).toMatchObject({ tab: 'tasks', corr: 'sale-1', view: 'all' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('shows an error in the drawer with Try again', async () => {
    let fail = true
    const api = tasksApi({ job: vi.fn(async () => { if (fail) throw new Error('not_found'); return detail() }) as never })
    await renderAutomation(api, { search: { tab: 'tasks' } })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: 'Read new orders' }))[0]!)
    const drawer = await screen.findByRole('dialog')
    expect(await within(drawer).findByText('Could not load this task')).toBeTruthy()
    fail = false
    await user.click(within(drawer).getByRole('button', { name: 'Try again' }))
    expect(await within(drawer).findByRole('heading', { name: 'Summary' })).toBeTruthy()
  })
})

describe('alerts tab', () => {
  const alertsApi = (over = {}) => fakeAutomationApi({
    alerts: vi.fn(async () => alertList([alert(1), alert(2, { deliveryState: 'suppressed', kind: 'order_conflict', severity: 'critical' }), alert(3, { kind: 'ai_ready', deliveryState: 'sent', canResend: false, errorCode: null, deliveredAt: '2026-11-20T10:31:00.000Z' }), alert(4, { kind: 'weird', deliveryState: 'odd' })])) as never,
    failedFiles: vi.fn(async () => [failedFile(1), failedFile(2, { reason: 'product_closed', retryable: false }), failedFile(3, { reason: 'mystery', mediaKind: 'video' })]) as never,
    ...over,
  })

  it('lists alerts by kind and delivery, never a message, and offers Send again only where it can work', async () => {
    const api = alertsApi()
    await renderAutomation(api, { search: { tab: 'alerts' } })
    const list = await screen.findByRole('list', { name: 'Alerts' })
    expect(api.alerts).toHaveBeenCalledWith({ view: 'attention', page: 1, pageSize: 25 })
    expect(within(list).getByText('A product was received')).toBeTruthy()
    expect(within(list).getByText('Two sales for one unit')).toBeTruthy()
    expect(within(list).getByText('Not sent')).toBeTruthy()
    expect(within(list).getByText('Held back')).toBeTruthy()
    expect(within(list).getByText('Sent')).toBeTruthy()
    expect(within(list).getByText('Alert not recognised')).toBeTruthy()
    expect(within(list).getByText('Delivery not confirmed')).toBeTruthy()
    expect(within(list).getAllByRole('button', { name: /^Send again/ })).toHaveLength(3)
    expect(text(list)).not.toMatch(/weird|odd/)
  })

  it('sends again once and reports the result; a repeat that finds nothing says so', async () => {
    const api = alertsApi({ resendAlert: vi.fn(async () => ({ ok: true as const, resent: true })) as never })
    await renderAutomation(api, { search: { tab: 'alerts' } })
    const user = userEvent.setup()
    const buttons = await screen.findAllByRole('button', { name: 'Send again: A product was received' })
    await user.click(buttons[0]!)
    await waitFor(() => expect(api.resendAlert).toHaveBeenCalledWith(aid.note(1)))
    expect(await screen.findByText('Queued to send again.')).toBeTruthy()
    expect(api.resendAlert).toHaveBeenCalledTimes(1)
  })

  it('lists failed files with sentences, retries only a retryable one, and reads an unknown reason as not confirmed', async () => {
    const api = alertsApi()
    await renderAutomation(api, { search: { tab: 'alerts' } })
    const files = await screen.findByRole('list', { name: 'Failed photos and videos' })
    expect(within(files).getByText(/The connection to Telegram failed/)).toBeTruthy()
    expect(within(files).getByText(/product is archived or sold/)).toBeTruthy()
    expect(within(files).getByText(/does not recognise the reason/)).toBeTruthy()
    expect(within(files).getAllByRole('button', { name: /^Try again/ })).toHaveLength(2)
    await userEvent.setup().click(within(files).getByRole('button', { name: 'Try again: photo from Telegram' }))
    await waitFor(() => expect(api.retryFile).toHaveBeenCalledWith(aid.file(1)))
    expect(await screen.findByText('Queued to download again.')).toBeTruthy()
  })

  it('has empty states and an error with Try again', async () => {
    let fail = true
    const api = fakeAutomationApi({ alerts: vi.fn(async () => { if (fail) throw new Error('internal_error'); return alertList([]) }) as never })
    await renderAutomation(api, { search: { tab: 'alerts' } })
    expect((await screen.findByText('Could not load the alerts'))).toBeTruthy()
    fail = false
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No alert needs a look')).toBeTruthy()
    expect(await screen.findByText('No photo or video from Telegram has failed.')).toBeTruthy()
  })
})

describe('accessibility', () => {
  for (const dark of [false, true]) {
    const mode = dark ? 'dark' : 'light'
    it(`status, tasks, alerts and the drawer have no axe violations (${mode})`, async () => {
      const api = fakeAutomationApi({
        overview: vi.fn(async () => troubled()) as never,
        jobs: vi.fn(async () => jobList(mixedJobs())) as never,
        alerts: vi.fn(async () => alertList([alert(1), alert(3, { deliveryState: 'sent', canResend: false, errorCode: null })])) as never,
        failedFiles: vi.fn(async () => [failedFile(1)]) as never,
      })
      const view = await renderAutomation(api)
      await screen.findByRole('list', { name: 'Needs your attention' })
      expect(await axeViolations(view.container, dark)).toEqual([])
      const user = userEvent.setup()
      await user.click(screen.getByRole('tab', { name: 'Tasks' }))
      await screen.findByRole('table')
      expect(await axeViolations(view.container, dark)).toEqual([])
      await user.click(screen.getByRole('tab', { name: 'Alerts' }))
      await screen.findByRole('list', { name: 'Alerts' })
      await screen.findByRole('list', { name: 'Failed photos and videos' })
      expect(await axeViolations(view.container, dark)).toEqual([])
      await user.click(screen.getByRole('tab', { name: 'Tasks' }))
      await user.click((await screen.findAllByRole('button', { name: 'Read new orders' }))[0]!)
      const drawer = await screen.findByRole('dialog')
      await within(drawer).findByRole('heading', { name: 'Summary' })
      await user.click(within(drawer).getByRole('button', { name: 'Show linked activity' }))
      await within(drawer).findByText('Recorded changes (2)')
      expect(await axeViolations(drawer, dark)).toEqual([])
      await act(async () => undefined)
    })
  }
})
