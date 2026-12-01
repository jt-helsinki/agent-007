// The server functions the Sales screens call, as one injectable object (type only; no server import here, so DOM tests run the real components against a
// fake). The browser wiring is `sales-api.browser.ts`.
import type { z } from 'zod'
import type {
  AdjustmentResultDto, ConfirmRestockResultDto, ConflictDetailDto, ConflictListDto, ManualSalePreviewDto, RecordManualSaleResultDto, ResolveConflictResultDto, RestockPreviewDto, SaleDetailDto, SalesListDto,
} from '@/server/sales-dto'
import type {
  confirmRestockInput, listConflictsInput, listSalesInput, previewManualSaleInput, previewRestockInput, recordAdjustmentInput, recordManualSaleInput, resolveConflictInput,
} from '@/server/sales-schemas'

/** An account to filter by (from the accounts function of M03; the pseudo account `manual` is added by the screen). */
export type SalesAccountChoice = { id: string; label: string; providerKey: string; providerName: string | null }

export type SalesApi = {
  list: (input: z.input<typeof listSalesInput>) => Promise<SalesListDto>
  detail: (orderLineId: string) => Promise<SaleDetailDto>
  conflicts: (input: z.input<typeof listConflictsInput>) => Promise<ConflictListDto>
  conflict: (conflictId: string) => Promise<ConflictDetailDto>
  accounts: () => Promise<SalesAccountChoice[]>
  previewManualSale: (input: z.input<typeof previewManualSaleInput>) => Promise<ManualSalePreviewDto>
  recordManualSale: (input: z.input<typeof recordManualSaleInput>) => Promise<RecordManualSaleResultDto>
  recordAdjustment: (input: z.input<typeof recordAdjustmentInput>) => Promise<AdjustmentResultDto>
  previewRestock: (input: z.input<typeof previewRestockInput>) => Promise<RestockPreviewDto>
  confirmRestock: (input: z.input<typeof confirmRestockInput>) => Promise<ConfirmRestockResultDto>
  resolveConflict: (input: z.input<typeof resolveConflictInput>) => Promise<ResolveConflictResultDto>
}
