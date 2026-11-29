import { NonRetryableError } from '@marketplace/db'
import type { NotificationSender } from '../src/notifications/sender.ts'

export type SentMessage = { chatId: string; text: string; parseMode: string; messageId: string }
export type Script = 'ok' | 'transient' | 'blocked' | Error

/** In-memory NotificationSender: records every message and plays a script of outcomes (one per call; `ok` once the script is used up). */
export class FakeNotificationSender implements NotificationSender {
  readonly sent: SentMessage[] = []
  calls = 0
  private readonly script: Script[]
  constructor(script: Script[] = []) {
    this.script = script
  }
  async send(chatId: string, text: string, options: { parseMode: 'HTML' }): Promise<{ messageId: string }> {
    const step = this.script[this.calls++] ?? 'ok'
    if (step === 'transient') throw new Error('HTTP 502 Bad Gateway')
    if (step === 'blocked') throw new NonRetryableError('Forbidden: bot was blocked by the user')
    if (step instanceof Error) throw step
    const messageId = String(1000 + this.sent.length)
    this.sent.push({ chatId, text, parseMode: options.parseMode, messageId })
    return { messageId }
  }
}
