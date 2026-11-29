import { setResponseStatus } from '@tanstack/react-start/server'
import { ProductError, SuggestionError, type ProductErrorCode, type SuggestionErrorCode } from '@marketplace/db'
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
}

/** HTTP status of each expected AI suggestion error (task C05). */
export const SUGGESTION_ERROR_STATUS: Record<SuggestionErrorCode, number> = { suggestion_unavailable: 409, field_not_suggested: 422 }

/** ProductError -> PublicError(code, status); PublicError passes; anything else is logged redacted and becomes `internal_error` (500). */
export function toClientError(label: string, error: unknown): Error {
  if (error instanceof ProductError) return new PublicError(error.code, PRODUCT_ERROR_STATUS[error.code])
  if (error instanceof SuggestionError) return new PublicError(error.code, SUGGESTION_ERROR_STATUS[error.code])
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
