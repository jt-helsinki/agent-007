// The real NotificationSender (task C01): Bot API `sendMessage`. Fixed contract with the notification handler:
//  - 400 (bad request, "chat not found"), 403 (blocked, deactivated) -> NonRetryableError (retrying cannot help);
//  - 429 -> NotificationDeferredError(retry_after): the row stays pending, the claim is freed, no attempt is burnt;
//  - 401 (token rejected) -> retryable error AND one fixed alert line per process (the owner fixes the token; the job retries with backoff);
//  - 5xx, network, timeout -> a plain retryable Error.
// Thrown messages are fixed words: never the token, the URL, the chat id or the text.
import { NonRetryableError } from '@marketplace/db'
import { BotApi, BotApiError } from './api.ts'
import { NotificationDeferredError, type NotificationSender } from '../notifications/sender.ts'

/** Telegram accepts 1 to 4096 characters after entity parsing; longer text is refused before any request (the templates are far shorter). */
export const MAX_MESSAGE_CHARS = 4096
const SEND_TIMEOUT_MS = 15_000
const CHAT_ID = /^-?\d{1,20}$/

export type RealSenderOptions = {
  /** Called once per sender when Telegram rejects the token. */
  onUnauthorized?: () => void
  timeoutMs?: number
  /** Aborts an in-flight send (shutdown). */
  signal?: AbortSignal
}

export function createTelegramSender(api: BotApi, options: RealSenderOptions = {}): NotificationSender {
  let alerted = false
  return {
    async send(chatId, text, { parseMode }) {
      if (!CHAT_ID.test(chatId)) throw new NonRetryableError('invalid chat id')
      if (text.length === 0 || text.length > MAX_MESSAGE_CHARS) throw new NonRetryableError('message length is not sendable')
      try {
        const sent = await api.call<{ message_id?: unknown }>(
          'sendMessage',
          {
            chat_id: Number.isSafeInteger(Number(chatId)) ? Number(chatId) : chatId,
            text,
            parse_mode: parseMode,
            disable_web_page_preview: true,
            link_preview_options: { is_disabled: true },
          },
          { timeoutMs: options.timeoutMs ?? SEND_TIMEOUT_MS, signal: options.signal },
        )
        const id = sent?.message_id
        if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('Telegram answered without a message id')
        return { messageId: id }
      } catch (error) {
        if (!(error instanceof BotApiError)) throw error
        switch (error.code) {
          case 'bad_request':
          case 'forbidden':
          case 'not_found':
            throw new NonRetryableError(`telegram rejected the message (${error.reason === 'other' ? error.code : error.reason})`)
          case 'rate_limited':
            throw new NotificationDeferredError('telegram rate limit', error.retryAfterMs ?? 30_000)
          case 'unauthorized':
            if (!alerted) {
              alerted = true
              options.onUnauthorized?.()
            }
            throw new Error('telegram rejected the bot token (unauthorized)')
          default:
            throw new Error(`telegram send failed (${error.code})`)
        }
      }
    },
  }
}
