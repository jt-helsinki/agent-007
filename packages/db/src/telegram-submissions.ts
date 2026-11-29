// Telegram submission grouping and finalisation (task C02; rules and diagrams in docs/telegram-grouping.md). Free functions taking a
// Db or Tx, workspace-scoped, composable into a caller's transaction. NOT here: the Telegram API client and the allowlist (C01: the
// caller has already authorised the sender), file download (C03), notifications (C06).
//
// Guarantees:
//  - Idempotent intake: a message is stored once per (workspace, update_id) AND per (workspace, chat_id, message_id); a redelivery
//    changes nothing and enqueues nothing. One chat's intake is serialised by a transaction advisory lock.
//  - The completion timer is PERSISTED: `quiet_until` on the submission plus a Graphile job (jobKey = the submission id, `replace`) added
//    in the SAME transaction as the part, so a restart loses nothing and a rollback leaves neither rows nor job.
//  - Exactly-once product creation: `finaliseSubmission` locks the submission row, rechecks its state and creates the product in the
//    same transaction that moves it to `product_created` (finalisation_key is unique per workspace as the last line of defence).
//  - Personal data: captions, chat ids and sender ids are stored but never logged and never put in a job payload (ids only).
import { createHash, randomUUID } from 'node:crypto'
import { and, asc, desc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm'
import {
  NotificationError, albumKey, decideCompletion, finalisationKey, isCurrency, latePartPolicy, MoneyError, nextQuietUntil, normaliseCaptureTimings, parseAddArgument, parseCaption, parseCommand,
  parseMoney, submissionKindOf, transitionSubmission, windowFor, type CaptureTimings, type CommandName, type MediaKind, type Money, type ParsedAmount, type SubmissionKind, type SubmissionState,
} from '@marketplace/domain'
import type { DbOrTx, Tx } from './client.ts'
import { enqueueNotification, NotificationStoreError, notifyHeldBack } from './notifications.ts'
import { FILE_ERROR_CANCELLED, heldBackCode } from './telegram-file-errors.ts'
import { enqueueFileDownloads } from './telegram-media.ts'
import { cancelJobByKey } from './jobs/cancel.ts'
import { enqueueJob } from './jobs/enqueue.ts'
import { ADVISORY_LOCKS } from './locks.ts'
import { createProduct, ProductError } from './products.ts'
import { products, settings, telegramFiles, telegramMessages, telegramSubmissions, workspaces } from './schema/index.ts'
import { inTransaction } from './tx.ts'

export type SubmissionRow = typeof telegramSubmissions.$inferSelect
export const FINALISE_TASK = 'telegram.finalise_submission' as const
export const CAPTURE_SETTING_KEY = 'telegram.capture'
const MAX_FILES_PER_MESSAGE = 10
const MAX_TEXT = 4096
const DEFAULT_CURRENCY = 'EUR'

const queueNameFor = (workspaceId: string, chatId: bigint): string => `tg:${createHash('sha256').update(`${workspaceId}:${chatId}`).digest('hex').slice(0, 16)}`
const kindOf = (row: Pick<SubmissionRow, 'mediaGroupId' | 'productId' | 'finalisationKey'>): SubmissionKind => submissionKindOf(row)

/** The workspace's capture timings (`settings` key `telegram.capture`: `{ "quietMs": 4000, "sessionMs": 300000 }`), defaults and limits applied. */
export async function getCaptureTimings(db: DbOrTx, workspaceId: string): Promise<CaptureTimings> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(and(eq(settings.workspaceId, workspaceId), eq(settings.key, CAPTURE_SETTING_KEY)))
  return normaliseCaptureTimings(row?.value)
}

async function lockChat(tx: DbOrTx, workspaceId: string, chatId: bigint): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${ADVISORY_LOCKS.telegramChat}::int, hashtext(${`${workspaceId}:${chatId}`}))`)
}

async function lockSubmission(tx: DbOrTx, workspaceId: string, id: string): Promise<SubmissionRow | undefined> {
  const [row] = await tx.select().from(telegramSubmissions).where(and(eq(telegramSubmissions.id, id), eq(telegramSubmissions.workspaceId, workspaceId))).for('update')
  return row
}

/** (Re)arms the persisted timer: one pending job per submission; each call replaces it and resets its attempts. */
async function armTimer(tx: DbOrTx, row: Pick<SubmissionRow, 'id' | 'workspaceId' | 'chatId'>, runAt: Date): Promise<void> {
  await enqueueJob(tx as never, {
    workspaceId: row.workspaceId,
    task: FINALISE_TASK,
    payload: { workspaceId: row.workspaceId, submissionId: row.id },
    queueName: queueNameFor(row.workspaceId, row.chatId),
    jobKey: row.id,
    keyMode: 'replace',
    runAt,
    entity: { type: 'telegram_submission', id: row.id },
  })
}

/** Bumps the version with an optimistic check: the row was read under FOR UPDATE, the version predicate is the second line of defence. */
export async function updateSubmission(tx: DbOrTx, row: SubmissionRow, set: Partial<typeof telegramSubmissions.$inferInsert>): Promise<SubmissionRow> {
  const [updated] = await tx
    .update(telegramSubmissions)
    .set({ ...set, version: sql`${telegramSubmissions.version} + 1`, updatedAt: sql`now()` })
    .where(and(eq(telegramSubmissions.id, row.id), eq(telegramSubmissions.workspaceId, row.workspaceId), eq(telegramSubmissions.version, row.version)))
    .returning()
  if (!updated) throw new SubmissionConflictError()
  return updated
}

export class SubmissionConflictError extends Error {
  constructor() {
    super('telegram submission changed concurrently')
    this.name = 'SubmissionConflictError'
  }
}

// ---------------------------------------------------------------------------------------------------------------------- hooks
// SEAMS to the media pipeline (C03) and notifications (C06), WIRED BY DEFAULT: `DEFAULT_TELEGRAM_HOOKS` is what every call uses, so
// production cannot forget a registration step. Each is called INSIDE the transaction that changed the data, so what it enqueues or
// inserts commits or rolls back with it. They are the ONLY call sites. `setTelegramHooks` exists for tests (spies, failure injection).
export type FilesPendingEvent = {
  workspaceId: string
  submissionId: string
  /** `telegram_files.id` values that now wait for download under an existing product (all of the submission, or the newly inserted ones). */
  fileIds: readonly string[]
  reason: 'created' | 'session_closed' | 'late_attached'
}
export type TelegramSubmissionEvent =
  | { workspaceId: string; submissionId: string; event: 'created'; productId: string }
  | { workspaceId: string; submissionId: string; event: 'needs_title' }
  /** `fileIds`: the rows of THIS late message that were held back (the notification is keyed by the first one: one per late message). */
  | { workspaceId: string; submissionId: string; event: 'late_needs_confirmation'; productId: string | null; fileIds: readonly string[] }
export type TelegramHooks = {
  onFilesPending: (tx: DbOrTx, event: FilesPendingEvent) => Promise<void>
  onSubmissionEvent: (tx: DbOrTx, event: TelegramSubmissionEvent) => Promise<void>
}

/** Photos and videos of a submission (all its file rows; only a cancelled or held-back file is not counted by the callers' states). */
async function countSubmissionFiles(tx: DbOrTx, workspaceId: string, submissionId: string): Promise<{ photos: number; videos: number }> {
  const [row] = await tx
    .select({ photos: sql<number>`count(*) filter (where ${telegramFiles.mediaKind} = 'image')::int`, videos: sql<number>`count(*) filter (where ${telegramFiles.mediaKind} = 'video')::int` })
    .from(telegramFiles)
    .innerJoin(telegramMessages, and(eq(telegramMessages.id, telegramFiles.messageId), eq(telegramMessages.workspaceId, telegramFiles.workspaceId)))
    .where(and(eq(telegramMessages.submissionId, submissionId), eq(telegramFiles.workspaceId, workspaceId)))
  return { photos: row?.photos ?? 0, videos: row?.videos ?? 0 }
}

/** The real behaviour: downloads queued by C03 (`enqueueFileDownloads`), notifications by C06 (`enqueueNotification`, deduplicated). */
export const DEFAULT_TELEGRAM_HOOKS: TelegramHooks = {
  onFilesPending: async (tx, event) => {
    await enqueueFileDownloads(tx as Tx, event.workspaceId, event.submissionId, { onlyFileIds: event.fileIds, correlationId: event.submissionId })
  },
  onSubmissionEvent: async (tx, event) => {
    switch (event.event) {
      case 'created': {
        const counts = await countSubmissionFiles(tx, event.workspaceId, event.submissionId)
        // `photoCount` = photos, `videoCount` = videos (task C09); the zero is omitted so an older row and a photo-only one look the same.
        const params = { productId: event.productId, photoCount: Math.min(1000, counts.photos), ...(counts.videos > 0 ? { videoCount: Math.min(1000, counts.videos) } : {}) }
        await enqueueNotification(tx as Tx, { workspaceId: event.workspaceId, kind: 'product_received', params, correlationId: event.submissionId })
        return
      }
      case 'needs_title':
        await enqueueNotification(tx as Tx, { workspaceId: event.workspaceId, kind: 'needs_title', params: { submissionId: event.submissionId }, severity: 'warning', correlationId: event.submissionId })
        return
      case 'late_needs_confirmation': {
        if (!event.productId || event.fileIds.length === 0) return // nothing new was held back (all duplicates), or no product to point at
        await notifyHeldBack(tx as Tx, event.workspaceId, event.submissionId, event.productId)
        return
      }
    }
  },
}
let hooks: TelegramHooks = DEFAULT_TELEGRAM_HOOKS
/**
 * DECISION (docs/telegram-grouping.md, *Hook failure*): notifications are BEST EFFORT, files are not. The event hook runs in its own
 * savepoint and only a DETERMINISTIC notification failure (`NotificationStoreError`, `NotificationError`: a missing subject, bad
 * params) is swallowed, so it can never block product creation or poison an update's intake; a fixed code is logged (no ids, no text).
 * Anything else (database outage, bug) still rolls the whole transaction back. `onFilesPending` is never wrapped: FATAL.
 */
async function emit(tx: DbOrTx, event: TelegramSubmissionEvent): Promise<void> {
  try {
    await inTransaction(tx, (inner) => hooks.onSubmissionEvent(inner, event))
  } catch (error) {
    if (!(error instanceof NotificationStoreError || error instanceof NotificationError)) throw error
    console.warn(`telegram: notification for ${event.event} skipped (${error.code})`)
  }
}

/** Test aids: the default wiring is restored by `resetTelegramHooks`; `telegramHooksAreDefault` lets a guard assert nothing leaked. */
export function resetTelegramHooks(): void {
  hooks = DEFAULT_TELEGRAM_HOOKS
}
export const telegramHooksAreDefault = (): boolean => hooks === DEFAULT_TELEGRAM_HOOKS

/** Replaces seams (tests: spies, failure injection). Returns a function that restores the previous hooks. Production never calls it. */
export function setTelegramHooks(next: Partial<TelegramHooks>): () => void {
  const previous = hooks
  hooks = { ...hooks, ...next }
  return () => {
    hooks = previous
  }
}

// ---------------------------------------------------------------------------------------------------------------------- intake
export type IncomingMessage = {
  workspaceId: string
  /** Telegram `update_id`. */
  updateId: bigint
  chatId: bigint
  senderId: bigint
  messageId: bigint
  mediaGroupId?: string | null
  /** Plain text of a text message (commands, a title reply). Not stored for commands. */
  text?: string | null
  caption?: string | null
  /** One entry per photo or video of this message (the caller picks the size to download; Telegram sends several sizes per photo). */
  files?: readonly { fileId: string; fileUniqueId?: string | null; /** Task C09: default `image`. */ mediaKind?: MediaKind }[]
  /** The bot's username, to ignore `/done@otherbot`. */
  botUsername?: string
  /** Defaults to now; tests pass it. */
  receivedAt?: Date
}

export type IntakeResult =
  | { outcome: 'duplicate'; submissionId: string }
  | { outcome: 'recorded'; submissionId: string; created: boolean; state: SubmissionState; filesRecorded: number; quietUntil: Date | null }
  | { outcome: 'late_attached'; submissionId: string; productId: string; filesRecorded: number }
  | { outcome: 'late_needs_confirmation'; submissionId: string; productId: string | null; filesRecorded: number }
  | { outcome: 'ignored_discarded'; submissionId: string }
  | { outcome: 'title_recorded'; submissionId: string; quietUntil: Date }
  | { outcome: 'ignored' }
  /** A malformed update (for example a bad media group id): nothing was written. Never throws for this, so a poison update cannot block the cursor. */
  | { outcome: 'rejected'; reason: 'invalid_media_group' }
  | { outcome: 'command'; command: CommandName | 'unknown'; result: CommandResult }

export type CommandResult =
  | { kind: 'finalisation_requested'; submissionId: string }
  | { kind: 'already_done'; submissionId: string; productId: string | null }
  | { kind: 'cancelled'; submissionId: string }
  | { kind: 'cancel_too_late'; submissionId: string; productId: string | null }
  | { kind: 'nothing_open' }
  | { kind: 'session_started'; submissionId: string; productId: string }
  /** `/new [title]` (C07): a capture session for a new product is open; `closed` = how many open submissions of the chat were finalised first. */
  | { kind: 'capture_started'; submissionId: string; closed: number; titled: boolean }
  | { kind: 'add_needs_sku' }
  | { kind: 'unknown_sku' }
  | { kind: 'add_needs_confirmation'; productId: string }
  | { kind: 'help' }
  | { kind: 'unknown_command' }

/** The chat's newest submission that can still be finalised or cancelled: `collecting`, else (for an explicit retry) `failed`. The state is re-checked AFTER the lock (a concurrent transaction may have closed it). */
async function latestOpen(tx: DbOrTx, workspaceId: string, chatId: bigint): Promise<SubmissionRow | undefined> {
  for (const state of ['collecting', 'failed'] as const) {
    const [row] = await tx
      .select({ id: telegramSubmissions.id })
      .from(telegramSubmissions)
      .where(and(eq(telegramSubmissions.workspaceId, workspaceId), eq(telegramSubmissions.chatId, chatId), eq(telegramSubmissions.state, state)))
      .orderBy(desc(telegramSubmissions.createdAt), desc(telegramSubmissions.id))
      .limit(1)
    if (!row) continue
    const locked = await lockSubmission(tx, workspaceId, row.id)
    if (locked && locked.state === state) return locked
  }
  return undefined
}

/**
 * The open session of the chat: collecting, no media group, and either an `/add` session (names a product) or a `/new` capture session
 * (finalisation key set at open, C07). A lone photo (no product, no key) is NOT a session. State re-checked after the lock.
 */
async function openSession(tx: DbOrTx, workspaceId: string, chatId: bigint): Promise<SubmissionRow | undefined> {
  const [row] = await tx
    .select({ id: telegramSubmissions.id })
    .from(telegramSubmissions)
    .where(and(
      eq(telegramSubmissions.workspaceId, workspaceId), eq(telegramSubmissions.chatId, chatId), eq(telegramSubmissions.state, 'collecting'),
      isNull(telegramSubmissions.mediaGroupId), or(isNotNull(telegramSubmissions.productId), isNotNull(telegramSubmissions.finalisationKey)),
    ))
    .orderBy(desc(telegramSubmissions.createdAt), desc(telegramSubmissions.id))
    .limit(1)
  if (!row) return undefined
  const locked = await lockSubmission(tx, workspaceId, row.id)
  return locked && locked.state === 'collecting' && locked.mediaGroupId === null && kindOf(locked) === 'session' ? locked : undefined
}

/** Time of the submission's newest message (our receive time), or null. */
async function lastMessageAt(tx: DbOrTx, submissionId: string): Promise<Date | null> {
  const [row] = await tx.select({ at: sql<Date | null>`max(${telegramMessages.receivedAt})` }).from(telegramMessages).where(eq(telegramMessages.submissionId, submissionId))
  return row?.at ? new Date(row.at) : null
}

/** The submission's caption is the first non-blank caption by Telegram message id, so arrival order never changes it. */
async function recomputeCaption(tx: DbOrTx, submissionId: string): Promise<string | null> {
  const [row] = await tx
    .select({ caption: telegramMessages.caption })
    .from(telegramMessages)
    .where(and(eq(telegramMessages.submissionId, submissionId), sql`btrim(coalesce(${telegramMessages.caption}, '')) <> ''`))
    .orderBy(asc(telegramMessages.messageId))
    .limit(1)
  return row?.caption ?? null
}

/**
 * The single entry point for one authorised incoming Telegram message (photo, caption, command or a title reply). Idempotent: see the
 * module header. All writes (rows, timer job) are in one transaction: an error anywhere leaves nothing behind.
 * A command that acts on a submission first stores a `telegram_messages` row (caption null, the text is not kept) bound to it, so a
 * replay of the same update or message is a `duplicate` and cannot cancel, finalise or open anything a second time.
 */
export async function recordIncomingMessage(db: DbOrTx, input: IncomingMessage): Promise<IntakeResult> {
  const files = (input.files ?? []).slice(0, MAX_FILES_PER_MESSAGE).filter((f) => typeof f.fileId === 'string' && f.fileId.length > 0 && f.fileId.length <= 512)
  const text = typeof input.text === 'string' ? input.text.slice(0, MAX_TEXT) : null
  const caption = typeof input.caption === 'string' ? input.caption.slice(0, MAX_TEXT) : null
  const receivedAt = input.receivedAt ?? new Date()
  let key: string | null
  try {
    key = albumKey({ chatId: input.chatId, mediaGroupId: input.mediaGroupId })
  } catch {
    return { outcome: 'rejected', reason: 'invalid_media_group' }
  }
  return inTransaction(db, async (tx) => {
    await lockChat(tx, input.workspaceId, input.chatId)
    const timings = await getCaptureTimings(tx, input.workspaceId)

    // 1. Idempotency guard: the same update, or the same message under another update id.
    const [seen] = await tx
      .select({ submissionId: telegramMessages.submissionId })
      .from(telegramMessages)
      .where(and(
        eq(telegramMessages.workspaceId, input.workspaceId),
        sql`(${telegramMessages.updateId} = ${input.updateId} or (${telegramMessages.chatId} = ${input.chatId} and ${telegramMessages.messageId} = ${input.messageId}))`,
      ))
      .limit(1)
    if (seen) return { outcome: 'duplicate', submissionId: seen.submissionId }

    if (files.length === 0) {
      const command = parseCommand(text, input.botUsername)
      if (command) return runCommand(tx, input, command, receivedAt, timings)
      return textReply(tx, input, text, receivedAt, timings)
    }

    // 2. Which submission does this photo belong to?
    let row: SubmissionRow | undefined
    let created = false
    if (key) {
      const [found] = await tx
        .select({ id: telegramSubmissions.id })
        .from(telegramSubmissions)
        .where(and(eq(telegramSubmissions.workspaceId, input.workspaceId), eq(telegramSubmissions.chatId, input.chatId), eq(telegramSubmissions.mediaGroupId, input.mediaGroupId!)))
      if (found) row = await lockSubmission(tx, input.workspaceId, found.id)
    }
    // An open `/add <SKU>` or `/new` capture session takes every photo of the chat that is not part of an album already known.
    if (!row) row = await openSession(tx, input.workspaceId, input.chatId)
    if (!row) {
      const [inserted] = await tx
        .insert(telegramSubmissions)
        .values({ workspaceId: input.workspaceId, chatId: input.chatId, senderId: input.senderId, mediaGroupId: key ? input.mediaGroupId! : null })
        .returning()
      row = inserted!
      created = true
    }

    // 3. Late-arrival policy.
    let product: { status: string; reviewStatus: string; archived: boolean } | null = null
    if (row.state === 'product_created' && row.productId) {
      const [p] = await tx.select({ status: products.status, reviewStatus: products.reviewStatus, archivedAt: products.archivedAt }).from(products)
        .where(and(eq(products.id, row.productId), eq(products.workspaceId, input.workspaceId)))
      product = p ? { status: p.status, reviewStatus: p.reviewStatus, archived: p.archivedAt !== null } : null
    }
    const policy = latePartPolicy(row.state as SubmissionState, product)

    // 4. Store the message and its files (placeholders for C03: download_state pending, nothing downloaded here).
    const [message] = await tx
      .insert(telegramMessages)
      .values({ workspaceId: input.workspaceId, submissionId: row.id, updateId: input.updateId, chatId: input.chatId, messageId: input.messageId, caption: caption?.trim() ? caption : null, receivedAt })
      .returning({ id: telegramMessages.id })
    let fileIds: string[] = []
    if (policy !== 'ignore') {
      const rows = await tx
        .insert(telegramFiles)
        .values(files.map((f) => ({
          workspaceId: input.workspaceId, messageId: message!.id, fileId: f.fileId, fileUniqueId: f.fileUniqueId ?? null, mediaKind: f.mediaKind === 'video' ? 'video' : 'image',
          ...(policy === 'needs_confirmation' ? { downloadState: 'failed', lastError: heldBackCode({ status: product?.status ?? '', archived: product?.archived ?? false }) } : {}),
        })))
        .onConflictDoNothing()
        .returning({ id: telegramFiles.id })
      fileIds = rows.map((r) => r.id)
    }
    const filesRecorded = fileIds.length

    if (policy === 'ignore') return { outcome: 'ignored_discarded', submissionId: row.id }
    if (policy === 'attach_pending') {
      await hooks.onFilesPending(tx, { workspaceId: input.workspaceId, submissionId: row.id, fileIds, reason: 'late_attached' })
      return { outcome: 'late_attached', submissionId: row.id, productId: row.productId!, filesRecorded }
    }
    if (policy === 'needs_confirmation') {
      await emit(tx, { workspaceId: input.workspaceId, submissionId: row.id, event: 'late_needs_confirmation', productId: row.productId, fileIds })
      return { outcome: 'late_needs_confirmation', submissionId: row.id, productId: row.productId, filesRecorded }
    }

    // 5. Still gathering: refresh caption and timer. Only `collecting` runs a timer; a `failed` submission waits for an explicit /done.
    const nextCaption = await recomputeCaption(tx, row.id)
    let quietUntil: Date | null = row.quietUntil
    const set: Partial<typeof telegramSubmissions.$inferInsert> = { caption: nextCaption }
    if (row.state === 'collecting') {
      quietUntil = new Date(nextQuietUntil(row.quietUntil?.getTime() ?? null, receivedAt.getTime(), windowFor(kindOf(row), timings)))
      set.quietUntil = quietUntil
    }
    const updated = await updateSubmission(tx, row, set)
    if (row.state === 'collecting') await armTimer(tx, updated, quietUntil!)
    return { outcome: 'recorded', submissionId: updated.id, created, state: updated.state as SubmissionState, filesRecorded, quietUntil }
  })
}

/** A message-row for a command, bound to the submission it acts on. BEFORE the effect, in the same transaction. */
async function recordCommandMessage(tx: DbOrTx, input: IncomingMessage, submissionId: string, receivedAt: Date): Promise<void> {
  await tx.insert(telegramMessages).values({ workspaceId: input.workspaceId, submissionId, updateId: input.updateId, chatId: input.chatId, messageId: input.messageId, caption: null, receivedAt })
}

/**
 * A plain text message is the TITLE of the chat's NEWEST `collecting` non-session submission, only if that one has no title yet and
 * its last message is at most `titleReplyMs` old (default 30 minutes, setting `telegram.capture`). One candidate, no search:
 * an older title-less submission is never revived by an unrelated text. Otherwise the text is ignored.
 */
async function textReply(tx: DbOrTx, input: IncomingMessage, text: string | null, receivedAt: Date, timings: CaptureTimings): Promise<IntakeResult> {
  if (!text || !text.trim() || !parseCaption(text).title) return { outcome: 'ignored' }
  const [candidate] = await tx
    .select({ id: telegramSubmissions.id })
    .from(telegramSubmissions)
    .where(and(eq(telegramSubmissions.workspaceId, input.workspaceId), eq(telegramSubmissions.chatId, input.chatId), eq(telegramSubmissions.state, 'collecting'), isNull(telegramSubmissions.productId)))
    .orderBy(desc(telegramSubmissions.createdAt), desc(telegramSubmissions.id))
    .limit(1)
  if (!candidate) return { outcome: 'ignored' }
  const row = await lockSubmission(tx, input.workspaceId, candidate.id)
  if (!row || row.state !== 'collecting' || row.productId !== null || parseCaption(row.caption).title) return { outcome: 'ignored' }
  const last = await lastMessageAt(tx, row.id)
  if (!last || receivedAt.getTime() - last.getTime() > timings.titleReplyMs) return { outcome: 'ignored' }
  await tx.insert(telegramMessages).values({ workspaceId: input.workspaceId, submissionId: row.id, updateId: input.updateId, chatId: input.chatId, messageId: input.messageId, caption: text, receivedAt })
  const quietUntil = new Date(nextQuietUntil(row.quietUntil?.getTime() ?? null, receivedAt.getTime(), windowFor(kindOf(row), timings)))
  const updated = await updateSubmission(tx, row, { caption: await recomputeCaption(tx, row.id), quietUntil })
  await armTimer(tx, updated, quietUntil)
  return { outcome: 'title_recorded', submissionId: updated.id, quietUntil }
}

/** The chat's newest `product_created` submission with activity within `lateCommandMs`: what a late `/cancel` or `/done` is about. */
async function recentlyCreated(tx: DbOrTx, workspaceId: string, chatId: bigint, now: Date, windowMs: number): Promise<SubmissionRow | undefined> {
  const [row] = await tx
    .select()
    .from(telegramSubmissions)
    .where(and(eq(telegramSubmissions.workspaceId, workspaceId), eq(telegramSubmissions.chatId, chatId), eq(telegramSubmissions.state, 'product_created')))
    .orderBy(desc(telegramSubmissions.createdAt), desc(telegramSubmissions.id))
    .limit(1)
  if (!row) return undefined
  const last = await lastMessageAt(tx, row.id)
  return last && now.getTime() - last.getTime() <= windowMs ? row : undefined
}

async function runCommand(tx: DbOrTx, input: IncomingMessage, command: NonNullable<ReturnType<typeof parseCommand>>, now: Date, timings: CaptureTimings): Promise<IntakeResult> {
  const done = (name: CommandName | 'unknown', result: CommandResult): IntakeResult => ({ outcome: 'command', command: name, result })
  if (command.kind === 'unknown_command') return done('unknown', { kind: 'unknown_command' })
  const scope = { workspaceId: input.workspaceId }
  switch (command.name) {
    case 'help':
      return done('help', { kind: 'help' })
    case 'done':
    case 'end': {
      const target = await latestOpen(tx, input.workspaceId, input.chatId)
      if (!target) {
        const late = await recentlyCreated(tx, input.workspaceId, input.chatId, now, timings.lateCommandMs)
        return done(command.name, late ? { kind: 'already_done', submissionId: late.id, productId: late.productId } : { kind: 'nothing_open' })
      }
      await recordCommandMessage(tx, input, target.id, now)
      await requestFinalisation(tx, { ...scope, submissionId: target.id, now })
      return done(command.name, { kind: 'finalisation_requested', submissionId: target.id })
    }
    case 'cancel': {
      const target = await latestOpen(tx, input.workspaceId, input.chatId)
      if (!target) {
        const late = await recentlyCreated(tx, input.workspaceId, input.chatId, now, timings.lateCommandMs)
        return done('cancel', late ? { kind: 'cancel_too_late', submissionId: late.id, productId: late.productId } : { kind: 'nothing_open' })
      }
      await recordCommandMessage(tx, input, target.id, now)
      await cancelSubmission(tx, { ...scope, submissionId: target.id })
      return done('cancel', { kind: 'cancelled', submissionId: target.id })
    }
    case 'new': {
      // C07: opens a capture session for a NEW product. Everything open in the chat is finalised first (like `/done`), the title
      // comes from the command text if it parses to one (else from a captioned photo or a plain-text reply later).
      const collecting = await tx
        .select({ id: telegramSubmissions.id })
        .from(telegramSubmissions)
        .where(and(eq(telegramSubmissions.workspaceId, input.workspaceId), eq(telegramSubmissions.chatId, input.chatId), eq(telegramSubmissions.state, 'collecting')))
        .orderBy(asc(telegramSubmissions.createdAt), asc(telegramSubmissions.id))
      const id = randomUUID()
      const [row] = await tx
        .insert(telegramSubmissions)
        .values({ id, workspaceId: input.workspaceId, chatId: input.chatId, senderId: input.senderId, finalisationKey: finalisationKey({ submissionId: id, chatId: input.chatId }) })
        .returning()
      const titled = command.args.length > 0 && parseCaption(command.args).title !== null
      await tx.insert(telegramMessages).values({ workspaceId: input.workspaceId, submissionId: id, updateId: input.updateId, chatId: input.chatId, messageId: input.messageId, caption: titled ? command.args : null, receivedAt: now })
      let closed = 0
      for (const old of collecting) {
        const result = await requestFinalisation(tx, { ...scope, submissionId: old.id, now })
        if (result.outcome === 'requested') closed++
      }
      const quietUntil = new Date(nextQuietUntil(null, now.getTime(), windowFor('session', timings)))
      const updated = await updateSubmission(tx, row!, { caption: titled ? command.args : null, quietUntil })
      await armTimer(tx, updated, quietUntil)
      return done('new', { kind: 'capture_started', submissionId: id, closed, titled })
    }
    case 'add': {
      const sku = parseAddArgument(command.args)
      if (!sku) return done('add', { kind: 'add_needs_sku' })
      const [product] = await tx.select({ id: products.id, status: products.status, reviewStatus: products.reviewStatus, archivedAt: products.archivedAt }).from(products)
        .where(and(eq(products.workspaceId, input.workspaceId), eq(products.sku, sku)))
      if (!product) return done('add', { kind: 'unknown_sku' })
      // The same conservative rule as a late photo: only an UNLISTED, unarchived, unapproved product takes images by itself.
      if (latePartPolicy('product_created', { status: product.status, reviewStatus: product.reviewStatus, archived: product.archivedAt !== null }) !== 'attach_pending') {
        return done('add', { kind: 'add_needs_confirmation', productId: product.id })
      }
      const existing = await openSession(tx, input.workspaceId, input.chatId)
      let row = existing && existing.productId === product.id ? existing : undefined
      if (!row) {
        ;[row] = await tx.insert(telegramSubmissions).values({ workspaceId: input.workspaceId, chatId: input.chatId, senderId: input.senderId, productId: product.id }).returning()
      }
      await recordCommandMessage(tx, input, row!.id, now)
      if (existing && existing.productId !== product.id) await requestFinalisation(tx, { ...scope, submissionId: existing.id, now })
      const quietUntil = new Date(nextQuietUntil(row!.quietUntil?.getTime() ?? null, now.getTime(), windowFor('session', timings)))
      const updated = await updateSubmission(tx, row!, { quietUntil })
      await armTimer(tx, updated, quietUntil)
      return done('add', { kind: 'session_started', submissionId: updated.id, productId: product.id })
    }
  }
}

// ------------------------------------------------------------------------------------------------------------ /done and /cancel
export type RequestFinalisationResult =
  | { outcome: 'requested'; submissionId: string }
  | { outcome: 'already_done'; productId: string | null }
  | { outcome: 'discarded' }
  | { outcome: 'not_found' }
  | { outcome: 'conflict' }

/**
 * `/done`: finalise now instead of waiting for the quiet window. Moves the persisted timer to now and replaces the pending job with
 * one that is due immediately (same jobKey), so the product is still created by the worker through the one code path.
 * Idempotent: a repeat after the product exists answers `already_done`. A `failed` submission is retried (explicit user action).
 */
export async function requestFinalisation(db: DbOrTx, input: { workspaceId: string; submissionId: string; expectedVersion?: number; now?: Date }): Promise<RequestFinalisationResult> {
  return inTransaction(db, async (tx) => {
    const row = await lockSubmission(tx, input.workspaceId, input.submissionId)
    if (!row) return { outcome: 'not_found' }
    if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) return { outcome: 'conflict' }
    if (row.state === 'product_created') return { outcome: 'already_done', productId: row.productId }
    if (row.state === 'discarded') return { outcome: 'discarded' }
    const now = input.now ?? new Date()
    const updated = row.state === 'collecting' ? await updateSubmission(tx, row, { quietUntil: now }) : row
    await armTimer(tx, updated, now)
    return { outcome: 'requested', submissionId: row.id }
  })
}

export type CancelResult =
  | { outcome: 'cancelled' }
  | { outcome: 'already_cancelled' }
  | { outcome: 'too_late'; productId: string | null }
  | { outcome: 'not_found' }
  | { outcome: 'conflict' }

/**
 * `/cancel`: discards a `collecting` (or `failed`) submission, removes its pending timer job and marks its files as not to be
 * downloaded. A submission whose product exists is NOT undone here (`too_late`; archive the product in the UI).
 */
export async function cancelSubmission(db: DbOrTx, input: { workspaceId: string; submissionId: string; expectedVersion?: number }): Promise<CancelResult> {
  return inTransaction(db, async (tx) => {
    const row = await lockSubmission(tx, input.workspaceId, input.submissionId)
    if (!row) return { outcome: 'not_found' }
    if (input.expectedVersion !== undefined && input.expectedVersion !== row.version) return { outcome: 'conflict' }
    if (row.state === 'discarded') return { outcome: 'already_cancelled' }
    const next = transitionSubmission(row.state as SubmissionState, 'cancel')
    if (!next.ok) return { outcome: 'too_late', productId: row.productId }
    await updateSubmission(tx, row, { state: next.state, quietUntil: null })
    await cancelJobByKey(tx, { workspaceId: input.workspaceId, task: FINALISE_TASK, jobKey: row.id })
    await tx.execute(sql`
      update telegram_files set download_state = 'failed', last_error = ${FILE_ERROR_CANCELLED}, version = version + 1, updated_at = now()
      where workspace_id = ${input.workspaceId} and download_state = 'pending'
        and message_id in (select id from telegram_messages where submission_id = ${row.id})`)
    return { outcome: 'cancelled' }
  })
}

// ---------------------------------------------------------------------------------------------------------------- finalisation
export type FinaliseResult =
  | { outcome: 'created'; submissionId: string; productId: string; fileCount: number }
  | { outcome: 'session_closed'; submissionId: string; productId: string; fileCount: number }
  | { outcome: 'already_created'; productId: string | null }
  | { outcome: 'discarded' }
  | { outcome: 'empty' }
  | { outcome: 'rescheduled'; runAt: Date }
  | { outcome: 'needs_title'; submissionId: string }
  | { outcome: 'failed'; submissionId: string; code: string }
  | { outcome: 'not_found' }

/** collecting|failed -> finalised -> product_created, each step checked against the state machine (`finalised` is never stored on its own). */
function completed(from: SubmissionState): SubmissionState {
  const step = transitionSubmission(from, 'finalise_requested')
  const done = step.ok ? transitionSubmission(step.state, 'product_created') : step
  if (!done.ok) throw new Error(`illegal submission transition ${from} -> product_created`)
  return done.state
}

/** collecting|failed -> finalised -> failed: two steps, each checked against the state machine. */
function failedState(from: SubmissionState): SubmissionState {
  const step = transitionSubmission(from, 'finalise_requested')
  const failed = step.ok ? transitionSubmission(step.state, 'finalise_failed') : step
  if (!failed.ok) throw new Error(`illegal submission transition ${from} -> failed`)
  return failed.state
}

function toMoney(amount: ParsedAmount | null, currency: string): Money | null {
  if (!amount) return null
  if (amount.currency !== null && amount.currency !== currency) return null
  try {
    return parseMoney(amount.amount, currency)
  } catch (error) {
    if (error instanceof MoneyError) return null
    throw error
  }
}

/**
 * What the persisted timer (and `/done`) runs. Safe to call any number of times, concurrently, after a restart:
 *  - `product_created` / `discarded`: nothing to do;
 *  - `collecting` but the quiet window has not passed (a later part moved it, or this is a stale run): re-arms the job and stops;
 *  - no title in any caption: stays `collecting` with no timer (`needs_title`; C06 asks the seller, a text reply or `/done` resumes it);
 *  - otherwise creates the UNLISTED draft product (audit actor `worker`, source `telegram`; stock 1 unless `Quantity:` says otherwise)
 *    and moves the submission to `product_created` in the same transaction.
 * An `/add` session (a submission that already names its product) creates no product: it only closes.
 */
export async function finaliseSubmission(db: DbOrTx, input: { workspaceId: string; submissionId: string; now?: Date }): Promise<FinaliseResult> {
  return inTransaction(db, async (tx) => {
    const row = await lockSubmission(tx, input.workspaceId, input.submissionId)
    if (!row) return { outcome: 'not_found' }
    if (row.state === 'product_created') return { outcome: 'already_created', productId: row.productId }
    if (row.state === 'discarded') return { outcome: 'discarded' }
    const now = input.now ?? new Date()
    const needsTitle = async (): Promise<FinaliseResult> => {
      await emit(tx, { workspaceId: row.workspaceId, submissionId: row.id, event: 'needs_title' })
      return { outcome: 'needs_title', submissionId: row.id }
    }

    if (row.state === 'collecting') {
      const decision = decideCompletion({ quietUntilMs: row.quietUntil?.getTime() ?? null, nowMs: now.getTime() })
      if (decision.action === 'wait') {
        if (!Number.isFinite(decision.runAtMs)) return needsTitle()
        const runAt = new Date(decision.runAtMs)
        await armTimer(tx, row, runAt)
        return { outcome: 'rescheduled', runAt }
      }
    }

    const fileRows = await tx
      .select({ id: telegramFiles.id })
      .from(telegramFiles)
      .innerJoin(telegramMessages, eq(telegramMessages.id, telegramFiles.messageId))
      .where(and(eq(telegramMessages.submissionId, row.id), eq(telegramMessages.workspaceId, row.workspaceId)))
    const fileIds = fileRows.map((f) => f.id)
    const fileCount = fileIds.length

    // A capture session with no photo never creates a product: it is discarded, like an empty /add session.
    if (!row.productId && !row.mediaGroupId && kindOf(row) === 'session' && fileCount === 0) {
      const cancelled = transitionSubmission(row.state as SubmissionState, 'cancel')
      if (!cancelled.ok) return { outcome: 'failed', submissionId: row.id, code: 'illegal_transition' }
      await updateSubmission(tx, row, { state: cancelled.state, quietUntil: null })
      return { outcome: 'empty' }
    }

    // An /add session: the product exists already; close it. An empty one is simply discarded.
    if (row.productId) {
      if (fileCount === 0) {
        const cancelled = transitionSubmission(row.state as SubmissionState, 'cancel')
        if (!cancelled.ok) return { outcome: 'failed', submissionId: row.id, code: 'illegal_transition' }
        await updateSubmission(tx, row, { state: cancelled.state, quietUntil: null })
        return { outcome: 'empty' }
      }
      const key = finalisationKey({ submissionId: row.id, chatId: row.chatId, mediaGroupId: row.mediaGroupId })
      await updateSubmission(tx, row, { state: completed(row.state as SubmissionState), finalisationKey: key, quietUntil: null })
      await hooks.onFilesPending(tx, { workspaceId: row.workspaceId, submissionId: row.id, fileIds, reason: 'session_closed' })
      return { outcome: 'session_closed', submissionId: row.id, productId: row.productId, fileCount }
    }

    const parsed = parseCaption(row.caption)
    if (!parsed.title) {
      if (row.quietUntil !== null) await updateSubmission(tx, row, { quietUntil: null })
      return needsTitle()
    }

    const [workspace] = await tx.select({ defaultCurrency: workspaces.defaultCurrency }).from(workspaces).where(eq(workspaces.id, row.workspaceId))
    // The sender's own currency code wins when we support it; otherwise the workspace default (an unsupported code keeps the amount in the notes).
    const currency = [parsed.price?.currency, parsed.cost?.currency, workspace?.defaultCurrency].find((c): c is string => !!c && isCurrency(c)) ?? DEFAULT_CURRENCY
    const price = toMoney(parsed.price, currency)
    const cost = toMoney(parsed.cost, currency)
    // Amounts that cannot be used are not lost: they are kept in the notes.
    const kept = [parsed.notes, parsed.price && !price ? `Price: ${parsed.price.amount}${parsed.price.currency ? ` ${parsed.price.currency}` : ''}` : null, parsed.cost && !cost ? `Cost: ${parsed.cost.amount}${parsed.cost.currency ? ` ${parsed.cost.currency}` : ''}` : null]
      .filter((n): n is string => !!n)

    let product
    try {
      // Its own savepoint: whatever a failing create wrote (product, stock, audit, SKU counter) is undone before the state becomes `failed`.
      product = await inTransaction(tx, (inner) =>
        createProduct(inner, {
          workspaceId: row.workspaceId, actor: { type: 'worker' }, source: 'telegram', correlationId: row.id,
          originalTitle: parsed.title!, currency, defaultPrice: price, cost, condition: parsed.condition, location: parsed.location,
          attributes: kept.length > 0 ? { notes: kept.join('\n') } : {}, initialStock: parsed.quantity ?? 1,
        }),
      )
    } catch (error) {
      if (!(error instanceof ProductError)) throw error // a database outage etc.: the job retries
      await updateSubmission(tx, row, { state: failedState(row.state as SubmissionState), quietUntil: null })
      return { outcome: 'failed', submissionId: row.id, code: error.code }
    }
    await updateSubmission(tx, row, {
      state: completed(row.state as SubmissionState), productId: product.id, quietUntil: null,
      finalisationKey: finalisationKey({ submissionId: row.id, chatId: row.chatId, mediaGroupId: row.mediaGroupId }),
    })
    await hooks.onFilesPending(tx, { workspaceId: row.workspaceId, submissionId: row.id, fileIds, reason: 'created' })
    await emit(tx, { workspaceId: row.workspaceId, submissionId: row.id, event: 'created', productId: product.id })
    return { outcome: 'created', submissionId: row.id, productId: product.id, fileCount }
  })
}

// ------------------------------------------------------------------------------------------------------------------- reading
export async function getSubmission(db: DbOrTx, workspaceId: string, id: string): Promise<SubmissionRow | null> {
  const [row] = await db.select().from(telegramSubmissions).where(and(eq(telegramSubmissions.id, id), eq(telegramSubmissions.workspaceId, workspaceId)))
  return row ?? null
}

/** The files of a submission in message order, for C03 (download) and the status screens. */
export async function listSubmissionFiles(db: DbOrTx, workspaceId: string, submissionId: string) {
  return db
    .select({
      id: telegramFiles.id, fileId: telegramFiles.fileId, fileUniqueId: telegramFiles.fileUniqueId, downloadState: telegramFiles.downloadState,
      lastError: telegramFiles.lastError, productImageId: telegramFiles.productImageId, messageId: telegramMessages.messageId,
    })
    .from(telegramFiles)
    .innerJoin(telegramMessages, eq(telegramMessages.id, telegramFiles.messageId))
    .where(and(eq(telegramMessages.submissionId, submissionId), eq(telegramMessages.workspaceId, workspaceId), eq(telegramFiles.workspaceId, workspaceId)))
    .orderBy(asc(telegramMessages.messageId), asc(telegramFiles.createdAt), asc(telegramFiles.id))
}
