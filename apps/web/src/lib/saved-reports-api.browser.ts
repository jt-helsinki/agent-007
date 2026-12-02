import { createSavedReport, deleteSavedReport, listSavedReportRuns, listSavedReports, runSavedReport, updateSavedReport } from '../server/saved-reports'
import type { SavedReportsApi } from './saved-reports-api'

/** The real wiring: each function is a TanStack Start server function (requireAuth + requireWorkspace on the server). */
export const browserSavedReportsApi: SavedReportsApi = {
  list: () => listSavedReports({ data: {} }),
  create: (data) => createSavedReport({ data }),
  update: (data) => updateSavedReport({ data }),
  remove: (id) => deleteSavedReport({ data: { id } }),
  run: (id) => runSavedReport({ data: { id } }),
  runs: (id) => listSavedReportRuns({ data: { id } }),
}
