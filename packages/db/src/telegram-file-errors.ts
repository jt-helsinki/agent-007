// ONE vocabulary for `telegram_files.last_error` codes that record a DECISION or a FACT about a file (docs/telegram-grouping.md, *File
// error codes*, and docs/storage.md). The download job adds transient and rejection codes of its own (`too_large`,
// `retries_exhausted:*`, ...); those are documented in docs/storage.md. Nothing else may spell these words.
/** The product is approved, listed, or otherwise no longer a draft: the photo is held back and the seller is asked. */
export const FILE_ERROR_LATE = 'late_needs_confirmation'
/** The seller cancelled the submission (or finalisation failed): the file never attaches. */
export const FILE_ERROR_CANCELLED = 'submission_cancelled'
/** The product is archived or sold: closed to new images. */
export const FILE_ERROR_PRODUCT_CLOSED = 'product_closed'
/** The seller deleted the image in the web app: the file is detached and never downloaded again. */
export const FILE_ERROR_IMAGE_DELETED = 'image_deleted'

export const FILE_DECISION_CODES = [FILE_ERROR_LATE, FILE_ERROR_CANCELLED, FILE_ERROR_PRODUCT_CLOSED, FILE_ERROR_IMAGE_DELETED] as const
export type FileDecisionCode = (typeof FILE_DECISION_CODES)[number]

/**
 * The code of a file held back because the product is not a draft (latePartPolicy answered `needs_confirmation`): `product_closed` when
 * the product is archived or sold (nothing to confirm in place), otherwise `late_needs_confirmation`. Used by the intake (C02) and the
 * attach step (C03), so both write the same word for the same state. Pure.
 */
export const heldBackCode = (product: { readonly status: string; readonly archived: boolean }): typeof FILE_ERROR_LATE | typeof FILE_ERROR_PRODUCT_CLOSED =>
  product.archived || product.status === 'SOLD' ? FILE_ERROR_PRODUCT_CLOSED : FILE_ERROR_LATE
