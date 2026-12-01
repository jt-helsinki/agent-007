// The server functions the Marketplace accounts section calls, as one injectable object (type only; no server import here, so DOM tests run the
// real components against a fake). The browser wiring is `accounts-api.browser.ts`.
import type { AccountDto, AccountsOverviewDto, BeginAccountAuthResultDto, CheckAccountHealthResultDto, ManageAccountResultDto, ProviderDto } from '@/server/account-dto'

export type AccountsApi = {
  providers: () => Promise<ProviderDto[]>
  accounts: () => Promise<AccountsOverviewDto>
  account: (accountId: string) => Promise<AccountDto>
  begin: (input: { providerKey: string; environment: 'mock' | 'sandbox' | 'production'; region?: string; label?: string; reconnectAccountId?: string }) => Promise<BeginAccountAuthResultDto>
  setEnabled: (input: { accountId: string; enabled: boolean; expectedVersion: number }) => Promise<ManageAccountResultDto>
  disconnect: (input: { accountId: string; expectedVersion: number; acknowledgeRemoteListingsRemain: true }) => Promise<ManageAccountResultDto>
  checkHealth: (accountId: string) => Promise<CheckAccountHealthResultDto>
}
