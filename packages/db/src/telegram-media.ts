// Telegram media data layer (task C03): the database half of the worker's media pipeline (apps/worker/src/tasks/media-*.ts).
// The decisions (file first, deterministic image id, late-arrival policy) are written up in docs/storage.md, *Media pipeline*.
//
// ORDER OF WRITES for one Telegram file (at-least-once safe): (1) the original is written to storage under a key that is a pure
// function of the telegram_files row (deterministic image id, below), (2) ONE transaction inserts the product_images row (state
// `pending`), links the telegram_files row, marks it `downloaded` and enqueues the derivation job. A crash before (2) leaves a file
// whose key the retry reuses (putIfAbsentVerified), so it never leaves a second original; a crash after (2) cannot happen half-way.
// "Acknowledged" (download_state = downloaded) therefore always means: the file is durable AND the row exists.
import { createHash } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { classifyEdit, latePartPolicy, type MediaKind } from '@marketplace/domain'
import type { Db, DbOrTx, Tx } from './client.ts'
import { recordAudit } from './audit.ts'
import { enqueueJob } from './jobs/enqueue.ts'
import { MAX_IMAGES_PER_PRODUCT } from './product-images.ts'
import { knownExportKeys } from './report-exports.ts'
import { FILE_ERROR_CANCELLED, FILE_ERROR_LATE, FILE_ERROR_PRODUCT_CLOSED, heldBackCode } from './telegram-file-errors.ts'
import { inTransaction } from './tx.ts'
import { productImages, products, telegramFiles, telegramMessages, telegramSubmissions } from './schema/index.ts'

/** Fixed namespace for the deterministic ids of this module (a random v4 UUID chosen once; never change it). */
const IMAGE_ID_NAMESPACE = '5d0c7a3e-9b1f-4c52-8e64-2f7a1b6d9c30'

/** RFC 4122 version 5 UUID of `name` in `namespace` (SHA-1). Pure. */
export function uuidV5(name: string, namespace: string = IMAGE_ID_NAMESPACE): string {
  const ns = Buffer.from(namespace.replaceAll('-', ''), 'hex')
  // Stryker disable next-line StringLiteral: an empty encoding name falls back to utf8, which is what is asked for
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest()
  hash[6] = (hash[6]! & 0x0f) | 0x50
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * The `product_images.id` (and so the storage key) of the image a telegram_files row becomes. A pure function of the row id: every
 * retry, duplicate delivery and concurrent run of the download job computes the same id, hence the same keys. Not guessable from
 * outside (the row id is a random v4 UUID that is never exposed; the namespace is fixed but the input is not known to anyone else).
 */
export const imageIdForTelegramFile = (telegramFileRowId: string): string => uuidV5(`telegram_file:${telegramFileRowId}`)

export type TelegramFileContext = {
  file: typeof telegramFiles.$inferSelect
  submissionId: string
  submissionState: string
  /** Null until the submission is finalised into a product (C02). */
  productId: string | null
  product: { status: string; reviewStatus: string; archivedAt: Date | null } | null
}

/** The file row, its submission and its product (workspace-scoped: another workspace's id is `null`, like an unknown id). */
export async function loadTelegramFileContext(db: DbOrTx, workspaceId: string, fileRowId: string): Promise<TelegramFileContext | null> {
  const [row] = await db
    .select({ file: telegramFiles, submissionId: telegramSubmissions.id, submissionState: telegramSubmissions.state, productId: telegramSubmissions.productId })
    .from(telegramFiles)
    .innerJoin(telegramMessages, and(eq(telegramMessages.id, telegramFiles.messageId), eq(telegramMessages.workspaceId, telegramFiles.workspaceId)))
    .innerJoin(telegramSubmissions, and(eq(telegramSubmissions.id, telegramMessages.submissionId), eq(telegramSubmissions.workspaceId, telegramFiles.workspaceId)))
    .where(and(eq(telegramFiles.id, fileRowId), eq(telegramFiles.workspaceId, workspaceId)))
  if (!row) return null
  let product: TelegramFileContext['product'] = null
  // Stryker disable next-line ConditionalExpression: without a product id the lookup below finds no row and the product stays null, the same answer
  if (row.productId) {
    const [p] = await db
      .select({ status: products.status, reviewStatus: products.reviewStatus, archivedAt: products.archivedAt })
      .from(products)
      .where(and(eq(products.id, row.productId), eq(products.workspaceId, workspaceId)))
    product = p ?? null
  }
  return { ...row, product }
}

/**
 * Late-arrival policy, a thin MAPPING of the single source of truth, `latePartPolicy` in `@marketplace/domain` (decided there, used by
 * C02 at intake): `attach_pending` attaches; `ignore` (a cancelled submission) is `submission_cancelled`; `needs_confirmation` is
 * `product_closed` when the product is archived or sold, `late_needs_confirmation` otherwise (approved, listed, ...). The file row
 * says why and the seller confirms through the Telegram flow (C06) or the web gallery. This function adds no rule of its own.
 *
 * `submissionState` defaults to `product_created`. The download job also runs for a file of a submission that still reads
 * `collecting` (an `/add` session whose product exists from the start): the product rules apply then, as for `product_created`. A
 * `failed` submission never receives files (decision L6) and is `product_closed`. Pure.
 */
export type AttachRefusal = typeof FILE_ERROR_LATE | typeof FILE_ERROR_CANCELLED | typeof FILE_ERROR_PRODUCT_CLOSED
// Stryker disable next-line StringLiteral: any state other than failed and discarded is mapped to product_created, so an empty default behaves like the named one
export function attachRefusal(product: NonNullable<TelegramFileContext['product']>, submissionState: string = 'product_created'): AttachRefusal | null {
  if (submissionState === 'failed') return FILE_ERROR_PRODUCT_CLOSED
  const state = submissionState === 'discarded' ? 'discarded' : 'product_created'
  const policy = latePartPolicy(state, { status: product.status, reviewStatus: product.reviewStatus, archived: product.archivedAt !== null })
  switch (policy) {
    case 'attach_pending':
      return null
    case 'ignore':
      return FILE_ERROR_CANCELLED
    // Stryker disable next-line StringLiteral: unreachable label (see the comment)
    case 'accept': // unreachable for the two states passed above; refuse rather than attach if the policy ever grows one
    case 'needs_confirmation':
      return heldBackCode({ status: product.status, archived: product.archivedAt !== null })
  }
}

/** A permanent refusal of the attach step; the caller records it on the file row and fails the job without retry. */
export class MediaAttachError extends Error {
  readonly code: AttachRefusal | 'too_many_images' | 'no_product' | 'file_not_found'
  constructor(code: MediaAttachError['code']) {
    super(code)
    this.name = 'MediaAttachError'
    this.code = code
  }
}

export type AttachInput = {
  workspaceId: string
  fileRowId: string
  /** From the stored original (inspectImage, sha256 of the bytes). */
  storageKey: string
  sha256: string
  mime: string
  bytes: number
  /** Task C09: `video` is stored as `uploaded` at once and NO derivation job is enqueued. Default `image`. */
  mediaKind?: MediaKind
  attempt: number
  correlationId?: string
  /** Jobs queued by this step: derivation of the new image. */
  deriveJob?: { queueName?: string; maxAttempts?: number }
}

/**
 * ONE transaction: lock the product, then the file row; re-check eligibility on the locked rows; insert the image (deterministic
 * id, state `pending`, last position, primary when first); link and acknowledge the file row; bump the product version (images are
 * content, same as the web upload); audit as worker/telegram; enqueue the derivation job. Idempotent: a file row that is already
 * linked returns `created: false` and changes nothing. Throws `MediaAttachError` for a permanent refusal (nothing is written).
 */
export async function attachTelegramImage(db: DbOrTx, input: AttachInput): Promise<{ imageId: string; created: boolean; productId: string }> {
  return inTransaction(db, async (tx: DbOrTx) => {
    // Product first, always (the lock order of product-images.ts); the product id is read unlocked from the submission.
    const preview = await loadTelegramFileContext(tx, input.workspaceId, input.fileRowId)
    if (!preview) throw new MediaAttachError('file_not_found')
    // Stryker disable next-line ConditionalExpression: the locked product lookup below also finds nothing for a missing id and throws the same no_product
    if (!preview.productId) throw new MediaAttachError('no_product')
    const [locked] = await tx
      .select({ id: products.id, status: products.status, reviewStatus: products.reviewStatus, archivedAt: products.archivedAt })
      .from(products)
      .where(and(eq(products.id, preview.productId), eq(products.workspaceId, input.workspaceId)))
      .for('update')
    // Stryker disable next-line ConditionalExpression,StringLiteral: only reachable when the product vanishes between the preview and the lock, which needs a concurrent delete (products are never deleted)
    if (!locked) throw new MediaAttachError('no_product')
    const [file] = await tx
      .select()
      .from(telegramFiles)
      .where(and(eq(telegramFiles.id, input.fileRowId), eq(telegramFiles.workspaceId, input.workspaceId)))
      .for('update')
    // Stryker disable next-line ConditionalExpression,StringLiteral: only reachable when the file row vanishes between the preview and the lock (rows are never deleted)
    if (!file) throw new MediaAttachError('file_not_found')
    const imageId = imageIdForTelegramFile(file.id)
    if (file.productImageId) return { imageId: file.productImageId, created: false, productId: locked.id }

    const refusal = attachRefusal(locked, preview.submissionState)
    if (refusal) throw new MediaAttachError(refusal)
    const existing = await tx.select({ position: productImages.position, isPrimary: productImages.isPrimary }).from(productImages).where(eq(productImages.productId, locked.id))
    if (existing.length >= MAX_IMAGES_PER_PRODUCT) throw new MediaAttachError('too_many_images')
    const position = existing.reduce((max, r) => Math.max(max, r.position + 1), 0)
    const [image] = await tx
      .insert(productImages)
      .values({
        id: imageId, workspaceId: input.workspaceId, productId: locked.id, storageKey: input.storageKey, sha256: input.sha256, mime: input.mime,
        bytes: input.bytes, mediaKind: input.mediaKind ?? 'image', position, isPrimary: input.mediaKind !== 'video' && !existing.some((r) => r.isPrimary), uploadState: input.mediaKind === 'video' ? 'uploaded' : 'pending', variants: [],
      })
      // Stryker disable next-line ObjectLiteral: do nothing on any conflict gives the same result as on this one unique key
      .onConflictDoNothing({ target: productImages.id })
      .returning({ id: productImages.id, isPrimary: productImages.isPrimary })
    // A row with this id that is not ours (a different product or workspace) cannot exist: the id derives from this file row.
    // Stryker disable next-line ConditionalExpression,StringLiteral: unreachable: the id derives from this file row, so no other row can hold it
    if (!image) throw new Error('image row already exists without being linked')
    // Stryker disable next-line ConditionalExpression,StringLiteral: a self-check of the domain classification: it cannot fire while that constant holds
    if (!classifyEdit(['images']).bumpsVersion) throw new Error('images must be a version-bumping field')
    const [bumped] = await tx
      .update(products)
      .set({ version: sql`${products.version} + 1` })
      .where(and(eq(products.id, locked.id), eq(products.workspaceId, input.workspaceId)))
      .returning({ version: products.version })
    await tx
      .update(telegramFiles)
      .set({ downloadState: 'downloaded', productImageId: imageId, attempts: Math.max(file.attempts, input.attempt), lastError: null, version: sql`${telegramFiles.version} + 1` })
      .where(eq(telegramFiles.id, file.id))
    await recordAudit(tx, {
      workspaceId: input.workspaceId, actor: { type: 'worker' }, source: 'telegram', correlationId: input.correlationId, action: 'product.image.add',
      targetType: 'product', targetId: locked.id,
      change: { imageId, kind: input.mediaKind ?? 'image', mime: input.mime, bytes: input.bytes, sha256: input.sha256, position, primary: image.isPrimary, derivatives: input.mediaKind === 'video' ? 'none' : 'pending', productVersion: bumped!.version, late: preview.submissionState !== 'collecting' },
    })
    // A video is an original only (decision #98): nothing to derive.
    if (input.mediaKind !== 'video') await enqueueJob(tx as Tx, {
      workspaceId: input.workspaceId, task: 'media.derive_image', payload: { workspaceId: input.workspaceId, imageId },
      jobKey: imageId, keyMode: 'unsafe_dedupe', queueName: input.deriveJob?.queueName, maxAttempts: input.deriveJob?.maxAttempts,
      entity: { type: 'product_image', id: imageId }, correlationId: input.correlationId,
    })
    return { imageId, created: true, productId: locked.id }
  })
}

/**
 * Bookkeeping of a download attempt that did not finish. `final` = the file row becomes `failed` (permanent error, or the last
 * attempt); otherwise it stays `pending` with the attempt count and a short reason code (never an error text, a URL or an id).
 * Never touches a file that is already `downloaded`.
 */
export async function recordTelegramFileFailure(db: DbOrTx, input: { workspaceId: string; fileRowId: string; attempt: number; code: string; final: boolean }): Promise<void> {
  await db
    .update(telegramFiles)
    .set({
      downloadState: input.final ? 'failed' : 'pending',
      attempts: sql`greatest(${telegramFiles.attempts}, ${input.attempt})`,
      lastError: input.code.slice(0, 100),
      version: sql`${telegramFiles.version} + 1`,
    })
    .where(and(eq(telegramFiles.id, input.fileRowId), eq(telegramFiles.workspaceId, input.workspaceId), sql`${telegramFiles.downloadState} <> 'downloaded'`))
}

/** Photo counts of one submission, for the seller's "N photos saved" message: only DURABLE files count as saved. */
export type TelegramPhotoCounts = { total: number; pending: number; downloaded: number; failed: number; imagesReady: number; imagesPending: number; imagesFailed: number }

export async function telegramPhotoCounts(db: DbOrTx, workspaceId: string, submissionId: string): Promise<TelegramPhotoCounts> {
  const res = await db.execute<{ total: number; pending: number; downloaded: number; failed: number; ready: number; img_pending: number; img_failed: number }>(sql`
    select count(*)::int as total,
      count(*) filter (where f.download_state = 'pending')::int as pending,
      count(*) filter (where f.download_state = 'downloaded')::int as downloaded,
      count(*) filter (where f.download_state = 'failed')::int as failed,
      count(*) filter (where i.upload_state = 'uploaded')::int as ready,
      count(*) filter (where i.upload_state = 'pending')::int as img_pending,
      count(*) filter (where i.upload_state = 'failed')::int as img_failed
    from telegram_files f
    join telegram_messages m on m.id = f.message_id and m.workspace_id = f.workspace_id
    left join product_images i on i.id = f.product_image_id and i.workspace_id = f.workspace_id
    where m.submission_id = ${submissionId} and f.workspace_id = ${workspaceId}`)
  const r = res.rows[0]
  // Stryker disable next-line OptionalChaining: an aggregate query always returns exactly one row, so the optional chaining never short-circuits
  return { total: r?.total ?? 0, pending: r?.pending ?? 0, downloaded: r?.downloaded ?? 0, failed: r?.failed ?? 0, imagesReady: r?.ready ?? 0, imagesPending: r?.img_pending ?? 0, imagesFailed: r?.img_failed ?? 0 }
}

/** Every storage key a database row refers to (originals, derivatives and, since RPT03, report export files): the `knownKeys` of the orphan report. */
export async function knownImageKeys(db: DbOrTx): Promise<Set<string>> {
  const rows = await db.select({ storageKey: productImages.storageKey, variants: productImages.variants }).from(productImages)
  const keys = new Set<string>()
  for (const row of rows) {
    keys.add(row.storageKey)
    // Stryker disable next-line ConditionalExpression: the column is a validated array; for any other value the loop would find no keys anyway
    if (Array.isArray(row.variants)) for (const v of row.variants as Array<{ key?: unknown }>) if (typeof v.key === 'string') keys.add(v.key)
  }
  for (const key of await knownExportKeys(db)) keys.add(key)
  return keys
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Download job handoff (C02 calls these; the worker's own follow-ups use `enqueueDownload`).

/** Queue of the downloads: serial (one at a time), so downloads cannot occupy the slots critical jobs need. Priority `low` (catalogue). */
export const DOWNLOAD_QUEUE = 'media:download'
export const DOWNLOAD_MAX_ATTEMPTS = 8

/** Enqueues ONE download job on the caller's transaction (jobKey = the file row id, plus an optional suffix for deliberate retries). */
export async function enqueueDownload(tx: Tx, input: { workspaceId: string; fileRowId: string; runAt?: Date; keySuffix?: string; correlationId?: string }): Promise<void> {
  await enqueueJob(tx, {
    workspaceId: input.workspaceId, task: 'media.download_file', payload: { workspaceId: input.workspaceId, fileRowId: input.fileRowId },
    jobKey: input.keySuffix ? `${input.fileRowId}:${input.keySuffix}` : input.fileRowId, queueName: DOWNLOAD_QUEUE, runAt: input.runAt,
    entity: { type: 'telegram_file', id: input.fileRowId }, correlationId: input.correlationId,
  })
}

/**
 * The seam C02 calls INSIDE its own transaction, after the product exists: enqueues a download job for every `pending` file of the
 * submission (or only `onlyFileIds`, for the late-attach path: the ids of the rows it just inserted). Call it from `finaliseSubmission`
 * when it reports `created` and when a late part reaches a closed session (`session_closed`), and from `recordIncomingMessage` for a
 * `late_attached` message. Idempotent: same jobKey (the file row id), so a repeat updates the pending job instead of adding a second.
 * Returns the file row ids enqueued. A submission without a product yields nothing (the files wait; nothing is lost).
 */
export async function enqueueFileDownloads(tx: Tx, workspaceId: string, submissionId: string, options: { onlyFileIds?: readonly string[]; correlationId?: string } = {}): Promise<string[]> {
  const [submission] = await tx
    .select({ productId: telegramSubmissions.productId })
    .from(telegramSubmissions)
    .where(and(eq(telegramSubmissions.id, submissionId), eq(telegramSubmissions.workspaceId, workspaceId)))
  if (!submission?.productId) return []
  // Stryker disable next-line ConditionalExpression: an empty inArray list selects nothing, so the early return is an optimisation
  if (options.onlyFileIds && options.onlyFileIds.length === 0) return []
  const rows = await tx
    .select({ id: telegramFiles.id })
    .from(telegramFiles)
    .innerJoin(telegramMessages, and(eq(telegramMessages.id, telegramFiles.messageId), eq(telegramMessages.workspaceId, telegramFiles.workspaceId)))
    .where(
      and(
        eq(telegramMessages.submissionId, submissionId), eq(telegramFiles.workspaceId, workspaceId), eq(telegramFiles.downloadState, 'pending'),
        options.onlyFileIds ? inArray(telegramFiles.id, [...options.onlyFileIds]) : undefined,
      ),
    )
    .orderBy(telegramFiles.createdAt, telegramFiles.id)
  for (const row of rows) await enqueueDownload(tx, { workspaceId, fileRowId: row.id, correlationId: options.correlationId })
  return rows.map((r) => r.id)
}

/** Failure reasons a person may retry (transient classes). Everything else (`late_needs_confirmation`, `product_closed`, `too_many_images`, `image_deleted`, `submission_cancelled`, rejected images) is a decision or a fact, not a fault. */
export const RETRYABLE_REASON = /^(retries_exhausted:|network$|timeout$|rate_limited$|server_error$|internal$|storage_)/

/**
 * Deliberate retry of a failed file (a Telegram "retry" command or an operator): only from `failed` with a retryable-class reason.
 * Resets the row to `pending` (attempts 0) and enqueues a NEW job (jobKey suffix = the new row version, so the exhausted job's key does
 * not interfere).
 */
export async function retryTelegramFile(db: DbOrTx, workspaceId: string, fileRowId: string): Promise<'enqueued' | 'not_found' | 'not_failed' | 'not_retryable'> {
  return inTransaction(db, async (tx) => {
    const [file] = await tx.select().from(telegramFiles).where(and(eq(telegramFiles.id, fileRowId), eq(telegramFiles.workspaceId, workspaceId))).for('update')
    if (!file) return 'not_found'
    if (file.downloadState !== 'failed') return 'not_failed'
    if (!file.lastError || !RETRYABLE_REASON.test(file.lastError)) return 'not_retryable'
    const [row] = await tx
      .update(telegramFiles)
      .set({ downloadState: 'pending', attempts: 0, lastError: null, version: sql`${telegramFiles.version} + 1` })
      .where(eq(telegramFiles.id, file.id))
      .returning({ version: telegramFiles.version })
    await enqueueDownload(tx as Tx, { workspaceId, fileRowId, keySuffix: `r${row!.version}` })
    return 'enqueued'
  })
}

/**
 * Repairs media stranded without a live job (a crash that killed the process before the job could finish and the queue lost it, an
 * out-of-memory kill of the whole worker, a restored database): `pending` files of finalised submissions with no queued or running
 * download job, and `pending` images with no queued or running derive job, get a fresh job. Younger than `minAgeMs` (default 60 s) is
 * left alone (an enqueue may be in flight). OPS01 should call this on a schedule and after a restore; it is safe to repeat.
 */
export async function reconcileStrandedMedia(db: Db, options: { minAgeMs?: number } = {}): Promise<{ downloads: string[]; derives: string[] }> {
  const minAge = Math.max(0, options.minAgeMs ?? 60_000)
  return db.transaction(async (tx) => {
    const files = await tx.execute<{ id: string; workspace_id: string }>(sql`
      select f.id, f.workspace_id from telegram_files f
      join telegram_messages m on m.id = f.message_id and m.workspace_id = f.workspace_id
      join telegram_submissions s on s.id = m.submission_id and s.workspace_id = f.workspace_id
      where f.download_state = 'pending' and s.product_id is not null and f.updated_at <= now() - (${minAge}::bigint * interval '1 millisecond')
        and not exists (select 1 from job_records j where j.job_type = 'media.download_file' and j.entity_id = f.id and j.status in ('queued', 'running'))
      order by f.created_at, f.id`)
    const images = await tx.execute<{ id: string; workspace_id: string }>(sql`
      select i.id, i.workspace_id from product_images i
      where i.upload_state = 'pending' and i.media_kind = 'image' and i.created_at <= now() - (${minAge}::bigint * interval '1 millisecond')
        and not exists (select 1 from job_records j where j.job_type = 'media.derive_image' and j.entity_id = i.id and j.status in ('queued', 'running'))
      order by i.created_at, i.id`)
    // Stryker disable next-line StringLiteral: the time-based suffix only keeps the key apart from an old exhausted job; with no live job the plain key would also enqueue
    for (const f of files.rows) await enqueueDownload(tx, { workspaceId: f.workspace_id, fileRowId: f.id, keySuffix: `s${Date.now()}` })
    for (const i of images.rows) {
      await enqueueJob(tx, {
        workspaceId: i.workspace_id, task: 'media.derive_image', payload: { workspaceId: i.workspace_id, imageId: i.id }, jobKey: `${i.id}:s${Date.now()}`,
        queueName: 'media:derive', entity: { type: 'product_image', id: i.id },
      })
    }
    return { downloads: files.rows.map((r) => r.id), derives: images.rows.map((r) => r.id) }
  })
}
