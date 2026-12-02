// The server functions the saved-report UI calls, as one injectable object (type only; DOM tests run the real components against a fake). Browser wiring: `saved-reports-api.browser.ts`.
import type { z } from 'zod'
import type { SavedReportDto, SavedReportListDto, SavedReportRunDto, UpdateSavedReportOutcome } from '@/server/saved-report-dto'
import type { createSavedReportInput, updateSavedReportInput } from '@/server/saved-report-schemas'

export type SavedReportsApi = {
  list: () => Promise<SavedReportListDto>
  create: (input: z.input<typeof createSavedReportInput>) => Promise<SavedReportDto>
  update: (input: z.input<typeof updateSavedReportInput>) => Promise<UpdateSavedReportOutcome>
  remove: (id: string) => Promise<{ deleted: true }>
  run: (id: string) => Promise<SavedReportRunDto>
  runs: (id: string) => Promise<{ runs: SavedReportRunDto[] }>
}
