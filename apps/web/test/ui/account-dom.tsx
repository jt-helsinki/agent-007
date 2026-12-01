// Render helpers of the Marketplace accounts DOM tests: the section inside the provider with a fake server layer and a fresh QueryClient.
import { QueryClient } from '@tanstack/react-query'
import { vi } from 'vitest'
import { AccountsSection } from '../../src/components/app/accounts-section'
import { AccountsProvider } from '../../src/hooks/use-accounts'
import type { AccountsApi } from '../../src/lib/accounts-api'
import type { AccountsCallbackSearch } from '../../src/lib/accounts'
import { renderInRouter } from './dom'

export const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })

export async function renderAccounts(api: AccountsApi, { callback = null, pollMs = 10, navigate = vi.fn(), onHandled = vi.fn() }: { callback?: AccountsCallbackSearch | null; pollMs?: number; navigate?: ReturnType<typeof vi.fn>; onHandled?: ReturnType<typeof vi.fn> } = {}) {
  const queryClient = newClient()
  const result = await renderInRouter(
    <AccountsProvider value={{ api, queryClient, timeZone: 'UTC', pollMs, navigate: navigate as never }}>
      <AccountsSection callback={callback} onCallbackHandled={onHandled as never} />
    </AccountsProvider>,
  )
  return { ...result, queryClient, navigate, onHandled }
}
