import { setResponseStatus } from '@tanstack/react-start/server'
import { AccountError, ListingCommandError, ListingError, ProductError, ReportError, SalesError, SuggestionError, type AccountErrorCode, type ListingErrorCode, type ProductErrorCode, type SalesErrorCode, type SuggestionErrorCode } from '@marketplace/db'
import { PublicError, toPublicError } from './public-errors'

/** HTTP status of each expected product error (the code itself is the message the client sees). */
export const PRODUCT_ERROR_STATUS: Record<ProductErrorCode, number> = {
  not_found: 404,
  sku_taken: 409,
  currency_required: 422,
  currency_mismatch: 422,
  stock_rejected: 422,
  too_many_images: 409,
  image_set_mismatch: 409,
  image_in_use: 409,
  video_not_primary: 422,
  product_listed: 409,
}

/** HTTP status of each expected AI suggestion error (task C05). */
export const SUGGESTION_ERROR_STATUS: Record<SuggestionErrorCode, number> = { suggestion_unavailable: 409, field_not_suggested: 422 }

/** HTTP status of each expected listing error (task M04). `invalid_input` also covers M05's `ListingCommandError` (empty or oversized batch, bad batch id). */
export const LISTING_ERROR_STATUS: Record<ListingErrorCode, number> = { not_found: 404, invalid_input: 422 }

/** HTTP status of each expected account error (task M03). */
export const ACCOUNT_ERROR_STATUS: Record<AccountErrorCode, number> = { not_found: 404, account_exists: 409, account_mismatch: 409, invalid_input: 422 }

/** HTTP status of each expected sales error (task S05). */
export const SALES_ERROR_STATUS: Record<SalesErrorCode, number> = {
  not_found: 404, invalid_input: 422, product_archived: 409, idempotency_mismatch: 409, currency_mismatch: 422, zero_amount: 422, sign_not_allowed: 422, line_unmatched: 409,
}

/** HTTP status of each expected report refusal (task RPT02): a scope that failed validation is 422; a missing workspace is 404. */
export const REPORT_ERROR_STATUS: Record<ReportError['code'], number> = {
  invalid_timezone: 422, invalid_date: 422, range_reversed: 422, range_too_long: 422, invalid_date_basis: 422, invalid_currency: 422, invalid_account: 422, invalid_group: 422, invalid_category: 422,
  workspace_not_found: 404,
}

/** ProductError -> PublicError(code, status); PublicError passes; anything else is logged redacted and becomes `internal_error` (500). */
export function toClientError(label: string, error: unknown): Error {
  if (error instanceof ProductError) return new PublicError(error.code, PRODUCT_ERROR_STATUS[error.code])
  if (error instanceof SuggestionError) return new PublicError(error.code, SUGGESTION_ERROR_STATUS[error.code])
  if (error instanceof ListingError) return new PublicError(error.code, LISTING_ERROR_STATUS[error.code])
  if (error instanceof AccountError) return new PublicError(error.code, ACCOUNT_ERROR_STATUS[error.code])
  if (error instanceof SalesError) return new PublicError(error.code, SALES_ERROR_STATUS[error.code])
  if (error instanceof ReportError) return new PublicError(error.code === 'workspace_not_found' ? 'not_found' : error.code, REPORT_ERROR_STATUS[error.code])
  if (error instanceof ListingCommandError) return new PublicError(error.code, LISTING_ERROR_STATUS[error.code])
  return toPublicError(label, error)
}

/** Runs a server function body: expected failures keep their code and status, unexpected ones become a bare 500. */
export async function mapErrors<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const mapped = toClientError(label, error)
    if (!(mapped instanceof PublicError)) setResponseStatus(500)
    else if (mapped.status !== undefined) setResponseStatus(mapped.status)
    throw mapped
  }
}
