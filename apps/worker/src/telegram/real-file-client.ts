// The real Telegram file client (task C01): Bot API `getFile`, then the download from `<base>/file/bot<token>/<file_path>`.
// Implements every MUST of the contract in file-client.ts:
//  1. every failure is a `TelegramFileError` (message = code); the original error, URL, token, file_path and file id are never kept;
//  2. `file_path` from the response is validated (`validateFilePath`) before the URL is built, and the URL is built from the configured base only;
//  3. `redirect: 'error'`, https only (the base is validated at configuration; http only for loopback in tests);
//  4. `maxBytes` is enforced on the declared size, on Content-Length and while streaming; Telegram's own 20 MB Bot API cap is `too_large` (permanent);
//  5. the caller's `signal`, an overall deadline, a connect (time to headers) timeout and an idle timeout bound the whole operation;
//  6. 400 "file is too big" -> too_large; 400/404 unknown file -> not_found; 401/403 -> unauthorized (alert once); 429 -> rate_limited with retryAfterMs;
//     5xx, a redirect, network and timeouts -> retryable;
//  7. returns a byte stream, never buffers the file; 8. no internal retry, no per-file state.
import { Readable } from 'node:stream'
import { BotApi, BotApiError, retryAfterMs, statusToCode } from './api.ts'
import { TelegramFileError, type TelegramFile, type TelegramFileClient, type TelegramFileErrorCode } from './file-client.ts'

/** The Bot API refuses to serve files above 20 MB. */
export const BOT_API_DOWNLOAD_LIMIT = 20 * 1024 * 1024
const MAX_PATH_CHARS = 256

export type FileClientTimeouts = {
  /** `getFile` call, and the time from the download request to its response headers. */
  connectMs: number
  /** Longest silence between two body chunks. */
  idleMs: number
  /** The whole operation, whatever the caller's signal does. */
  deadlineMs: number
}
export const DEFAULT_FILE_CLIENT_TIMEOUTS: FileClientTimeouts = { connectMs: 15_000, idleMs: 30_000, deadlineMs: 120_000 }

/** `file_path` is `[A-Za-z0-9_./-]`, at most 256 characters, relative, no `..` segment, no scheme, no `//`, no control characters. */
export function validateFilePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_CHARS) return null
  if (!/^[A-Za-z0-9_./-]+$/.test(value)) return null // also excludes control characters, spaces, `:`, `?`, `#`, `\`, `%`, `@`
  if (value.startsWith('/') || value.includes('//')) return null
  if (value.split('/').some((segment) => segment === '..' || segment === '.' || segment === '')) return null
  return value
}

export type RealFileClientOptions = {
  timeouts?: Partial<FileClientTimeouts>
  /** Called once per client when Telegram rejects the token (401/403 on a file call); the default does nothing. */
  onUnauthorized?: () => void
}

export function createTelegramFileClient(api: BotApi, options: RealFileClientOptions = {}): TelegramFileClient {
  const timeouts = { ...DEFAULT_FILE_CLIENT_TIMEOUTS, ...options.timeouts }
  let alerted = false
  const unauthorized = (): TelegramFileError => {
    if (!alerted) {
      alerted = true
      options.onUnauthorized?.()
    }
    return new TelegramFileError('unauthorized')
  }
  const fromApi = (error: BotApiError): TelegramFileError => {
    switch (error.code) {
      case 'unauthorized':
      case 'forbidden':
        return unauthorized()
      case 'not_found':
        return new TelegramFileError('not_found')
      case 'bad_request':
        return new TelegramFileError(error.reason === 'file_too_big' ? 'too_large' : 'not_found')
      case 'rate_limited':
        return new TelegramFileError('rate_limited', { retryAfterMs: error.retryAfterMs })
      case 'aborted':
      case 'timeout':
        return new TelegramFileError('timeout')
      case 'network':
        return new TelegramFileError('network')
      default:
        return new TelegramFileError('server_error') // 5xx, 409, invalid_response, anything unexpected
    }
  }

  return {
    async getFile(fileId, { signal, maxBytes }): Promise<TelegramFile> {
      const limit = Math.min(maxBytes, BOT_API_DOWNLOAD_LIMIT)
      const overall = new AbortController()
      const deadline = setTimeout(() => overall.abort(), timeouts.deadlineMs)
      const combined = signal ? AbortSignal.any([signal, overall.signal]) : overall.signal
      const finish = () => clearTimeout(deadline)
      try {
        let info: { file_path?: unknown; file_size?: unknown }
        try {
          info = await api.call<{ file_path?: unknown; file_size?: unknown }>('getFile', { file_id: fileId }, { signal: combined, timeoutMs: timeouts.connectMs })
        } catch (error) {
          throw error instanceof BotApiError ? fromApi(error) : new TelegramFileError('network')
        }
        const filePath = validateFilePath(info?.file_path)
        if (!filePath) throw new TelegramFileError('not_found') // missing or malformed path: the file cannot be fetched; never echoed
        const declared = typeof info.file_size === 'number' && Number.isSafeInteger(info.file_size) && info.file_size >= 0 ? info.file_size : null
        if (declared !== null && declared > limit) throw new TelegramFileError('too_large')

        const controller = new AbortController()
        const onAbort = () => controller.abort()
        combined.addEventListener('abort', onAbort, { once: true })
        const connectTimer = setTimeout(() => controller.abort(), timeouts.connectMs)
        let response: Response
        try {
          response = await fetch(api.fileUrl(filePath), { method: 'GET', redirect: 'error', signal: controller.signal })
        } catch {
          // a redirect, DNS/TLS/connect failure, or one of our timeouts: nothing of the original is kept
          throw new TelegramFileError(combined.aborted || controller.signal.aborted ? 'timeout' : 'network')
        } finally {
          clearTimeout(connectTimer)
        }
        if (!response.ok) {
          response.body?.cancel().catch(() => undefined)
          const status = response.status
          if (status === 400 || status === 404) throw new TelegramFileError('not_found')
          if (status === 401 || status === 403) throw unauthorized()
          if (status === 429) throw new TelegramFileError('rate_limited', { retryAfterMs: retryAfterMs(Number(response.headers.get('retry-after'))) })
          throw new TelegramFileError(statusToCode(status) === 'server_error' ? 'server_error' : 'not_found')
        }
        const lengthHeader = response.headers.get('content-length')
        const length = lengthHeader !== null && /^\d{1,15}$/.test(lengthHeader) ? Number(lengthHeader) : null
        if (length !== null && length > limit) {
          response.body?.cancel().catch(() => undefined)
          throw new TelegramFileError('too_large')
        }
        if (!response.body) throw new TelegramFileError('server_error')
        const body = response.body
        const size = length ?? declared
        const idleMs = timeouts.idleMs

        async function* bytes(): AsyncGenerator<Buffer> {
          const reader = body.getReader()
          let total = 0
          try {
            for (;;) {
              let idle: NodeJS.Timeout | undefined
              const stalled = new Promise<never>((_, reject) => {
                idle = setTimeout(() => reject(new TelegramFileError('timeout')), idleMs)
              })
              stalled.catch(() => undefined)
              let step: ReadableStreamReadResult<Uint8Array>
              try {
                step = await Promise.race([reader.read(), stalled])
              } catch (error) {
                throw error instanceof TelegramFileError ? error : new TelegramFileError(combined.aborted ? 'timeout' : 'network')
              } finally {
                clearTimeout(idle)
              }
              if (step.done) return
              total += step.value.byteLength
              if (total > limit) throw new TelegramFileError('too_large')
              yield Buffer.from(step.value.buffer, step.value.byteOffset, step.value.byteLength)
            }
          } finally {
            await reader.cancel().catch(() => undefined)
          }
        }
        const stream = Readable.from(bytes(), { objectMode: false })
        // Whatever way the stream ends (done, error, destroyed unread): release the socket and the deadline timer.
        stream.once('close', () => {
          combined.removeEventListener('abort', onAbort)
          controller.abort()
          finish()
        })
        return { size, stream }
      } catch (error) {
        finish()
        throw error instanceof TelegramFileError ? error : new TelegramFileError('network' satisfies TelegramFileErrorCode)
      }
    },
  }
}
