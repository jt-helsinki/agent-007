import { Logger } from 'graphile-worker'
import { scrubText } from '@marketplace/db'

/**
 * Graphile's logger, reduced to one scrubbed line per message. Its `meta` (which carries the job and its PAYLOAD) is never
 * printed, and messages pass through `scrubText` (URLs, tokens, long opaque strings masked) and are cut at 400 characters.
 * Stack traces Graphile appends are collapsed into the same line by the scrub, then cut.
 */
export function makeGraphileLogger(secrets: readonly string[], write: (line: string) => void = defaultWrite): Logger {
  return new Logger(() => (level, message) => {
    if (level === 'debug') return
    write(`worker: queue ${level}: ${scrubText(String(message), secrets, 400)}`)
  })
}

function defaultWrite(line: string): void {
  if (line.includes(' queue error:') || line.includes(' queue warning:')) console.error(line)
  else console.log(line)
}
