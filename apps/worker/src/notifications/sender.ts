import { NonRetryableError } from '@marketplace/db'

/**
 * What the worker needs from Telegram to deliver a notification. The real HTTP client is task C01 (the bot token, decision #14, is
 * server-only config of that client and never reaches this module, the templates or the notification row).
 *
 * Error contract: throw `NonRetryableError` when retrying cannot help (the chat blocked the bot, the chat was not found, the message was
 * rejected as invalid); throw `NotificationDeferredError` when nothing can be sent for now and the notification must wait (no sender
 * configured yet); throw anything else (network error, timeout, HTTP 429/5xx) and the job is retried with backoff. The thrown
 * message must not contain the token: it is scrubbed before storage and logging, but a sender should not put it there at all.
 */
export interface NotificationSender {
  /** Sends one text message and returns Telegram's message id (a number, or its decimal string). */
  send(chatId: string, text: string, options: { parseMode: 'HTML' }): Promise<{ messageId: number | string }>
}

/** The notification must wait: the handler keeps the row `pending`, releases the claim and queues a follow-up `retryAfterMs` later. */
export class NotificationDeferredError extends Error {
  readonly retryAfterMs: number
  constructor(message: string, retryAfterMs: number) {
    super(message)
    this.name = 'NotificationDeferredError'
    this.retryAfterMs = retryAfterMs
  }
}

export const UNCONFIGURED_RETRY_MS = 60 * 60 * 1000

/** The sender used until C01 provides the real one: sends are deferred an hour at a time and rows stay `pending`, so no event is lost. */
export const unconfiguredSender: NotificationSender = {
  async send() {
    throw new NotificationDeferredError('no Telegram sender is configured (task C01)', UNCONFIGURED_RETRY_MS)
  },
}

export { NonRetryableError }
