import { and, eq, sql } from 'drizzle-orm'
import { notificationDedupKey, parseNotificationParams, type NotificationKind, type NotificationParams } from '@marketplace/domain'
import type { Db, DbOrTx, Tx } from './client.ts'
import { enqueueJob } from './jobs/enqueue.ts'
import { describeError } from './jobs/redact.ts'
import { notifications, settings } from './schema/operations.ts'
import { products } from './schema/catalog.ts'
import { marketplaceAccounts } from './schema/marketplace.ts'
import { reportExports, telegramSubmissions } from './schema/index.ts'

// Notification persistence (task C06). The `notifications` row is the delivery state of ONE logical event on ONE channel:
//
//   pending --(sent)--> sent            terminal: the Telegram message id is recorded; a redelivered job sees `sent` and does nothing
//   pending --(owner setting off / no recipient)--> suppressed     terminal, reason in last_error
//   pending --(non-retryable error, or the last retry failed)--> failed     terminal, scrubbed reason in last_error
//   pending --(transient error)--> pending (attempts + 1, last_error set), the queue retries with backoff
//
// What is stored: kind, severity, ids and counts (`params`), the dedup key, delivery state. NEVER a rendered message, a product title,
// a chat id or a token: those are read or rendered at send time. `title` (NOT NULL in the table) holds the template id (the kind).

export const TELEGRAM_CHANNEL = 'telegram'
/** Settings key (open vocabulary): `{ "enabled": boolean, "chatId": "<numeric chat id>" }`. */
export const NOTIFICATION_SETTINGS_KEY = 'notifications.telegram'

export class NotificationStoreError extends Error {
  readonly code: 'product_not_found' | 'submission_not_found' | 'account_not_found' | 'export_not_found' | 'not_found'
  constructor(code: NotificationStoreError['code'], message: string) {
    super(message)
    this.name = 'NotificationStoreError'
    this.code = code
  }
}

export type EnqueueNotificationInput = {
  workspaceId: string
  kind: NotificationKind
  params: NotificationParams
  severity?: 'info' | 'warning' | 'critical'
  correlationId?: string
}
/**
 * THE one way to tell the seller a photo was held back (intake and download job both call it): `late_needs_confirmation`, one per
 * SUBMISSION (dedup key `late_needs_confirmation:<submissionId>`), for `late_needs_confirmation` and `product_closed` alike. Ids only.
 */
export const notifyHeldBack = (tx: Tx, workspaceId: string, submissionId: string, productId: string) =>
  enqueueNotification(tx, { workspaceId, kind: 'late_needs_confirmation', params: { productId, submissionId }, severity: 'warning', correlationId: submissionId })

export type EnqueuedNotification = { notificationId: string; dedupKey: string; created: boolean }

/**
 * Records a notification and queues its send, in the CALLER'S transaction (rollback leaves neither; commit makes both visible).
 * Idempotent per logical event: the dedup key (kind + subject + revision, see `notificationDedupKey`) is unique per workspace and
 * channel, so a second enqueue of the same event inserts nothing, queues nothing and returns the existing row with `created: false`.
 * The subject product must belong to the workspace.
 */
export async function enqueueNotification(tx: Tx, input: EnqueueNotificationInput): Promise<EnqueuedNotification> {
  const params = parseNotificationParams(input.kind, input.params)
  const dedupKey = notificationDedupKey(input.kind, params)
  // The subject must belong to the workspace (a notification never points at another workspace's row).
  let entityType = 'product'
  let entityId: string
  if (input.kind === 'sync_stale') {
    const [account] = await tx.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, params.accountId!), eq(marketplaceAccounts.workspaceId, input.workspaceId)))
    if (!account) throw new NotificationStoreError('account_not_found', 'the account does not exist in this workspace')
    entityType = 'marketplace_account'
    entityId = account.id
  } else if (input.kind === 'report_ready') {
    const [created] = await tx.select({ id: reportExports.id }).from(reportExports).where(and(eq(reportExports.id, params.exportId!), eq(reportExports.workspaceId, input.workspaceId)))
    if (!created) throw new NotificationStoreError('export_not_found', 'the export does not exist in this workspace')
    entityType = 'report_export'
    entityId = created.id
  } else if (input.kind === 'needs_title') {
    const [submission] = await tx.select({ id: telegramSubmissions.id }).from(telegramSubmissions).where(and(eq(telegramSubmissions.id, params.submissionId!), eq(telegramSubmissions.workspaceId, input.workspaceId)))
    if (!submission) throw new NotificationStoreError('submission_not_found', 'the submission does not exist in this workspace')
    entityType = 'telegram_submission'
    entityId = submission.id
  } else {
    const [product] = await tx.select({ id: products.id }).from(products).where(and(eq(products.id, params.productId!), eq(products.workspaceId, input.workspaceId)))
    if (!product) throw new NotificationStoreError('product_not_found', 'the product does not exist in this workspace')
    entityId = product.id
    if (input.kind === 'late_needs_confirmation') {
      const [submission] = await tx.select({ id: telegramSubmissions.id }).from(telegramSubmissions).where(and(eq(telegramSubmissions.id, params.submissionId!), eq(telegramSubmissions.workspaceId, input.workspaceId)))
      if (!submission) throw new NotificationStoreError('submission_not_found', 'the submission does not exist in this workspace')
    }
  }

  const [created] = await tx
    .insert(notifications)
    .values({
      workspaceId: input.workspaceId,
      kind: input.kind,
      severity: input.severity ?? 'info',
      title: input.kind,
      dedupKey,
      entityType,
      entityId,
      channel: TELEGRAM_CHANNEL,
      params,
    })
    .onConflictDoNothing()
    .returning({ id: notifications.id })
  if (!created) {
    const [existing] = await tx
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.workspaceId, input.workspaceId), eq(notifications.channel, TELEGRAM_CHANNEL), eq(notifications.dedupKey, dedupKey)))
    // Stryker disable next-line ConditionalExpression,StringLiteral: unreachable: the insert only conflicts with a row that exists, and rows are never deleted
    if (!existing) throw new NotificationStoreError('not_found', 'the notification vanished during enqueue')
    return { notificationId: existing.id, dedupKey, created: false }
  }
  await enqueueJob(tx, {
    workspaceId: input.workspaceId,
    task: 'notifications.send',
    payload: { workspaceId: input.workspaceId, notificationId: created.id },
    jobKey: dedupKey,
    // A critical notification (task S02: a conflicting order) overtakes the normal and low jobs in the queue.
    ...(input.severity === 'critical' ? { priority: 'critical' as const } : {}),
    entity: { type: 'notification', id: created.id },
    ...(input.correlationId ? { correlationId: input.correlationId } : {}),
  })
  return { notificationId: created.id, dedupKey, created: true }
}

export type NotificationRecord = {
  id: string
  workspaceId: string
  kind: string
  dedupKey: string | null
  deliveryState: string
  attempts: number
  params: unknown
  externalMessageId: string | null
  lastError: string | null
  deliveredAt: Date | null
}

const recordColumns = {
  id: notifications.id,
  workspaceId: notifications.workspaceId,
  kind: notifications.kind,
  dedupKey: notifications.dedupKey,
  deliveryState: notifications.deliveryState,
  attempts: notifications.attempts,
  params: notifications.params,
  externalMessageId: notifications.externalMessageId,
  lastError: notifications.lastError,
  deliveredAt: notifications.deliveredAt,
}

/** Workspace-scoped read: a notification id from another workspace is simply not found. */
export async function getNotification(db: DbOrTx, workspaceId: string, notificationId: string): Promise<NotificationRecord | undefined> {
  const [row] = await db.select(recordColumns).from(notifications).where(and(eq(notifications.id, notificationId), eq(notifications.workspaceId, workspaceId)))
  return row
}

/** How long one claim excludes another (a crashed worker's claim expires after this; the queue then retries). */
export const CLAIM_LEASE_MS = 120_000

/**
 * Exclusively claims one send attempt: counts it and stamps `claimed_at`. Only a `pending` row WITHOUT a live lease is claimed, so two
 * concurrent deliveries cannot both send. Returns the updated row, or undefined (terminal, or leased by another delivery).
 */
export async function claimNotificationAttempt(db: DbOrTx, workspaceId: string, notificationId: string, leaseMs: number = CLAIM_LEASE_MS): Promise<NotificationRecord | undefined> {
  const [row] = await db
    .update(notifications)
    .set({ attempts: sql`${notifications.attempts} + 1`, claimedAt: sql`now()` })
    .where(
      and(
        eq(notifications.id, notificationId),
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.deliveryState, 'pending'),
        sql`(${notifications.claimedAt} is null or ${notifications.claimedAt} < now() - make_interval(secs => ${leaseMs / 1000}))`,
      ),
    )
    .returning(recordColumns)
  return row
}

/** Releases the claim of a deferred attempt (not a failure): the attempt is not counted and `last_error` says why. */
export async function releaseNotificationClaim(db: DbOrTx, workspaceId: string, notificationId: string, reason: string): Promise<void> {
  await db
    .update(notifications)
    .set({ claimedAt: null, attempts: sql`greatest(${notifications.attempts} - 1, 0)`, lastError: `deferred: ${reason}`.slice(0, 200) })
    .where(and(eq(notifications.id, notificationId), eq(notifications.workspaceId, workspaceId), eq(notifications.deliveryState, 'pending')))
}

/**
 * THE SENT-STATE GUARD: pending -> sent exactly once, recording the Telegram message id. Returns false when the row was not pending
 * (another delivery already finished it). Called BEFORE the job is acknowledged.
 */
export async function markNotificationSent(db: DbOrTx, workspaceId: string, notificationId: string, messageId: string): Promise<boolean> {
  const rows = await db
    .update(notifications)
    .set({ deliveryState: 'sent', externalMessageId: messageId.slice(0, 64), deliveredAt: sql`now()`, lastError: null, claimedAt: null })
    .where(and(eq(notifications.id, notificationId), eq(notifications.workspaceId, workspaceId), eq(notifications.deliveryState, 'pending')))
    .returning({ id: notifications.id })
  return rows.length === 1
}

/** pending -> suppressed with a short reason (a fixed phrase, never user data). */
export async function markNotificationSuppressed(db: DbOrTx, workspaceId: string, notificationId: string, reason: string): Promise<boolean> {
  const rows = await db
    .update(notifications)
    .set({ deliveryState: 'suppressed', lastError: `suppressed: ${reason}`.slice(0, 200) })
    .where(and(eq(notifications.id, notificationId), eq(notifications.workspaceId, workspaceId), eq(notifications.deliveryState, 'pending')))
    .returning({ id: notifications.id })
  return rows.length === 1
}

/**
 * Records a failure with a scrubbed `Name: short message` (`secrets` are literals to remove first, for example the chat id).
 * `final` true: pending -> failed (terminal). False: stays pending, the queue retries.
 */
// Stryker disable next-line ArrayDeclaration: the default list of extra secrets: a placeholder entry never occurs in an error message
export async function recordNotificationFailure(db: DbOrTx, workspaceId: string, notificationId: string, error: unknown, final: boolean, secrets: readonly string[] = []): Promise<void> {
  await db
    .update(notifications)
    .set({ lastError: describeError(error, secrets), ...(final ? { deliveryState: 'failed' } : { claimedAt: null }) })
    .where(and(eq(notifications.id, notificationId), eq(notifications.workspaceId, workspaceId), eq(notifications.deliveryState, 'pending')))
}

export type NotificationSettings = { enabled: boolean; chatId: string | null }

/** Reads and validates the notification preference. Anything missing or malformed means DISABLED (suppress), never a guess. */
export async function readNotificationSettings(db: DbOrTx, workspaceId: string): Promise<NotificationSettings> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, NOTIFICATION_SETTINGS_KEY)))
  const value = row?.value as { enabled?: unknown; chatId?: unknown } | undefined
  // Stryker disable next-line ConditionalExpression: a non-object value has no `enabled` property, so the last test also answers disabled for it
  if (!value || typeof value !== 'object' || value.enabled !== true) return { enabled: false, chatId: null }
  const chatId = typeof value.chatId === 'string' && /^-?\d{1,20}$/.test(value.chatId) ? value.chatId : null
  return { enabled: chatId !== null, chatId }
}

export type NotificationProduct = { title: string; sku: string; status: string }

/** Title and SKU of a product in this workspace, read at send time (never stored on the notification). */
export async function readNotificationProduct(db: DbOrTx, workspaceId: string, productId: string): Promise<NotificationProduct | undefined> {
  const [row] = await db
    .select({ title: products.title, originalTitle: products.originalTitle, sku: products.sku, status: products.status })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
  return row ? { title: row.title ?? row.originalTitle, sku: row.sku, status: row.status } : undefined
}

/** Display name of a marketplace account in this workspace, read at send time (task S06: `sync_stale`; never stored on the notification). */
export async function readNotificationAccountName(db: DbOrTx, workspaceId: string, accountId: string): Promise<string | undefined> {
  const [row] = await db.select({ name: marketplaceAccounts.displayName }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, accountId), eq(marketplaceAccounts.workspaceId, workspaceId)))
  return row?.name
}

/** Whether an export exists in this workspace (task RPT04: `report_ready` is about an export; nothing of it is rendered). */
export async function readNotificationExportExists(db: DbOrTx, workspaceId: string, exportId: string): Promise<boolean> {
  const [row] = await db.select({ id: reportExports.id }).from(reportExports).where(and(eq(reportExports.id, exportId), eq(reportExports.workspaceId, workspaceId)))
  return row !== undefined
}

/**
 * Revives a `failed` or `suppressed` notification (the only way back from those states): pending again, attempts and error cleared,
 * a NEW job under a fresh jobKey suffix (the old key may still belong to a permanently failed job). A `sent` or `pending` row is left
 * alone (`resent: false`). Workspace scoped. Meant for OPS01 / the notifications UI; nothing calls it yet. Call inside a transaction.
 * Note that `enqueueNotification` of the same event after a failure or suppression still returns `created: false`: a repeat
 * never revives, an explicit resend does.
 */
export async function resendNotification(tx: Tx, workspaceId: string, notificationId: string): Promise<{ resent: boolean }> {
  const [row] = await tx
    .update(notifications)
    .set({ deliveryState: 'pending', attempts: 0, lastError: null, claimedAt: null })
    .where(and(eq(notifications.id, notificationId), eq(notifications.workspaceId, workspaceId), sql`${notifications.deliveryState} in ('failed', 'suppressed')`))
    .returning({ id: notifications.id, dedupKey: notifications.dedupKey, stamp: sql<string>`(extract(epoch from clock_timestamp()) * 1000)::bigint::text` })
  if (!row) {
    if (!(await getNotification(tx, workspaceId, notificationId))) throw new NotificationStoreError('not_found', 'notification not found in this workspace')
    return { resent: false }
  }
  await enqueueSend(tx, workspaceId, row.id, `${row.dedupKey ?? row.id}:resend${row.stamp}`)
  return { resent: true }
}

/**
 * Repairs stranded notifications: `pending` rows with no live job (no queued or running `job_records` row for the notification) and
 * no live claim lease get a new job under a fresh jobKey suffix. For OPS01 / a scheduled repair task; nothing calls it yet. Returns
 * the number re-enqueued. Revivable states: pending (this function) and failed or suppressed (`resendNotification` only).
 */
export async function reconcilePendingNotifications(db: Db, limit = 100): Promise<number> {
  const stranded = await db.execute<{ id: string; workspace_id: string; dedup_key: string | null }>(sql`
    select n.id, n.workspace_id, n.dedup_key from notifications n
    where n.delivery_state = 'pending'
      and (n.claimed_at is null or n.claimed_at < now() - make_interval(secs => ${CLAIM_LEASE_MS / 1000}))
      and not exists (select 1 from job_records j where j.workspace_id = n.workspace_id and j.entity_type = 'notification' and j.entity_id = n.id and j.status in ('queued', 'running'))
    order by n.created_at limit ${limit}`)
  let count = 0
  for (const row of stranded.rows) {
    await db.transaction(async (tx) => {
      const [stamp] = (await tx.execute<{ stamp: string }>(sql`select (extract(epoch from clock_timestamp()) * 1000)::bigint::text as stamp`)).rows
      await enqueueSend(tx, row.workspace_id, row.id, `${row.dedup_key ?? row.id}:rec${stamp!.stamp}`)
    })
    count += 1
  }
  return count
}

async function enqueueSend(tx: Tx, workspaceId: string, notificationId: string, jobKey: string, runAt?: Date): Promise<void> {
  await enqueueJob(tx, {
    workspaceId,
    task: 'notifications.send',
    payload: { workspaceId, notificationId },
    jobKey,
    entity: { type: 'notification', id: notificationId },
    ...(runAt ? { runAt } : {}),
  })
}

/** Schedules another send of a still-pending notification under the SAME jobKey as the original (used to defer far out). */
export async function deferNotificationSend(db: Db, workspaceId: string, notificationId: string, dedupKey: string, runAt: Date): Promise<void> {
  await db.transaction((tx) => enqueueSend(tx, workspaceId, notificationId, dedupKey, runAt))
}
