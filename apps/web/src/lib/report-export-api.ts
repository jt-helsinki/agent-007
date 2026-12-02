// The server functions the export button calls, as one injectable object (type only; DOM tests run the real component against a fake).
// The browser wiring is `report-export-api.browser.ts`.
import type { z } from 'zod'
import type { ReportExportDto } from '@/server/report-export-dto'
import type { requestReportExportInput } from '@/server/report-export-schemas'

export type ReportExportApi = {
  request: (input: z.input<typeof requestReportExportInput>) => Promise<ReportExportDto>
  get: (id: string) => Promise<ReportExportDto>
}
