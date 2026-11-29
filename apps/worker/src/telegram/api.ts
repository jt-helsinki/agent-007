// Minimal Telegram Bot API transport (task C01): JSON POST to `<base>/bot<token>/<method>` with global fetch (undici), no dependency.
// The bot token is part of the URL, so EVERY failure leaves this module as a `BotApiError` whose message is a fixed code: the URL, the
// token, the request body and Telegram's description never travel in an error, a log line or a property. Callers map the code.
// Redirects are refused (`redirect: 'error'`), the base is fixed by configuration (never by a response), timeouts are explicit.
import { setTimeout as sleepFor } from 'node:timers/promises'

export type BotApiErrorCode =
  | 'network' // connection, DNS, TLS, reset
  | 'timeout' // our deadline passed
  | 'aborted' // the caller's signal fired (shutdown)
  | 'rate_limited' // 429
  | 'server_error' // 5xx, a redirect, an unexpected status
  | 'invalid_response' // 200 but not the documented envelope
  | 'response_too_large' // the body exceeded the call's byte cap (NOT a network fault: the caller shrinks its request)
  | 'unauthorized' // 401: the token is wrong or revoked
  | 'forbidden' // 403: for example the user blocked the bot
  | 'conflict' // 409: another getUpdates consumer or a webhook
  | 'not_found' // 404
  | 'bad_request' // other 4xx, notably 400

/** A fixed, token-free classification of Telegram's `description` for the few cases callers must tell apart. */
export type BotApiReason = 'chat_not_found' | 'blocked' | 'deactivated' | 'file_too_big' | 'file_not_found' | 'message_too_long' | 'other'

export class BotApiError extends Error {
  readonly code: BotApiErrorCode
  readonly status: number | undefined
  readonly reason: BotApiReason
  /** Telegram's `parameters.retry_after` for a 429 (and sometimes 5xx), in ms. */
  readonly retryAfterMs: number | undefined
  constructor(code: BotApiErrorCode, extra: { status?: number; reason?: BotApiReason; retryAfterMs?: number } = {}) {
    super(code) // the message is the code only: nothing else can leak
    this.name = 'BotApiError'
    this.code = code
    this.status = extra.status
    this.reason = extra.reason ?? 'other'
    this.retryAfterMs = extra.retryAfterMs
  }
}

export type BotApiConfig = { token: string; apiBase: string }

export function reasonOf(description: unknown): BotApiReason {
  if (typeof description !== 'string') return 'other'
  const d = description.toLowerCase()
  if (d.includes('chat not found')) return 'chat_not_found'
  if (d.includes('bot was blocked')) return 'blocked'
  if (d.includes('user is deactivated') || d.includes('bot was kicked') || d.includes('chat_write_forbidden')) return 'deactivated'
  if (d.includes('file is too big')) return 'file_too_big'
  if (d.includes('message is too long')) return 'message_too_long'
  if (d.includes('wrong file_id') || d.includes('invalid file') || d.includes('file not found')) return 'file_not_found'
  return 'other'
}

/** Seconds from Telegram to ms: at least 1 s, at most one hour (a hostile or buggy value cannot park work for days). */
export function retryAfterMs(seconds: unknown): number | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return undefined
  return Math.min(60 * 60_000, Math.max(1000, Math.ceil(seconds * 1000)))
}

export function statusToCode(status: number): BotApiErrorCode {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'server_error'
  if (status >= 400) return 'bad_request'
  return 'server_error' // 1xx/3xx (a redirect with redirect:'error' never gets here) and anything unexpected
}

/**
 * Turns whatever fetch threw into a BotApiError WITHOUT keeping the original (its message and `cause` can quote the URL).
 * `timedOut` says our own deadline fired; `callerAborted` says the caller's signal did.
 */
export function wrapFetchError(timedOut: boolean, callerAborted: boolean): BotApiError {
  if (callerAborted) return new BotApiError('aborted')
  if (timedOut) return new BotApiError('timeout')
  return new BotApiError('network')
}

export class BotApi {
  private readonly token: string
  private readonly base: string
  constructor(config: BotApiConfig) {
    this.token = config.token
    this.base = config.apiBase.replace(/\/+$/, '')
  }

  /** `<base>/bot<token>/<method>`. Never printed; only fetch sees it. */
  methodUrl(method: string): string {
    return `${this.base}/bot${this.token}/${method}`
  }

  /** `<base>/file/bot<token>/<filePath>` (caller validates `filePath`). */
  fileUrl(filePath: string): string {
    return `${this.base}/file/bot${this.token}/${filePath}`
  }

  /** Calls one method and returns `result`. Throws only `BotApiError`. `timeoutMs` bounds the whole call (headers and body). */
  async call<T>(method: string, body: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs: number; maxBytes?: number }): Promise<T> {
    const deadline = AbortSignal.timeout(options.timeoutMs)
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
    let response: Response
    let text: string
    try {
      response = await fetch(this.methodUrl(method), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal,
      })
      text = await readLimited(response, options.maxBytes ?? 1024 * 1024)
    } catch (error) {
      if (error instanceof BodyTooLarge) throw new BotApiError('response_too_large')
      throw wrapFetchError(deadline.aborted, options.signal?.aborted === true)
    }
    let envelope: { ok?: unknown; result?: unknown; description?: unknown; parameters?: { retry_after?: unknown } } | undefined
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed && typeof parsed === 'object') envelope = parsed as typeof envelope
    } catch {
      // not JSON: classified by status below
    }
    if (response.ok && envelope?.ok === true && 'result' in envelope) return envelope.result as T
    if (response.ok) throw new BotApiError('invalid_response', { status: response.status })
    throw new BotApiError(statusToCode(response.status), {
      status: response.status,
      reason: reasonOf(envelope?.description),
      retryAfterMs: retryAfterMs(envelope?.parameters?.retry_after),
    })
  }
}

class BodyTooLarge extends Error {}

/** Reads at most `max` bytes of a body as text (a hostile server cannot make us buffer more); throws when it is longer. */
async function readLimited(response: Response, max: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > max) {
        reader.cancel().catch(() => undefined)
        throw new BodyTooLarge()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Sleep that ends early (without throwing) when the signal aborts. */
export async function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await sleepFor(ms, undefined, { signal })
  } catch {
    // aborted: the caller checks the signal
  }
}
