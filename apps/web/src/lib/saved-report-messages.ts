// Wording of the saved and scheduled reports UI (task RPT04). The server sends fixed codes; each has a sentence here, a test fails when a code list grows without one, and a code this
// build does not know reads "not confirmed" (never the raw code, never server text). Lookups use `Object.hasOwn`.
import { SCOPE_PROBLEM_CODES, SCOPE_PROBLEM_MESSAGES, SCHEDULE_PROBLEM_CODES, SCHEDULE_PROBLEM_MESSAGES, type ScheduleProblem, type ScopeProblem } from '@marketplace/domain'
import { errorCode, publicMessage } from './messages'
import { REPORT_ERRORS } from './report-messages'

const own = <T,>(table: Record<string, T>, key: string | null | undefined): T | undefined => (key !== null && key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined)

/** Every refusal the saved-report functions can answer (the codes of `SavedReportErrorCode`) that the owner can read as a sentence. */
export const SAVED_REPORT_ERRORS: Record<string, string> = {
  not_found: 'This saved report no longer exists. The list was reloaded.',
  name_taken: 'Another saved report already has this name. Choose a different name.',
  invalid_name: 'Enter a name of 1 to 80 characters without control characters.',
  invalid_metrics: 'The sections to include are not valid. Choose again.',
  invalid_format: 'Choose CSV, Excel or PDF.',
  too_many_reports: 'The limit of 50 saved reports is reached. Delete one you no longer need first.',
  too_many_schedules: 'The limit of 10 scheduled reports is reached. Pause or remove another schedule first.',
  too_many_open: 'Five exports are already being prepared. Wait for one to finish and try again.',
  schedule_required: 'Set a schedule first.',
  ...Object.fromEntries(SCOPE_PROBLEM_CODES.map((c) => [c, SCOPE_PROBLEM_MESSAGES[c]])),
  ...Object.fromEntries(SCHEDULE_PROBLEM_CODES.map((c) => [c, SCHEDULE_PROBLEM_MESSAGES[c]])),
  ...{ invalid_timezone: 'The time zone is not valid. Use a name such as Europe/Helsinki.' },
}
export const SAVED_REPORT_ERROR_CODES: readonly string[] = Object.keys(SAVED_REPORT_ERRORS)

/** The sentence for a failed saved-report call. Never server text; a network failure and an unexpected one say so. */
export function savedReportErrorText(error: unknown): string {
  const code = errorCode(error)
  return own(SAVED_REPORT_ERRORS, code) ?? own(REPORT_ERRORS, code) ?? publicMessage(error)
}
/** True when pressing the same button again can help (a network failure or an unexpected server error), false for a refusal the owner must change something to fix. */
export function isTransientError(error: unknown): boolean {
  const code = errorCode(error)
  return code === undefined || code === 'internal_error' || code === 'too_many_open' || code === 'busy'
}

export const scopeProblemText = (code: string | null | undefined): string => own(SCOPE_PROBLEM_MESSAGES as Record<string, string>, code) ?? 'The reason is not confirmed.'
export const scheduleProblemText = (code: ScheduleProblem): string => SCHEDULE_PROBLEM_MESSAGES[code]
export type { ScopeProblem, ScheduleProblem }

export const FORMAT_SHORT: Record<string, string> = { csv: 'CSV', xlsx: 'Excel', pdf: 'PDF' }
export const formatShort = (f: string): string => own(FORMAT_SHORT, f) ?? 'File'
