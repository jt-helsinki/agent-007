import {
  claimNotificationAttempt, deferNotificationSend, getNotification, markNotificationSent, markNotificationSuppressed, NonRetryableError, readNotificationAccountName, readNotificationExportExists, readNotificationProduct,
  readNotificationSettings, recordNotificationFailure, releaseNotificationClaim, scrubText, type DbOrTx, type NotificationRecord,
} from '@marketplace/db'
import { NOTIFICATION_KINDS, NotificationError, parseNotificationParams, renderNotification, type NotificationKind } from '@marketplace/domain'
import type { TaskHandler } from '../tasks/types.ts'
import { NotificationDeferredError, type NotificationSender } from './sender.ts'

export type NotificationsSendDeps = {
  sender: NotificationSender
  /** The validated public base URL of the web app for the review link (see `createAppUrlProvider`). */
  appUrl: () => string | undefined
  /** Test seams (defaults are the real database functions). */
  claim?: (db: DbOrTx, workspaceId: string, notificationId: string) => Promise<NotificationRecord | undefined>
  markSent?: (db: DbOrTx, workspaceId: string, notificationId: string, messageId: string) => Promise<boolean>
  /** Pause between retries of the sent-state write. */
  writeRetryMs?: number
}

const WRITE_TRIES = 3
const MAX_MESSAGE_ID_CHARS = 64

/**
 * `notifications.send`: delivers one stored notification. Idempotent (delivery is at-least-once):
 *  - a row that is not `pending` (sent, failed or suppressed) is a no-op, so a redelivered job never sends twice;
 *  - the claim is exclusive (a lease on the row): two concurrent deliveries cannot both send;
 *  - the Telegram message id is recorded (pending -> sent) BEFORE the job is acknowledged. The one residual window is a crash after
 *    Telegram accepted the message and before that write: after the lease expires the redelivery sends it again (Telegram offers no
 *    idempotency key).
 * Once the sender has returned the notification is NEVER marked failed: only the write of the message id is retried.
 * Permanent problems (bad params, unknown kind, missing product) are NonRetryableError before any send. Suppression (owner setting off
 * or no recipient) is decided at send time. The chat id, title and rendered text are never logged or stored; errors are scrubbed.
 */
export function createNotificationsSend(deps: NotificationsSendDeps): TaskHandler<'notifications.send'> {
  const claim = deps.claim ?? claimNotificationAttempt
  const markSent = deps.markSent ?? markNotificationSent
  return async ({ workspaceId, notificationId }, context) => {
    const { db } = context
    const existing = await getNotification(db, workspaceId, notificationId)
    if (!existing) throw new NonRetryableError('notification not found')
    if (existing.deliveryState !== 'pending') {
      context.log(`notification ${notificationId} already ${existing.deliveryState}, nothing to do`)
      return
    }

    const prefs = await readNotificationSettings(db, workspaceId)
    if (!prefs.enabled || !prefs.chatId) {
      await markNotificationSuppressed(db, workspaceId, notificationId, 'disabled or not configured')
      context.log(`notification ${notificationId} suppressed`)
      return
    }
    const chatId = prefs.chatId

    const claimed = await claim(db, workspaceId, notificationId)
    if (!claimed) {
      // Finished by another delivery, or leased by one that is running (or crashed): never send from here.
      const now = await getNotification(db, workspaceId, notificationId)
      if (!now || now.deliveryState !== 'pending') return
      throw new Error('notification is being delivered by another attempt')
    }

    let messageId: string
    try {
      if (!(NOTIFICATION_KINDS as readonly string[]).includes(claimed.kind)) throw new NonRetryableError('unknown notification kind')
      const kind = claimed.kind as NotificationKind
      let text: string
      let parseMode: 'HTML'
      try {
        const params = parseNotificationParams(kind, claimed.params)
        // `needs_title` has no product (the submission has none yet) and echoes nothing from the caption.
        const product = params.productId ? await readNotificationProduct(db, workspaceId, params.productId) : undefined
        if (params.productId && !product) throw new NonRetryableError('product not found')
        // `sync_stale` (S06) is about an account: its name is read now (like a title) and rendered through the same escaping.
        const accountName = params.accountId ? await readNotificationAccountName(db, workspaceId, params.accountId) : undefined
        if (params.accountId && accountName === undefined) throw new NonRetryableError('account not found')
        // `report_ready` (RPT04) is about an export: it must exist in this workspace; nothing from it is rendered.
        if (params.exportId && !(await readNotificationExportExists(db, workspaceId, params.exportId))) throw new NonRetryableError('export not found')
        ;({ text, parseMode } = renderNotification(kind, params, { title: accountName ?? product?.title ?? '', sku: product?.sku ?? '', status: product?.status, baseUrl: deps.appUrl() }))
      } catch (error) {
        if (error instanceof NotificationError) throw new NonRetryableError(`notification cannot be rendered (${error.code})`)
        throw error
      }
      if (context.abortSignal.aborted) throw new Error('worker is shutting down, not sending')
      const sent = await deps.sender.send(chatId, text, { parseMode })
      messageId = String(sent.messageId).slice(0, MAX_MESSAGE_ID_CHARS)
    } catch (error) {
      if (error instanceof NotificationDeferredError) {
        // Nothing can be sent yet (no sender): keep the row pending, free the claim and look again later under the same job key.
        await releaseNotificationClaim(db, workspaceId, notificationId, scrubText(error.message, [chatId], 100))
        await deferNotificationSend(db, workspaceId, notificationId, claimed.dedupKey ?? notificationId, new Date(Date.now() + error.retryAfterMs))
        context.log(`notification ${notificationId} deferred`)
        return
      }
      const final = error instanceof NonRetryableError || context.attempt >= context.maxAttempts
      await recordNotificationFailure(db, workspaceId, notificationId, error, final, [chatId])
      const message = scrubText(error instanceof Error ? error.message : 'send failed', [chatId])
      context.log(`notification ${notificationId} attempt ${context.attempt} failed${final ? ' (final)' : ''}: ${message}`)
      // Rethrow a copy whose message has the chat id (and any token-like text) removed: the worker wrapper logs and stores what is thrown.
      const safe = error instanceof NonRetryableError ? new NonRetryableError(message) : new Error(message)
      if (!(error instanceof NonRetryableError) && error instanceof Error) safe.name = /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(error.name) ? error.name : 'Error'
      throw safe
    }

    // The sender has returned: the message exists. From here on the row is never marked failed; only the write is retried.
    let lastWriteError: unknown
    for (let i = 0; i < WRITE_TRIES; i++) {
      try {
        const recorded = await markSent(db, workspaceId, notificationId, messageId)
        context.log(recorded ? `notification ${notificationId} sent` : `notification ${notificationId} was already finished by another delivery`)
        return
      } catch (error) {
        lastWriteError = error
        if (i < WRITE_TRIES - 1 && (deps.writeRetryMs ?? 200) > 0) await new Promise((resolve) => setTimeout(resolve, deps.writeRetryMs ?? 200))
      }
    }
    context.log(`notification ${notificationId} WAS SENT but recording it failed: ${scrubText(lastWriteError instanceof Error ? lastWriteError.message : 'write failed', [chatId])}`)
    // Retry the job: the row stays pending and leased, so the redelivery cannot send again while the lease lasts.
    throw new Error('message sent but the sent state could not be recorded')
  }
}
