import { getReportExport, requestReportExport } from '../server/report-exports'
import type { ReportExportApi } from './report-export-api'

/** The real wiring: each function is a TanStack Start server function (requireAuth + requireWorkspace on the server). */
export const browserReportExportApi: ReportExportApi = {
  request: (data) => requestReportExport({ data }),
  get: (id) => getReportExport({ data: { id } }),
}
