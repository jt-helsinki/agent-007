import { listMarketplaceAccounts } from '../server/accounts'
import { getReport } from '../server/reports'
import type { ReportsApi } from './reports-api'

/** The real wiring: each function is a TanStack Start server function (requireAuth + requireWorkspace on the server). */
export const browserReportsApi: ReportsApi = {
  report: (data) => getReport({ data }),
  accounts: async () => (await listMarketplaceAccounts()).accounts.map((a) => ({ id: a.id, label: a.label, providerKey: a.providerKey })),
}
