import { listMarketplaceAccounts } from '../server/accounts'
import {
  confirmRestock, getConflict, getSaleDetail, listConflicts, listSales, previewManualSale, previewRestock, recordAdjustment, recordManualSale, resolveConflict,
} from '../server/sales'
import type { SalesApi } from './sales-api'

/** The real wiring: each function is a TanStack Start server function (requireAuth + requireWorkspace on the server). */
export const browserSalesApi: SalesApi = {
  list: (data) => listSales({ data }),
  detail: (orderLineId) => getSaleDetail({ data: { orderLineId } }),
  conflicts: (data) => listConflicts({ data }),
  conflict: (conflictId) => getConflict({ data: { conflictId } }),
  accounts: async () => (await listMarketplaceAccounts()).accounts.map((a) => ({ id: a.id, label: a.label, providerKey: a.providerKey, providerName: a.providerName })),
  previewManualSale: (data) => previewManualSale({ data }),
  recordManualSale: (data) => recordManualSale({ data }),
  recordAdjustment: (data) => recordAdjustment({ data }),
  previewRestock: (data) => previewRestock({ data }),
  confirmRestock: (data) => confirmRestock({ data }),
  resolveConflict: (data) => resolveConflict({ data }),
}
