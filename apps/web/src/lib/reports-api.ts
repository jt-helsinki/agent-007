// The server functions the Reports screen calls, as one injectable object (type only; no server import here, so DOM tests run the real components against a fake).
// The browser wiring is `reports-api.browser.ts`.
import type { ReportDto } from '@/server/reports-dto'
import type { ReportInput } from '@/server/reports-schemas'

/** An account to filter by (from the accounts function of M03). */
export type ReportAccountChoice = { id: string; label: string; providerKey: string }

export type ReportsApi = {
  report: (input: ReportInput) => Promise<ReportDto>
  accounts: () => Promise<ReportAccountChoice[]>
}
