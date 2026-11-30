// Errors that reach logs, `job_records.last_error` or Graphile's own `last_error` are reduced to the error name and a short,
// scrubbed message. Never the stack, never a payload, never a connection string.

const MAX_MESSAGE = 200

const SCRUBBERS: Array<[RegExp, string]> = [
  [/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[url]'], // connection strings and URLs (they can carry credentials)
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [/\b(password|passwd|secret|token|api[-_]?key|authorization|cookie|credential)s?\b\s*[:=]\s*\S+/gi, '$1=[redacted]'],
  [/(?:bot)?\d{6,}:[A-Za-z0-9_-]{30,}/g, '[redacted]'], // Telegram bot tokens (<digits>:<35 characters>), also `/bot<token>/method` paths and tokens inside a larger string (no leading \b: `bot` and the digits are both word characters)
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '[redacted]'], // long opaque strings (keys, tokens, blobs)
]

/** One scrubbed line: literal `extraSecrets` removed, URLs, bearer tokens, `password=...` pairs and long opaque strings masked, truncated. */
// Stryker disable next-line ArrayDeclaration: the default list of extra secrets: a placeholder entry never occurs in a message
export function scrubText(text: string, extraSecrets: readonly string[] = [], max: number = MAX_MESSAGE): string {
  let message = text
  for (const secret of extraSecrets) if (secret.length >= 4) message = message.replaceAll(secret, '[redacted]')
  for (const [pattern, replacement] of SCRUBBERS) message = message.replace(pattern, replacement)
  message = message.replace(/\s+/g, ' ').trim()
  return message.length > max ? `${message.slice(0, max - 1)}…` : message
}

/** `Name: short message`, single line, scrubbed, at most 200 characters. `extraSecrets` are literal strings to remove first. */
// Stryker disable next-line ArrayDeclaration: the default list of extra secrets: a placeholder entry never occurs in a message
export function describeError(error: unknown, extraSecrets: readonly string[] = []): string {
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(error.name) ? error.name : 'Error'
  const message = scrubText(error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error', extraSecrets)
  return message ? `${name}: ${message}` : name
}
