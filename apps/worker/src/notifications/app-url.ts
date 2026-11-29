import { buildReviewLink, MAX_BASE_URL_CHARS, NotificationError } from '@marketplace/domain'

const PROBE_ID = '00000000-0000-4000-8000-000000000000'

/**
 * Validates APP_URL ONCE (at worker start, when the registry is built). A bad value is treated as unset: one scrubbed warning that never
 * quotes the value, and messages are sent without the review link. Returns a provider so the value is not re-read per message.
 */
export function createAppUrlProvider(raw: string | undefined, warn: (line: string) => void): () => string | undefined {
  let value: string | undefined
  if (raw) {
    try {
      buildReviewLink(raw, PROBE_ID)
      value = raw
    } catch (error) {
      const why = error instanceof NotificationError ? error.message : 'invalid'
      warn(`worker: APP_URL ignored (${why.replace(/[^\x20-\x7e]/g, '').slice(0, 120).replace(raw, '[value]')}); notifications will be sent without a review link (max ${MAX_BASE_URL_CHARS} characters, http(s), no credentials, query or fragment)`)
    }
  }
  return () => value
}
