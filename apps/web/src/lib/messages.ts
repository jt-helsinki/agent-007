// Public, human wording for the stable error codes of the server functions and routes (docs/ui-data-contract.md).
// Anything unknown becomes a generic sentence: no stack, no server text, no raw message is ever shown.
import { MAX_IMAGES, MAX_UPLOAD_MB } from './limits'

const MESSAGES: Record<string, string> = {
  unauthenticated: 'Your session has ended. Sign in again.',
  forbidden_origin: 'The request came from an unexpected address. Reload the page and try again.',
  not_found: 'This item no longer exists or is not in your workspace.',
  sku_taken: 'That SKU is already used by another product. Choose a different SKU or leave it blank to generate one.',
  currency_required: 'Choose a currency for this product.',
  currency_mismatch: 'Cost and price must be in the product currency. Re-enter them in the new currency.',
  stock_rejected: 'The initial stock was refused. Enter a whole number from 0 to 1,000,000.',
  image_set_mismatch: 'The photos and videos changed elsewhere. The list was reloaded; try again.',
  image_in_use: 'This photo or video is in use and cannot be removed.',
  product_listed: 'This product has a live or pending listing. End the listing first, then delete the product.',
  video_not_primary: 'A video cannot be the primary media: the primary one is the cover shown in lists. Choose a photo.',
  too_many_images: `A product can have at most ${MAX_IMAGES} photos and videos.`,
  image_empty: 'The file is empty.',
  image_too_large: `The file is larger than ${MAX_UPLOAD_MB} MB.`,
  image_unsupported_type: 'Only JPEG, PNG and WebP photos and MP4, MOV and WebM videos are supported (not animated WebP, GIF or SVG).',
  video_timeout: 'The video upload stalled or took too long and was stopped. Check the connection and try again.',
  video_empty: 'The video file is empty.',
  video_too_large: 'The video is larger than the upload limit. Use a smaller or shorter video.',
  video_unsupported_type: 'Only MP4, MOV and WebM videos are supported. Other video formats must be converted first.',
  image_dimensions_too_large: 'The photo has too many pixels (at most 12,000 on a side and 12.5 million in total).',
  image_truncated: 'The file looks incomplete. Export it again and retry.',
  image_corrupt: 'The file could not be read as an image.',
  busy: 'Another upload is being processed. Wait a moment and retry.',
  suggestion_unavailable: 'This suggestion can no longer be applied: it was dismissed, or it was replaced. Reload the suggestions.',
  field_not_suggested: 'The suggestion has no value for one of the selected fields. Reload the suggestions.',
  chat_id_invalid: 'The chat id is a whole number, for example 123456789. Group chats start with a minus sign.',
  chat_id_required: 'Enter the chat id before you turn notifications on.',
  version_conflict: 'This product was changed elsewhere.',
  invalid_input: 'Some of the values were not accepted. Check them and try again.',
  internal_error: 'Something went wrong on our side. Try again in a moment.',
}

export const NETWORK_MESSAGE = 'Could not reach the server. Check the connection and try again.'

export function errorCode(error: unknown): string | undefined {
  if (error instanceof Error && /^[a-z_]{3,40}$/.test(error.message)) return error.message
  return undefined
}

/** The sentence to show for a code, or the generic fallback. */
export function messageForCode(code: string | undefined): string {
  // Own keys only: `constructor`, `toString` or `__proto__` must not resolve to an inherited property.
  return (code !== undefined && Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : undefined) || 'Something went wrong. Try again.'
}

export function publicMessage(error: unknown): string {
  const code = errorCode(error)
  if (code) return messageForCode(code)
  if (error instanceof TypeError) return NETWORK_MESSAGE
  return messageForCode(undefined)
}

export const isRetryableCode = (code: string | undefined) => code === 'busy' || code === 'internal_error' || code === undefined
