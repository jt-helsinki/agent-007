/** An expected, client-safe failure with a stable code (the HTTP status is set by the caller). */
export class PublicError extends Error {
  /** HTTP status to answer with, when the thrower knows it (see `statusOf` in fn-errors.ts for the product error codes). */
  readonly status: number | undefined
  constructor(code: string, status?: number) {
    super(code)
    this.name = 'PublicError'
    this.status = status
  }
}

/** The only message an unexpected failure ever shows the client. */
export const INTERNAL_ERROR = 'internal_error'

/**
 * Maps any unexpected error to a generic Error('internal_error') and logs one redacted line: the error name and a short
 * code only (never the message, which may hold SQL, parameters, emails or secrets). PublicError passes through.
 */
export function toPublicError(label: string, error: unknown, log: (line: string) => void = console.error): Error {
  if (error instanceof PublicError) return error
  const name = error instanceof Error && /^\w{1,60}$/.test(error.name) ? error.name : 'Error'
  const rawCode = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  const code = typeof rawCode === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(rawCode) ? rawCode : 'unknown'
  log(`[server] ${label} failed: ${INTERNAL_ERROR} name=${name} code=${code}`)
  return new Error(INTERNAL_ERROR)
}
