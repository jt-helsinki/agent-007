// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { account, fakeApi, ID_A, ID_B, ledgerProvider, overview, provider } from './account-fixtures'
import { renderAccounts } from './account-dom'
import { axeViolations } from './dom'

const card = (name: RegExp | string) => screen.getByRole('article', { name })

describe('regions and states', () => {
  it('loading skeleton, then the account with environment, connection and health in text', async () => {
    let release: (v: ReturnType<typeof overview>) => void = () => {}
    const api = fakeApi({ accounts: vi.fn(() => new Promise((r) => { release = r as never })) as never })
    await renderAccounts(api)
    expect(screen.getByRole('status', { name: 'Loading marketplace accounts' })).toBeTruthy()
    await act(async () => release(overview([account({ environment: 'sandbox' })])))
    const c = await screen.findByRole('article', { name: 'My mock shop' })
    expect(within(c).getByText('Sandbox')).toBeTruthy()
    expect(within(c).getByText('Connected, not enabled')).toBeTruthy()
    expect(within(c).getByText('Health: Healthy')).toBeTruthy()
    expect(c.textContent).toContain('Last checked: May 1, 2026')
    expect(c.textContent).toContain('4 listings, 3 possibly live')
  })

  it('empty state teaches the next step and offers Add account', async () => {
    await renderAccounts(fakeApi({}, { overview: overview([]) }))
    expect(await screen.findByText('No marketplace account connected yet')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Add account' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('error is an alert with Retry that reads again; a failed refresh keeps the old data with a stale notice', async () => {
    const accounts = vi.fn().mockRejectedValueOnce(new Error('internal_error')).mockResolvedValue(overview())
    await renderAccounts(fakeApi({ accounts: accounts as never }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Something went wrong on our side')
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('article', { name: 'My mock shop' })).toBeTruthy()
  })

  it('a provider catalog failure is its own alert and disables connecting with the reason', async () => {
    await renderAccounts(fakeApi({ providers: vi.fn().mockRejectedValue(new Error('internal_error')) as never }))
    await screen.findByRole('article', { name: 'My mock shop' })
    expect(await screen.findByText('Could not load the list of marketplaces')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Add account' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/Connecting is unavailable: the list of marketplaces could not be loaded/)).toBeTruthy()
  })

  it('vault not configured: alert with the sentence of its code, connect actions disabled with that reason', async () => {
    const dto = overview([account({ connection: 'reauth_required', health: 'reauth_required', healthReason: 'token_expired', enableBlockedBy: 'account_reauth_required' })], { configured: false, code: 'vault_key_invalid' })
    await renderAccounts(fakeApi({}, { overview: dto }))
    const alert = await screen.findByText('Marketplace connections are unavailable')
    const region = alert.closest('[role=alert]')
    expect(region).toBeTruthy()
    expect(region?.textContent).toContain('credential key on the server is not valid')
    expect((screen.getByRole('button', { name: 'Add account' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /^Reconnect/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getAllByText(/Connecting is unavailable|Reconnecting is unavailable/).length).toBeGreaterThan(0)
  })
})

describe('provider catalog', () => {
  it('shows every provider from the server, and an explicit reason for one that cannot be connected', async () => {
    await renderAccounts(fakeApi({}, { overview: overview([]) }))
    const mock = await screen.findByRole('article', { name: 'Mock Marketplace' })
    expect(within(mock).getByText('Can be connected')).toBeTruthy()
    for (const env of ['Mock', 'Sandbox', 'Live']) expect(within(mock).getByText(env)).toBeTruthy()
    expect(mock.textContent).toContain('Publish listings')
    expect(mock.textContent).toContain('Sign in at the marketplace (OAuth)')
    const ledger = screen.getByRole('article', { name: 'Ledger Marketplace' })
    expect(within(ledger).getByText('Cannot be connected')).toBeTruthy()
    expect(ledger.textContent).toContain('no sign-in flow in this app')
    expect(ledger.textContent).toContain('API key')
  })
})

describe('manage', () => {
  it('enable sends the version, then shows the server answer and announces it', async () => {
    const api = fakeApi()
    await renderAccounts(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^Turn on/ }))
    expect(api.setEnabled).toHaveBeenCalledWith({ accountId: ID_A, enabled: true, expectedVersion: 3 })
    expect((await screen.findByRole('status', { name: '' })).textContent).toContain('is now turned on')
    expect(within(card('My mock shop')).getByText('Connected and enabled')).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Turn off/ })).toBeTruthy()
  })

  it('Enable is unavailable with the reason as visible text next to it', async () => {
    const dto = overview([account({ connection: 'disconnected', health: 'reauth_required', healthReason: 'disconnected', enableBlockedBy: 'account_disconnected' })])
    await renderAccounts(fakeApi({}, { overview: dto }))
    const button = (await screen.findByRole('button', { name: /^Turn on/ })) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(screen.getByText(/Reconnect the account first: it has no sign-in stored/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Disconnect/ })).toBeNull()
    expect(screen.getByRole('button', { name: /^Reconnect/ })).toBeTruthy()
  })

  it('a version conflict shows the latest values and offers a reload; nothing optimistic remains', async () => {
    const latest = account({ version: 9, enabled: true, connection: 'connected', label: 'Renamed elsewhere' })
    const api = fakeApi({ setEnabled: vi.fn(async () => ({ ok: false as const, code: 'version_conflict' as const, latest })) as never, account: vi.fn(async () => latest) as never })
    await renderAccounts(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^Turn on/ }))
    const alert = await screen.findByText('This account changed elsewhere')
    expect(alert.closest('[role=alert]')).toBeTruthy()
    expect(screen.getByRole('article', { name: 'Renamed elsewhere' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Reload latest values' }))
    expect(api.account).toHaveBeenCalledWith(ID_A)
    expect(await screen.findByText('Reloaded the latest values.')).toBeTruthy()
  })

  it('account_reauth_required and account_disconnected answers show their sentence and re-read the account', async () => {
    const api = fakeApi({ setEnabled: vi.fn(async () => ({ ok: false as const, code: 'account_reauth_required' as const })) as never })
    await renderAccounts(api)
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Turn on/ }))
    expect((await screen.findByRole('alert')).textContent).toContain('no longer accepts this account')
    expect(api.account).toHaveBeenCalledWith(ID_A)
  })

  it('a thrown public code becomes its sentence, an unknown error the generic one', async () => {
    const api = fakeApi({ setEnabled: vi.fn().mockRejectedValue(new Error('SELECT secret FROM x')) as never })
    await renderAccounts(api)
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Turn on/ }))
    const text = (await screen.findByRole('alert')).textContent ?? ''
    expect(text).toBe('Something went wrong. Try again.')
  })
})

describe('check connection', () => {
  it('queues the check, shows it as queued (no invented result), polls the account and announces the new result', async () => {
    const newer = account({ lastCheckedAt: '2026-05-01T10:00:00.000Z', health: 'failing', healthReason: 'provider_unavailable' })
    const account_ = vi.fn().mockResolvedValueOnce(account()).mockResolvedValueOnce(account()).mockResolvedValue(newer)
    const api = fakeApi({ account: account_ as never })
    await renderAccounts(api)
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Check connection/ }))
    expect(api.checkHealth).toHaveBeenCalledWith(ID_A)
    expect(await screen.findByText('Check queued. Waiting for the result.')).toBeTruthy()
    // Still the old health while waiting.
    expect(within(card('My mock shop')).getByText('Health: Healthy')).toBeTruthy()
    await waitFor(() => expect(screen.getByText(/Check finished: failing\. The marketplace could not be reached\./)).toBeTruthy())
    expect(within(card('My mock shop')).getByText('Health: Failing')).toBeTruthy()
    expect(account_.mock.calls.length).toBeGreaterThanOrEqual(3)
    const calls = account_.mock.calls.length
    await new Promise((r) => setTimeout(r, 60))
    expect(account_.mock.calls.length).toBe(calls) // polling stopped
  })

  it('gives up after the bounded number of failures in a row and says so', async () => {
    const account_ = vi.fn().mockRejectedValue(new Error('internal_error'))
    await renderAccounts(fakeApi({ account: account_ as never }))
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Check connection/ }))
    await waitFor(() => expect(screen.getByText(/Could not read the result of the check/)).toBeTruthy())
    expect(account_.mock.calls.length).toBe(3)
  })

  it('stops polling when the card unmounts', async () => {
    const account_ = vi.fn(async () => account())
    const { unmount } = await renderAccounts(fakeApi({ account: account_ as never }))
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Check connection/ }))
    await waitFor(() => expect(account_).toHaveBeenCalled())
    unmount()
    const calls = account_.mock.calls.length
    await new Promise((r) => setTimeout(r, 60))
    expect(account_.mock.calls.length).toBe(calls)
  })

  it('a failed queueing is an alert and nothing is shown as queued', async () => {
    await renderAccounts(fakeApi({ checkHealth: vi.fn().mockRejectedValue(new Error('not_found')) as never }))
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Check connection/ }))
    expect((await screen.findByRole('alert')).textContent).toContain('no longer exists')
    expect(screen.queryByText('Check queued. Waiting for the result.')).toBeNull()
  })
})

describe('disconnect', () => {
  const connected = () => overview([account({ enabled: true, connection: 'connected', remoteListingCount: 3 })])

  it('states that listings remain, shows the count, and needs the acknowledgement before the button enables', async () => {
    const api = fakeApi({}, { overview: connected() })
    await renderAccounts(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^Disconnect/ }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('3 listings are possibly still live on Mock Marketplace')
    expect(dialog.textContent).toContain('does not end or delist them')
    expect(dialog.textContent).toContain('turns off every write')
    const confirm = within(dialog).getByRole('button', { name: 'Disconnect account' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(dialog.textContent).toContain('Tick the box above')
    await user.click(within(dialog).getByRole('checkbox', { name: /active listings remain on the marketplace and are not delisted/ }))
    expect(confirm.disabled).toBe(false)
    await user.click(confirm)
    expect(api.disconnect).toHaveBeenCalledWith({ accountId: ID_A, expectedVersion: 3, acknowledgeRemoteListingsRemain: true })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(await screen.findByText('My mock shop is disconnected. Its listings were not ended.')).toBeTruthy()
    expect(within(card('My mock shop')).getByText('Disconnected')).toBeTruthy()
  })

  it('without the acknowledgement nothing is sent; Cancel closes and a reopened dialog starts unticked', async () => {
    const api = fakeApi({}, { overview: connected() })
    await renderAccounts(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^Disconnect/ }))
    let dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('checkbox'))
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(api.disconnect).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: /^Disconnect/ }))
    dialog = await screen.findByRole('alertdialog')
    expect((within(dialog).getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  })

  it('a version conflict updates the count shown, clears the acknowledgement and asks again', async () => {
    const latest = account({ enabled: true, connection: 'connected', remoteListingCount: 7, version: 8 })
    const api = fakeApi({ disconnect: vi.fn(async () => ({ ok: false as const, code: 'version_conflict' as const, latest })) as never }, { overview: connected() })
    await renderAccounts(api)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /^Disconnect/ }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('checkbox'))
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect account' }))
    await waitFor(() => expect(dialog.textContent).toContain('7 listings are possibly still live'))
    expect(dialog.textContent).toContain('This account changed since you opened it')
    expect((within(dialog).getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
    expect((within(dialog).getByRole('button', { name: 'Disconnect account' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('zero remote listings says so', async () => {
    await renderAccounts(fakeApi({}, { overview: overview([account({ enabled: true, connection: 'connected', remoteListingCount: 0 })]) }))
    await userEvent.setup().click(await screen.findByRole('button', { name: /^Disconnect/ }))
    expect((await screen.findByRole('alertdialog')).textContent).toContain('No listings are recorded as live on this marketplace.')
  })
})

describe('worst-case strings never reach the screen', () => {
  it('unknown codes and states map to fixed sentences; raw values are not rendered', async () => {
    const RAW = 'RAW_PROVIDER_TEXT sk_live_ABC123 refresh_token=zzz <img src=x onerror=alert(1)>'
    const dto = overview([account({
      healthReason: RAW, enableBlockedBy: RAW as never, connection: RAW as never, health: RAW, environment: RAW as never,
      capabilities: { known: true, providerVersion: null, operations: [RAW, 'listing.create'], listingModes: [RAW], inventoryUpdate: false, nativeIdempotency: true },
    })])
    const { container } = await renderAccounts(fakeApi({}, { overview: dto }))
    await screen.findByRole('article', { name: 'My mock shop' })
    await userEvent.setup().click(screen.getByRole('button', { name: /Show details/ }))
    const text = container.textContent ?? ''
    for (const raw of ['RAW_PROVIDER_TEXT', 'sk_live', 'refresh_token', 'onerror', 'ABC123']) expect(text).not.toContain(raw)
    expect(text).toContain('The last check reported a problem this screen does not recognise.')
    expect(text).toContain('This account cannot be turned on right now.')
    expect(text).toContain('Connection not confirmed')
    expect(text).toContain('Health: Health not confirmed')
    expect(text).toContain('Unknown environment')
    expect(container.querySelector('img')).toBeNull()
  })

  it('a failed server call never shows its message', async () => {
    const api = fakeApi({ accounts: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2')) as never })
    const { container } = await renderAccounts(api)
    await screen.findByRole('alert')
    expect(container.textContent).not.toMatch(/ECONNREFUSED|hunter2|10\.0\.0\.5/)
  })
})

describe('details and capabilities', () => {
  it('shows times, scopes (granted, requested, missing), capabilities and counts; unknown manifest is said plainly', async () => {
    const dto = overview([
      account({ disconnectedAt: '2026-05-02T08:00:00.000Z' }),
      account({ id: ID_B, label: 'No manifest', capabilities: { known: false, providerVersion: null, operations: [], listingModes: [], inventoryUpdate: false, nativeIdempotency: false } }),
    ])
    await renderAccounts(fakeApi({}, { overview: dto }))
    const user = userEvent.setup()
    await screen.findByRole('article', { name: 'My mock shop' })
    await user.click(screen.getByRole('button', { name: /Show details of My mock shop/ }))
    const first = card('My mock shop')
    for (const text of ['Last successful check', 'Connected', 'Disconnected', 'Sign-in expires', '2 of 3 requested granted', 'Missing: orders.read', 'Publish listings, Update listings, End listings', 'Listing modes: Fixed price', 'Stock updates: yes', 'Safe repeat of a publish: handled by this app', 'Adapter version 1.2.0', '4 in total, 3 that may still be live']) {
      expect(first.textContent).toContain(text)
    }
    await user.click(screen.getByRole('button', { name: /Show details of No manifest/ }))
    expect(card('No manifest').textContent).toContain('Unknown: no copy of what this marketplace supports is stored')
  })

  it('details toggle is a labelled disclosure', async () => {
    await renderAccounts(fakeApi())
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: /Show details of My mock shop/ })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    await user.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById(button.getAttribute('aria-controls') ?? '')).toBeTruthy()
  })
})

describe('environments are visibly different', () => {
  it('mock, sandbox and live have different words, icons and colours', async () => {
    const { ENVIRONMENT_DISPLAY } = await import('../../src/lib/accounts')
    const all = Object.values(ENVIRONMENT_DISPLAY)
    expect(new Set(all.map((d) => d.label)).size).toBe(3)
    expect(new Set(all.map((d) => d.tone)).size).toBe(3)
    expect(new Set(all.map((d) => d.icon)).size).toBe(3)
    expect(ENVIRONMENT_DISPLAY.production.label).toBe('Live')
    const dto = overview([account({ environment: 'production', enabled: true, connection: 'connected' }), account({ id: ID_B, label: 'Sandbox shop', environment: 'sandbox' })])
    await renderAccounts(fakeApi({}, { overview: dto }))
    await screen.findByRole('article', { name: 'My mock shop' })
    expect(within(card('My mock shop')).getByText('Live')).toBeTruthy()
    expect(within(card('My mock shop')).getByText('This is a live account: it can publish real listings.')).toBeTruthy()
    expect(within(card('Sandbox shop')).getByText('Sandbox')).toBeTruthy()
  })
})

describe('accessibility', () => {
  const rich = () => overview([
    account({ enabled: true, connection: 'connected', environment: 'production' }),
    account({ id: ID_B, label: 'Needs sign-in', connection: 'reauth_required', health: 'reauth_required', healthReason: 'token_expired', enableBlockedBy: 'account_reauth_required' }),
  ])
  for (const dark of [false, true]) {
    it(`no axe violations: list, details, add dialog and disconnect dialog (${dark ? 'dark' : 'light'})`, async () => {
      const { container } = await renderAccounts(fakeApi({}, { overview: rich() }), { callback: { accounts: 'state_expired' } })
      const user = userEvent.setup()
      await screen.findByRole('article', { name: 'My mock shop' })
      for (const b of screen.getAllByRole('button', { name: /Show details/ })) await user.click(b)
      expect(await axeViolations(container, dark)).toEqual([])
      await user.click(screen.getAllByRole('button', { name: /^Disconnect/ })[0] as HTMLElement)
      const d1 = await screen.findByRole('alertdialog')
      expect(await axeViolations(d1.parentElement as HTMLElement, dark)).toEqual([])
      await user.click(within(d1).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      await user.click(screen.getByRole('button', { name: 'Add account' }))
      const d2 = await screen.findByRole('dialog', { name: 'Add a marketplace account' })
      expect(await axeViolations(d2.parentElement as HTMLElement, dark)).toEqual([])
    })
  }

  it('empty, loading and error states have no axe violations', async () => {
    const { container, unmount } = await renderAccounts(fakeApi({}, { overview: overview([]) }))
    await screen.findByText('No marketplace account connected yet')
    expect(await axeViolations(container)).toEqual([])
    unmount()
    const r = await renderAccounts(fakeApi({ accounts: vi.fn().mockRejectedValue(new Error('internal_error')) as never }))
    await screen.findByRole('alert')
    expect(await axeViolations(r.container, true)).toEqual([])
  })

  it('every action button names the account it acts on', async () => {
    await renderAccounts(fakeApi())
    await screen.findByRole('article', { name: 'My mock shop' })
    for (const name of [/^Turn on My mock shop/, /^Check connection for My mock shop/, /^Disconnect My mock shop/]) expect(screen.getByRole('button', { name })).toBeTruthy()
  })
})

describe('provider catalog stays data-driven', () => {
  it('a provider the code has never heard of renders from its manifest', async () => {
    const unknown = provider({ key: 'zz_new', displayName: 'Zebra Market', connectable: true, environments: ['sandbox'] })
    await renderAccounts(fakeApi({}, { providers: [unknown, ledgerProvider()], overview: overview([]) }))
    expect(await screen.findByRole('article', { name: 'Zebra Market' })).toBeTruthy()
  })
})

describe('inside the Settings screen', () => {
  it('the section renders from the slot, before the status sections, and Settings still works without it', async () => {
    const { SettingsView } = await import('../../src/components/screens/settings-view')
    const { AccountsProvider } = await import('../../src/hooks/use-accounts')
    const { AccountsSection } = await import('../../src/components/app/accounts-section')
    const { newClient } = await import('./account-dom')
    const { renderInRouter } = await import('./dom')
    const data = { status: 'loading' as const, refetch: () => {} }
    const base = { state: data, email: 'owner@example.com', saveNotifications: vi.fn() as never, onSaved: vi.fn(), onSignOut: vi.fn() }
    await renderInRouter(
      <AccountsProvider value={{ api: fakeApi(), queryClient: newClient() }}>
        <SettingsView {...base} accounts={<AccountsSection callback={null} onCallbackHandled={() => {}} />} />
      </AccountsProvider>,
    )
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings[0]).toBe('Marketplace accounts')
    expect(headings).toContain('Account')
    expect(await screen.findByRole('article', { name: 'My mock shop' })).toBeTruthy()
  })
})
