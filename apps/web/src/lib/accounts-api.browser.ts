import { beginAccountAuth, checkAccountHealth, disconnectMarketplaceAccount, getMarketplaceAccount, listMarketplaceAccounts, listMarketplaceProviders, setMarketplaceAccountEnabled } from '../server/accounts'
import type { AccountsApi } from './accounts-api'

/** The real wiring: each function is a TanStack Start server function (requireAuth + requireWorkspace on the server). */
export const browserAccountsApi: AccountsApi = {
  providers: () => listMarketplaceProviders(),
  accounts: () => listMarketplaceAccounts(),
  account: (accountId) => getMarketplaceAccount({ data: { accountId } }),
  begin: (data) => beginAccountAuth({ data }),
  setEnabled: (data) => setMarketplaceAccountEnabled({ data }),
  disconnect: (data) => disconnectMarketplaceAccount({ data }),
  checkHealth: (accountId) => checkAccountHealth({ data: { accountId } }),
}
