// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AttentionBanner } from '../../src/components/app/attention-banner'
import { SettingsView, type StatusLoad } from '../../src/components/screens/settings-view'
import { formatAgeSeconds, formatStorageBytes } from '../../src/lib/operations'
import type { OperationsStatusDto } from '../../src/server/operations-dto'
import { axeViolations, renderInRouter } from './dom'

const status = (over: Partial<OperationsStatusDto> = {}): OperationsStatusDto => ({
  checkedAt: '2026-05-01T10:00:00.000Z',
  worker: { state: 'ok', lastBeatAt: '2026-05-01T09:59:40.000Z', ageSeconds: 20, version: '0.1.0' },
  telegram: { state: 'running', lastPollAt: '2026-05-01T09:59:50.000Z', lastErrorCode: null, updatedAt: '2026-05-01T09:59:50.000Z', accepted: 12, dropped: 3, skipped: 0, allowlistCount: 1 },
  backup: { state: 'ok', finishedAt: '2026-05-01T06:00:00.000Z', ageHours: 4, stage: 'done', check: 'structure' },
  recovery: { active: false, since: null },
  sync: { accounts: [] },
  reasons: [],
  notifications: { enabled: true, chatIdMasked: '•••789' },
  ai: { enabled: false, state: 'not_configured', providerConfigured: false, generations: 0, succeeded: 0, failed: 0, costs: [] },
  storage: { images: 5, videos: 1, originalsBytes: 12_000_000, derivativesBytes: 3_000_000 },
  jobs: { lastFinishedAt: '2026-05-01T09:55:00.000Z', queued: 2, failed: 0 },
  ...over,
})
const ready = (data: OperationsStatusDto): StatusLoad => ({ status: 'ready', data, refetch: () => {} })
const props = (state: StatusLoad, over: object = {}) => ({
  state, email: 'owner@example.com', timeZone: 'UTC', saveNotifications: vi.fn(async () => ({ ok: true as const, enabled: true, chatIdMasked: '•••111' })), onSaved: vi.fn(), onSignOut: vi.fn(), ...over,
})

const degraded = status({
  worker: { state: 'stale', lastBeatAt: '2026-05-01T09:00:00.000Z', ageSeconds: 3600, version: '0.1.0' },
  telegram: { state: 'conflict', lastPollAt: null, lastErrorCode: 'telegram_conflict', updatedAt: null, accepted: null, dropped: null, skipped: null, allowlistCount: null },
  backup: { state: 'failed', finishedAt: '2026-05-01T06:00:00.000Z', ageHours: 4, stage: 'pg_dump', check: null },
  ai: { enabled: true, state: 'enabled', providerConfigured: false, generations: 3, succeeded: 2, failed: 1, costs: [{ currency: 'EUR', amount: '0.013' }] },
  notifications: { enabled: false, chatIdMasked: null },
})

describe('Settings view', () => {
  it('shows every section with its facts and no secret-looking value', async () => {
    const { container } = await renderInRouter(<SettingsView {...props(ready(status()))} />)
    for (const name of ['Status', 'Telegram notifications', 'AI suggestions', 'Storage', 'Account']) expect(screen.getByRole('heading', { name })).toBeTruthy()
    expect(screen.getByText('Running')).toBeTruthy()
    expect(screen.getByText('Connected')).toBeTruthy()
    expect(screen.getByText('Up to date')).toBeTruthy()
    expect(screen.getByText(/1 allowed sender\. /)).toBeTruthy()
    expect(screen.getByText(/12 accepted, 3 ignored, 0 skipped/)).toBeTruthy()
    expect(screen.getByText('owner@example.com')).toBeTruthy()
    expect(screen.getByText(/11\.4 MB in 5 photos and 1 video/)).toBeTruthy()
    expect(container.textContent).toContain('Saved id: •••789')
    expect(container.textContent).not.toMatch(/token|password:/i)
  })

  it('degraded states are named in text, not only colour', async () => {
    await renderInRouter(<SettingsView {...props(ready(degraded))} />)
    expect(screen.getByText('Not responding')).toBeTruthy()
    expect(screen.getByText('Conflict')).toBeTruthy()
    expect(screen.getByText('Last run failed')).toBeTruthy()
    expect(screen.getByText(/Failed at step "pg_dump"/)).toBeTruthy()
    expect(screen.getByText(/3 requests: 2 succeeded, 1 failed/)).toBeTruthy()
    expect(screen.getByText(/0\.013 EUR/)).toBeTruthy()
  })

  it('backup not reported says how to get a report', async () => {
    await renderInRouter(<SettingsView {...props(ready(status({ backup: { state: 'not_reported', finishedAt: null, ageHours: null, stage: null, check: null } })))} />)
    expect(screen.getByText('Not reported')).toBeTruthy()
    expect(screen.getByText(/No backup run has been reported/)).toBeTruthy()
  })

  it('loading and error states; the account section is always there', async () => {
    const { unmount } = await renderInRouter(<SettingsView {...props({ status: 'loading', refetch: () => {} })} />)
    expect(screen.getByRole('status', { name: 'Loading settings' })).toBeTruthy()
    expect(screen.getByText('owner@example.com')).toBeTruthy()
    unmount()
    const refetch = vi.fn()
    await renderInRouter(<SettingsView {...props({ status: 'error', error: new Error('internal_error'), refetch })} />)
    expect(screen.getByRole('alert').textContent).toContain('Something went wrong on our side')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(refetch).toHaveBeenCalled()
  })

  it('sign out calls the layout handler', async () => {
    const p = props(ready(status()))
    await renderInRouter(<SettingsView {...p} />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(p.onSignOut).toHaveBeenCalled()
  })
})

describe('notification form', () => {
  const chat = () => screen.getByLabelText(/Chat id/) as HTMLInputElement

  it('refuses a non-numeric id locally and does not call the server', async () => {
    const p = props(ready(status({ notifications: { enabled: false, chatIdMasked: null } })))
    await renderInRouter(<SettingsView {...p} />)
    fireEvent.change(chat(), { target: { value: '12ab' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    expect((await screen.findAllByRole('alert'))[0]!.textContent).toContain('whole number')
    expect(p.saveNotifications).not.toHaveBeenCalled()
  })

  it('turning on without any id is refused locally', async () => {
    const p = props(ready(status({ notifications: { enabled: false, chatIdMasked: null } })))
    await renderInRouter(<SettingsView {...p} />)
    fireEvent.click(screen.getByRole('switch'))
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    expect((await screen.findAllByRole('alert'))[0]!.textContent).toContain('Enter the chat id')
    expect(p.saveNotifications).not.toHaveBeenCalled()
  })

  it('saves the id, clears the field, announces Saved and refreshes', async () => {
    const p = props(ready(status({ notifications: { enabled: false, chatIdMasked: null } })))
    await renderInRouter(<SettingsView {...p} />)
    fireEvent.click(screen.getByRole('switch'))
    fireEvent.change(chat(), { target: { value: ' 123456111 ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(p.onSaved).toHaveBeenCalled())
    expect(p.saveNotifications).toHaveBeenCalledWith({ enabled: true, chatId: '123456111' })
    expect(chat().value).toBe('')
    expect(screen.getByText('Saved.')).toBeTruthy()
  })

  it('with a saved id, an empty field keeps it (no chatId is sent)', async () => {
    const p = props(ready(status()))
    await renderInRouter(<SettingsView {...p} />)
    fireEvent.click(screen.getByRole('switch'))
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    await waitFor(() => expect(p.saveNotifications).toHaveBeenCalledWith({ enabled: false }))
  })

  it('a server failure shows its public message and keeps the input', async () => {
    const p = props(ready(status()), { saveNotifications: vi.fn(async () => { throw new Error('internal_error') }) })
    await renderInRouter(<SettingsView {...p} />)
    fireEvent.change(chat(), { target: { value: '5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save notification settings' }))
    expect((await screen.findAllByRole('alert'))[0]!.textContent).toContain('Something went wrong on our side')
    expect(chat().value).toBe('5')
    expect(p.onSaved).not.toHaveBeenCalled()
  })
})

describe('attention banner', () => {
  it('renders nothing without reasons', async () => {
    const { container } = await renderInRouter(<AttentionBanner reasons={[]} />)
    expect(container.querySelector('[aria-label="System attention"]')).toBeNull()
  })
  it('lists every reason with a link to settings; recovery mode names itself', async () => {
    await renderInRouter(<AttentionBanner reasons={[{ code: 'recovery_mode', title: 'Recovery mode is on', detail: 'Check things.' }, { code: 'worker_stale', title: 'The background worker is not responding', detail: 'Waiting.' }]} />)
    const region = screen.getByRole('status', { name: 'System attention' })
    expect(region.textContent).toContain('Recovery mode')
    expect(region.textContent).toContain('The background worker is not responding')
    expect(screen.getByRole('link', { name: 'Open settings and status' })).toBeTruthy()
  })
})

describe('helpers', () => {
  it('formats ages and sizes', () => {
    expect(formatAgeSeconds(1)).toBe('1 second')
    expect(formatAgeSeconds(59)).toBe('59 seconds')
    expect(formatAgeSeconds(120)).toBe('2 minutes')
    expect(formatAgeSeconds(7200)).toBe('2 hours')
    expect(formatAgeSeconds(86400 * 3)).toBe('3 days')
    expect(formatStorageBytes(10)).toBe('10 B')
    expect(formatStorageBytes(2048)).toBe('2 KB')
    expect(formatStorageBytes(5 * 1024 ** 2)).toBe('5.0 MB')
    expect(formatStorageBytes(3 * 1024 ** 3)).toBe('3.00 GB')
  })
})

describe.each([false, true])('axe (dark class: %s)', (dark) => {
  const screens: Record<string, () => React.ReactNode> = {
    'Settings (healthy)': () => <SettingsView {...props(ready(status()))} />,
    'Settings (degraded)': () => <SettingsView {...props(ready(degraded))} />,
    'Settings (loading)': () => <SettingsView {...props({ status: 'loading', refetch: () => {} })} />,
    'Settings (error)': () => <SettingsView {...props({ status: 'error', error: new Error('internal_error'), refetch: () => {} })} />,
    'Attention banner': () => <AttentionBanner reasons={[{ code: 'backup_old', title: 'The last backup is more than 48 hours old', detail: 'Run a backup soon.' }, { code: 'telegram_unauthorized', title: 'Telegram rejected the bot token', detail: 'Fix it.' }]} />,
  }
  for (const [name, make] of Object.entries(screens)) {
    it(`${name} has no axe violations`, async () => {
      const { container } = await renderInRouter(<main>{make()}</main>)
      await new Promise((r) => setTimeout(r, 50))
      expect(await axeViolations(container, dark)).toEqual([])
    })
  }
})
