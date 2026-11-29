// The seam between the media pipeline and Telegram's Bot API file download (task C03). This file holds the interface and the contract;
// the real HTTP client is `real-file-client.ts` (task C01), which implements every MUST below (tests: apps/worker/test/telegram-file-client.test.ts).
//
// CONTRACT FOR THE REAL CLIENT (C01). Every item is a MUST:
//   1. Never put the bot token, the download URL, the `file_path` or a Telegram file id in an error message, a log line, a metric or a
//      thrown value. `TelegramFileError` messages are the code only; wrap every library error (fetch, undici) into it.
//   2. Validate `file_path` from the `getFile` response before building the URL: only `[A-Za-z0-9_./-]`, no `..`, no leading `/`, no
//      scheme, length-limited. Build the URL from the FIXED api host (https://api.telegram.org) and never from a value the response
//      supplies (no SSRF through a crafted path or host).
//   3. Request with `redirect: 'error'` (a redirect is `server_error`, never followed) and only https to the fixed host.
//   4. Enforce `maxBytes` itself: refuse a larger `file_size`/`Content-Length` before reading (`too_large`) and stop reading as soon as
//      more than `maxBytes` arrive (destroy the stream, `too_large`). The worker checks again; the client must not rely on that.
//   5. Honour `signal` for the WHOLE operation (getFile call and body stream). The worker passes an overall deadline (90 s default) and
//      also enforces an idle timeout; a client that ignores the signal still cannot hang the job, but must not leak the socket.
//   6. Classify: HTTP 429 (set `retryAfterMs` from `retry_after`), 5xx, timeouts, connection resets and DNS errors are retryable
//      (`rate_limited`, `server_error`, `timeout`, `network`); 400 "file is too big", 404, 403 and an expired or unknown file id are not
//      (`too_large`, `not_found`, `forbidden`).
//   7. Return a byte stream of the body only; set `size` from the declared length or null. Do not buffer the whole file.
//   8. Do not retry internally (the queue owns retry and backoff) and keep no per-file state.
import type { Readable } from 'node:stream'

/** `unauthorized` (C01): Telegram answered 401 or 403 to a file call: the bot token is wrong or revoked. Permanent for the file and ALERT-WORTHY (the client logs a fixed line once per process). */
export type TelegramFileErrorCode = 'network' | 'timeout' | 'rate_limited' | 'server_error' | 'not_found' | 'forbidden' | 'unauthorized' | 'too_large'

/** What a client throws. `retryable` decides between "try again with backoff" and "fail the file for good". */
export class TelegramFileError extends Error {
  readonly code: TelegramFileErrorCode
  readonly retryable: boolean
  /** Telegram's `retry_after` for a rate limit, in milliseconds; the worker schedules the follow-up then (at most one hour). */
  readonly retryAfterMs: number | undefined
  constructor(code: TelegramFileErrorCode, options: { retryable?: boolean; retryAfterMs?: number } = {}) {
    super(code) // the message is the code only: nothing else can leak
    this.name = 'TelegramFileError'
    this.code = code
    this.retryable = options.retryable ?? (code === 'network' || code === 'timeout' || code === 'rate_limited' || code === 'server_error')
    this.retryAfterMs = options.retryAfterMs
  }
}

export type TelegramFile = {
  /** Size in bytes as Telegram declares it, or null when it does not say (checked again while streaming). */
  size: number | null
  /** The file bytes. The caller reads it to the end or destroys it. */
  stream: Readable
}

export interface TelegramFileClient {
  /** Resolves the file id and opens its byte stream. Throws `TelegramFileError`. See the contract above. */
  getFile(fileId: string, options: { signal?: AbortSignal; maxBytes: number }): Promise<TelegramFile>
  /** `false` only for the placeholder used when no bot token is configured; the download job then waits instead of failing. */
  readonly configured?: boolean
}

/** Used while TELEGRAM_BOT_TOKEN is not set. The download handler recognises it (`configured: false`) and reschedules itself without burning attempts. */
export const unconfiguredTelegramFileClient: TelegramFileClient = {
  configured: false,
  getFile() {
    return Promise.reject(new Error('telegram file client is not configured'))
  },
}
