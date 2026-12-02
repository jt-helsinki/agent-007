// Public wording for everything the Reports screen shows from a code (task RPT02). The server sends codes only; each has a sentence here, a test fails when a code list grows
// without one, and a value this build does not know reads "not confirmed" (never a quiet gray, never the raw code). Lookups use `Object.hasOwn`.
import { errorCode, publicMessage } from './messages'

const own = <T,>(table: Record<string, T>, key: string | null | undefined): T | undefined => (key !== null && key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined)

/** Refusals of a report scope (`ScopeRefusal` of the domain package) and the generic ones the screen can meet. */
export const REPORT_ERRORS: Record<string, string> = {
  invalid_timezone: 'The time zone is not one this report can use. Check the workspace time zone in Settings.',
  invalid_date: 'One of the dates is not a real calendar date. Choose the period again.',
  range_reversed: 'The start date is after the end date. Swap them or choose another period.',
  range_too_long: 'The period is longer than about ten years (3,660 days). Choose a shorter period.',
  invalid_date_basis: 'The date basis is not recognised. Choose Order date or Payment date.',
  invalid_currency: 'The currency is not one this app handles. Choose another or all currencies.',
  invalid_account: 'The account filter is not valid. Choose an account from the list or all accounts.',
  invalid_group: 'The grouping is not recognised. Choose none, account or month.',
  invalid_category: 'The category must be between 1 and 200 characters.',
  invalid_input: 'Some of the filters were not accepted. Check them and try again.',
  not_found: 'The workspace for this report was not found. Reload the page and sign in again.',
}
export const REPORT_ERROR_CODES: readonly string[] = Object.keys(REPORT_ERRORS)
/** The sentence for a failed report. A refusal of the scope names what to change; anything else is the app-wide public sentence (never server text). */
export function reportErrorText(error: unknown): string {
  const code = errorCode(error)
  return own(REPORT_ERRORS, code) ?? publicMessage(error)
}
/** A refusal the owner can fix by changing a filter (Try again would repeat the same refusal). */
export const isScopeRefusal = (error: unknown): boolean => { const code = errorCode(error); return code !== undefined && code !== 'not_found' && Object.hasOwn(REPORT_ERRORS, code) }

export const JOB_STATUS_TEXT: Record<string, string> = { queued: 'Waiting', running: 'Running', succeeded: 'Done', failed: 'Failed', cancelled: 'Cancelled' }
export const jobStatusText = (s: string): string => own(JOB_STATUS_TEXT, s) ?? 'Status not confirmed'
export const GENERATION_STATUS_TEXT: Record<string, string> = { pending: 'Waiting or running', succeeded: 'Done', failed: 'Failed' }
export const generationStatusText = (s: string): string => own(GENERATION_STATUS_TEXT, s) ?? 'Status not confirmed'

export const DATE_BASIS_TEXT: Record<string, string> = { ordered: 'Order date', paid: 'Payment date' }
export const dateBasisText = (b: string): string => own(DATE_BASIS_TEXT, b) ?? 'Basis not confirmed'
export const GROUP_TEXT: Record<string, string> = { none: 'No grouping', account: 'By account', month: 'By month' }
export const groupText = (g: string): string => own(GROUP_TEXT, g) ?? 'Grouping not confirmed'

export const COMPONENT_LABEL = { gross: 'Gross item revenue', refunds: 'Refunds', shipping: 'Shipping', fees: 'Marketplace fees', adjustments: 'Other adjustments', costOfGoodsSold: 'Cost of goods sold', contribution: 'Contribution' } as const
