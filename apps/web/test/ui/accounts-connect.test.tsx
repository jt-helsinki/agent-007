// @vitest-environment jsdom
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { account, fakeApi, ID_A, ID_B, overview, provider } from './account-fixtures'
import { renderAccounts } from './account-dom'
import { ACCOUNT_MESSAGES, CALLBACK_ERROR_CODES, CONNECTED_MESSAGE } from '../../src/lib/accounts'

async function openAdd(user: ReturnType<typeof userEvent.setup>, name = 'Add account') {
  await user.click(await screen.findByRole('button', { name }))
  return screen.findByRole('dialog', { name: 'Add a marketplace account' })
}
const choose = (dialog: HTMLElement, value: string) => userEvent.setup().selectOptions(within(dialog).getByLabelText(/^Marketplace/), value)

describe('add account', () => {
  it('lists only connectable providers, never preselects a provider or an environment, and says new accounts start disabled', async () => {
    await renderAccounts(fakeApi({}, { overview: overview([]) }))
    const user = userEvent.setup()
    const dialog = await openAdd(user)
    const select = within(dialog).getByLabelText(/^Marketplace/) as HTMLSelectElement
    expect(select.value).toBe('')
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose a marketplace', 'Mock Marketplace'])
    expect(dialog.textContent).toContain('A new connection starts turned off. Turning it on is a separate step')
    expect(within(dialog).getByText('Choose a marketplace to see its environments.')).toBeTruthy()
    await user.selectOptions(select, 'mock')
    const radios = within(dialog).getAllByRole('radio') as HTMLInputElement[]
    expect(radios.map((r) => r.value)).toEqual(['mock', 'sandbox', 'production'])
    expect(radios.some((r) => r.checked)).toBe(false)
    expect(dialog.textContent).toContain('Your real marketplace account')
    expect(dialog.textContent).toContain('no real sales happen')
  })

  it('refuses to continue without an explicit environment and does not call the server', async () => {
    const api = fakeApi({}, { overview: overview([]) })
    const navigate = vi.fn()
    await renderAccounts(api, { navigate })
    const user = userEvent.setup()
    const dialog = await openAdd(user)
    await choose(dialog, 'mock')
    await user.click(within(dialog).getByRole('button', { name: /^Continue to/ }))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('never picked for you')
    expect(api.begin).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('live needs its own confirmation; the choice resets when the environment changes', async () => {
    const api = fakeApi({}, { overview: overview([]) })
    await renderAccounts(api)
    const user = userEvent.setup()
    const dialog = await openAdd(user)
    await choose(dialog, 'mock')
    await user.click(within(dialog).getByRole('radio', { name: /^Live/ }))
    const ack = within(dialog).getByRole('checkbox', { name: /This is my real, live marketplace account/ }) as HTMLInputElement
    await user.click(within(dialog).getByRole('button', { name: /^Continue to/ }))
    expect(await within(dialog).findByText('Confirm that this is your real, live account.')).toBeTruthy()
    expect(api.begin).not.toHaveBeenCalled()
    await user.click(ack)
    await user.click(within(dialog).getByRole('radio', { name: /^Sandbox/ }))
    expect(within(dialog).queryByRole('checkbox', { name: /live marketplace account/ })).toBeNull()
    await user.click(within(dialog).getByRole('radio', { name: /^Live/ }))
    expect((within(dialog).getByRole('checkbox', { name: /live marketplace account/ }) as HTMLInputElement).checked).toBe(false)
  })

  it('begins with the choices (production for live), then navigates to a validated https URL', async () => {
    const api = fakeApi({}, { overview: overview([]) })
    const navigate = vi.fn()
    await renderAccounts(api, { navigate })
    const user = userEvent.setup()
    const dialog = await openAdd(user)
    await choose(dialog, 'mock')
    await user.click(within(dialog).getByRole('radio', { name: /^Live/ }))
    await user.click(within(dialog).getByRole('checkbox', { name: /live marketplace account/ }))
    await user.type(within(dialog).getByLabelText(/^Label/), '  Main shop  ')
    await user.click(within(dialog).getByRole('button', { name: /^Continue to/ }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('https://auth.example.test/authorize?x=1'))
    expect(api.begin).toHaveBeenCalledWith({ providerKey: 'mock', environment: 'production', label: 'Main shop' })
    expect(await within(dialog).findByRole('status')).toBeTruthy()
    // The address is never shown.
    expect(document.body.textContent).not.toContain('auth.example.test')
  })

  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'JaVaScRiPt:alert(1)', '/relative/path', 'blob:https://x/y', 'https://user:pw@evil.test/', ' https://ok.test/', 'ftp://x.test/', '']) {
    it(`never navigates to ${JSON.stringify(bad.slice(0, 20))}`, async () => {
      const api = fakeApi({ begin: vi.fn(async () => ({ authorizationUrl: bad })) as never }, { overview: overview([]) })
      const navigate = vi.fn()
      await renderAccounts(api, { navigate })
      const user = userEvent.setup()
      const dialog = await openAdd(user)
      await choose(dialog, 'mock')
      await user.click(within(dialog).getByRole('radio', { name: /^Mock/ }))
      await user.click(within(dialog).getByRole('button', { name: /^Continue to/ }))
      expect((await within(dialog).findByRole('alert')).textContent).toContain('not safe to open')
      expect(navigate).not.toHaveBeenCalled()
      expect(document.body.textContent).not.toContain(bad.trim() || 'never-empty')
    })
  }

  it('a region is required when the provider says so; optional otherwise; sent only when chosen', async () => {
    const eu = provider({ key: 'eu', displayName: 'Euro Market', regions: ['DE', 'FR'], requiresRegion: true, environments: ['sandbox'] })
    const opt = provider({ key: 'opt', displayName: 'Optional Market', regions: ['US'], requiresRegion: false, environments: ['sandbox'] })
    const api = fakeApi({}, { providers: [eu, opt], overview: overview([]) })
    await renderAccounts(api)
    const user = userEvent.setup()
    const dialog = await openAdd(user)
    await choose(dialog, 'eu')
    await user.click(within(dialog).getByRole('radio', { name: /^Sandbox/ }))
    await user.click(within(dialog).getByRole('button', { name: /^Continue to/ }))
    expect(await within(dialog).findByText('Choose a region for this marketplace.')).toBeTruthy()
    expect(api.begin).not.toHaveBeenCalled()
    await user.selectOptions(within(dialog).getByLabelText(/^Region/), 'FR')
    await user.click(within(dialog).getByRole('button', { name: /^Continue to/ }))
    await waitFor(() => expect(api.begin).toHaveBeenCalledWith({ providerKey: 'eu', environment: 'sandbox', region: 'FR' }))
  })

  it('a server code becomes its sentence and the dialog stays open', async () => {
    const api = fakeApi({ begin: vi.fn().mockRejectedValue(new Error('environment_not_supported')) as never }, { overview: overview([]) })
    await renderAccounts(api)
    const user = userEvent.setup()
    const dialog = await openAdd(user)
    await choose(dialog, 'mock')
    await user.click(within(dialog).getByRole('radio', { name: /^Sandbox/ }))
    await user.click(within(dialog).getByRole('button', { name: /^Continue to/ }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe('This marketplace does not offer that environment.')
    expect(screen.getByRole('dialog', { name: 'Add a marketplace account' })).toBeTruthy()
  })

  it('Cancel closes the dialog', async () => {
    await renderAccounts(fakeApi({}, { overview: overview([]) }))
    const user = userEvent.setup()
    const dialog = await openAdd(user)
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a marketplace account' })).toBeNull())
  })
})

describe('reconnect', () => {
  it('is offered for reauth_required and disconnected accounts, sends reconnectAccountId with the account environment, and never asks for a new environment', async () => {
    const dto = overview([
      account({ id: ID_A, label: 'Expired', connection: 'reauth_required', health: 'reauth_required', environment: 'sandbox', region: 'DE', enableBlockedBy: 'account_reauth_required' }),
      account({ id: ID_B, label: 'Gone', connection: 'disconnected', health: 'reauth_required', enableBlockedBy: 'account_disconnected' }),
      account({ id: '44444444-4444-4444-8444-444444444444', label: 'Fine', connection: 'connected', enabled: true }),
    ])
    const api = fakeApi({}, { overview: dto })
    const navigate = vi.fn()
    await renderAccounts(api, { navigate })
    expect(await screen.findAllByRole('button', { name: /^Reconnect / })).toHaveLength(2)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Reconnect Expired' }))
    const dialog = await screen.findByRole('dialog', { name: 'Reconnect Expired' })
    expect(within(dialog).queryByRole('radio')).toBeNull()
    expect(dialog.textContent).toContain('same marketplace account as before')
    expect(dialog.textContent).toContain('A new connection starts turned off')
    await user.click(within(dialog).getByRole('button', { name: /^Continue to/ }))
    await waitFor(() => expect(navigate).toHaveBeenCalled())
    expect(api.begin).toHaveBeenCalledWith({ providerKey: 'mock', environment: 'sandbox', region: 'DE', reconnectAccountId: ID_A })
  })
})

describe('OAuth callback parameters', () => {
  it('success: message, refreshes the list, focuses the new account, removes the parameters', async () => {
    const api = fakeApi()
    const { onHandled } = await renderAccounts(api, { callback: { accounts: 'connected', account: ID_A } })
    expect((await screen.findByText(CONNECTED_MESSAGE)).closest('[role=status]')).toBeTruthy()
    expect(onHandled).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(document.activeElement?.textContent).toBe('My mock shop'))
  })

  for (const code of CALLBACK_ERROR_CODES) {
    it(`error code ${code} shows its sentence in an alert and removes the parameters`, async () => {
      const { onHandled } = await renderAccounts(fakeApi(), { callback: { accounts: code } })
      const alert = await screen.findByText(ACCOUNT_MESSAGES[code] as string)
      expect(alert.closest('[role=alert]')).toBeTruthy()
      expect(document.body.textContent).not.toContain(code)
      expect(onHandled).toHaveBeenCalledTimes(1)
    })
  }

  it('an unknown code shows the generic sentence, never the code, and the parameters are still removed', async () => {
    const { onHandled } = await renderAccounts(fakeApi(), { callback: { accounts: 'brand_new_code' } })
    expect((await screen.findByText('Something went wrong. Try again.')).closest('[role=alert]')).toBeTruthy()
    expect(document.body.textContent).not.toContain('brand_new_code')
    expect(onHandled).toHaveBeenCalledTimes(1)
  })

  it('without parameters nothing is announced and nothing is cleared', async () => {
    const { onHandled } = await renderAccounts(fakeApi())
    await screen.findByRole('article', { name: 'My mock shop' })
    expect(onHandled).not.toHaveBeenCalled()
    expect(screen.queryByText('The connection was not completed')).toBeNull()
  })

  it('the message can be dismissed', async () => {
    await renderAccounts(fakeApi(), { callback: { accounts: 'state_used' } })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText(ACCOUNT_MESSAGES.state_used as string)).toBeNull()
  })
})
