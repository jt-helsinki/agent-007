// media.download_file (task C03): one Telegram file -> a private original in storage + a `pending` product image row.
//
// IDEMPOTENT by construction. The image id (and with it the storage key) is a pure function of the telegram_files row id, so a retry, a
// duplicate delivery or two concurrent runs all write the SAME key; `putIfAbsentVerified` makes the second write a checksum-verified
// no-op. FILE FIRST, ROW SECOND (docs/storage.md, *Media pipeline*): the row needs the sha256 and size of bytes that do not exist
// until they are downloaded, and the image columns are immutable, so a row cannot be written first. A crash between the two leaves a
// file the retry adopts; the single transaction in `attachTelegramImage` then inserts the row, links and acknowledges the file row
// and enqueues derivation. Nothing says "downloaded" before the original is durable AND the row exists.
//
// BOUNDED: an overall deadline (default 90 s) covers getFile and the whole body, plus an idle timeout (30 s without a chunk); the
// stream is destroyed on either. Memory: one buffer grown to the file size (never a chunk list plus a concat copy); downloads run on a
// serial queue (`media:download`), so at most one is in memory at a time.
import { createHash } from 'node:crypto'
import type { Readable } from 'node:stream'
import {
  attachRefusal, attachTelegramImage, DOWNLOAD_MAX_ATTEMPTS, DOWNLOAD_QUEUE, enqueueDownload, FILE_ERROR_LATE, FILE_ERROR_PRODUCT_CLOSED, notifyHeldBack, imageIdForTelegramFile, loadTelegramFileContext,
  MediaAttachError, NonRetryableError, recordTelegramFileFailure, type Db,
} from '@marketplace/db'
import {
  DEFAULT_IMAGE_LIMITS, ImageRejectedError, inspectImage, inspectVideo, originalKey, putIfAbsentVerified, StorageError, TELEGRAM_VIDEO_MAX_BYTES, VideoRejectedError,
} from '@marketplace/storage'
import { TelegramFileError } from '../telegram/file-client.ts'
import type { WorkerServices } from '../media/services.ts'
import { DERIVE_QUEUE } from './media-derive.ts'
import type { TaskContext, TaskHandler } from './types.ts'

/** Never above the shared image limit (25 MiB); Telegram's own cap for bot downloads is 20 MB. */
export const MEDIA_MAX_BYTES = DEFAULT_IMAGE_LIMITS.maxBytes
/** Task C09: a VIDEO from Telegram is capped at the Bot API download limit (20 MiB); the buffer is still one allocation, one download at a time. */
export const VIDEO_MAX_BYTES = TELEGRAM_VIDEO_MAX_BYTES
export const DEFAULT_DOWNLOAD_DEADLINE_MS = 90_000
export const DEFAULT_DOWNLOAD_IDLE_MS = 30_000
/** While the real Telegram client is not wired (C01) the job waits this long between looks, without using an attempt. */
export const UNCONFIGURED_RECHECK_MS = 60 * 60 * 1000
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000

const aborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    const fail = () => reject(new TelegramFileError('timeout'))
    if (signal.aborted) fail()
    else signal.addEventListener('abort', fail, { once: true })
  })

/**
 * Reads the stream to the end into ONE buffer (sized from the declared length when it is sane, grown by doubling otherwise, never
 * above `maxBytes`). Aborts as soon as more than `maxBytes` arrive, when `signal` fires, or when no chunk arrives for `idleMs`; the
 * stream is destroyed in every failure.
 */
export async function readCapped(stream: Readable, maxBytes: number, declared: number | null, signal: AbortSignal, idleMs: number): Promise<Buffer> {
  let buffer = Buffer.allocUnsafe(declared !== null && declared > 0 && declared <= maxBytes ? declared : Math.min(maxBytes, 1024 * 1024))
  let total = 0
  const iterator = stream[Symbol.asyncIterator]()
  const gone = aborted(signal)
  gone.catch(() => undefined)
  try {
    for (;;) {
      let idle: NodeJS.Timeout | undefined
      const stalled = new Promise<never>((_, reject) => {
        idle = setTimeout(() => reject(new TelegramFileError('timeout')), idleMs)
      })
      stalled.catch(() => undefined)
      let step: IteratorResult<unknown>
      try {
        step = await Promise.race([iterator.next(), gone, stalled])
      } finally {
        clearTimeout(idle)
      }
      if (step.done) break
      const part = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value as Uint8Array)
      if (total + part.byteLength > maxBytes) throw new NonRetryableError('too_large')
      if (total + part.byteLength > buffer.byteLength) {
        const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(buffer.byteLength * 2, total + part.byteLength)))
        buffer.copy(grown, 0, 0, total)
        buffer = grown
      }
      part.copy(buffer, total)
      total += part.byteLength
    }
  } catch (error) {
    stream.destroy()
    throw error
  }
  return buffer.subarray(0, total)
}

type Failure = { code: string; permanent: boolean; error: Error; retryAfterMs?: number }

/** Turns whatever went wrong into a short code and a verdict. Codes are fixed words: no ids, URLs or messages. */
function classify(error: unknown): Failure {
  if (error instanceof NonRetryableError) return { code: error.message.replace(/[^a-z_]/g, '').slice(0, 60) || 'permanent', permanent: true, error }
  if (error instanceof TelegramFileError) {
    return error.retryable
      ? { code: error.code, permanent: false, error: new Error(`telegram download failed: ${error.code}`), retryAfterMs: error.retryAfterMs }
      : { code: error.code, permanent: true, error: new NonRetryableError(`telegram_${error.code}`) }
  }
  if (error instanceof ImageRejectedError) return { code: error.reason, permanent: true, error: new NonRetryableError(`image_rejected_${error.reason}`) }
  if (error instanceof VideoRejectedError) return { code: `video_${error.reason}`, permanent: true, error: new NonRetryableError(`video_rejected_${error.reason}`) }
  if (error instanceof MediaAttachError) return { code: error.code, permanent: true, error: new NonRetryableError(error.code) }
  if (error instanceof StorageError && error.code === 'checksum_mismatch') {
    return { code: 'original_differs', permanent: true, error: new NonRetryableError('stored_original_differs') }
  }
  // Anything else (a library error that may quote a URL, token or file id) is reduced to a fixed word.
  const code = error instanceof StorageError ? `storage_${error.code}` : 'internal'
  return { code, permanent: false, error: new Error(`media download failed: ${code}`) }
}

/** Codes that mean "held back, ask the seller" (not `submission_cancelled`: a cancel is a decision of the seller). */
const HELD_BACK_CODES: ReadonlySet<string> = new Set([FILE_ERROR_LATE, FILE_ERROR_PRODUCT_CLOSED])

/**
 * A file refused at attach time because the product stopped being a draft after the photo was accepted (approved, listed, archived or
 * sold while the download waited, or an `/add` session whose product changed) is HELD BACK, never silently dropped: the seller gets the
 * same notification as for a photo that arrives late (`notifyHeldBack`: one per submission, deduplicated). `recordFailure` writes the
 * failed state in the SAME transaction, so "failed without a notification" cannot be left behind by a crash or an error here.
 */
async function notifyHeldBackFile(db: Db, services: WorkerServices, workspaceId: string, fileRowId: string, record?: { attempt: number; code: string }): Promise<void> {
  const notify = services.notifyHeldBack ?? notifyHeldBack
  await db.transaction(async (tx) => {
    if (record) await recordTelegramFileFailure(tx, { workspaceId, fileRowId, attempt: record.attempt, code: record.code, final: true })
    const loaded = await loadTelegramFileContext(tx, workspaceId, fileRowId)
    if (loaded?.productId) await notify(tx, workspaceId, loaded.submissionId, loaded.productId)
  })
}

export const mediaDownloadFile: TaskHandler<'media.download_file'> = async ({ workspaceId, fileRowId }, context: TaskContext) => {
  const { db, services } = context
  try {
    const loaded = await loadTelegramFileContext(db, workspaceId, fileRowId)
    // Another workspace's id and an unknown id look the same: nothing to do, never retry.
    if (!loaded) throw new NonRetryableError('file_not_found')
    const { file } = loaded
    if (file.downloadState === 'downloaded' && file.productImageId) {
      // Duplicate delivery of finished work: nothing to download. (Derivation was enqueued in the same transaction as the link.)
      context.log('already downloaded')
      return
    }
    if (file.downloadState === 'failed') {
      // A failed file is a recorded decision or fact (including `image_deleted`): a duplicate job must not undo it. A deliberate retry
      // goes through `retryTelegramFile`, which resets the row to pending first.
      // A held-back file whose notification never got written (an earlier version, a crash window) is repaired here; the dedup key makes
      // this a no-op when it exists.
      if (file.lastError && HELD_BACK_CODES.has(file.lastError)) await notifyHeldBackFile(db, services, workspaceId, fileRowId)
      context.log('file already failed; nothing to do')
      return
    }
    // The submission is finalised into a product by C02; until then there is nowhere to put the file. Retry with backoff (C02 enqueues
    // this job after creating the product, so this is the rare race, not the normal path).
    if (!loaded.productId || !loaded.product) throw new Error('submission has no product yet')
    const refusal = attachRefusal(loaded.product, loaded.submissionState)
    if (refusal) throw new MediaAttachError(refusal)
    if (services.telegramFiles.configured === false) {
      // Placeholder client (C01 not wired): do not burn attempts into a terminal failure. Finish this job, leave the file row untouched
      // and look again later with a follow-up job on the same key.
      await db.transaction((tx) => enqueueDownload(tx, { workspaceId, fileRowId, runAt: new Date(Date.now() + UNCONFIGURED_RECHECK_MS), correlationId: context.correlationId ?? undefined }))
      context.log('telegram file client not configured; rechecking in 1 h')
      return
    }
    if (!services.storage) throw new Error('storage is not configured')

    const timeouts = services.downloadTimeouts ?? { deadlineMs: DEFAULT_DOWNLOAD_DEADLINE_MS, idleMs: DEFAULT_DOWNLOAD_IDLE_MS }
    // The worker's own abort (shutdown) and the deadline both end the download; a client that ignores the signal is still cut off.
    const signal = AbortSignal.any([context.abortSignal, AbortSignal.timeout(timeouts.deadlineMs)])
    const gone = aborted(signal)
    gone.catch(() => undefined)
    // The kind was fixed at intake from the message (photo / image document / video / video document); it only chooses the size cap and
    // the inspector. The BYTES still decide validity: a file that is not what it was announced as fails inspection below.
    const isVideo = file.mediaKind === 'video'
    const maxBytes = isVideo ? VIDEO_MAX_BYTES : MEDIA_MAX_BYTES
    const remote = await Promise.race([services.telegramFiles.getFile(file.fileId, { signal, maxBytes }), gone])
    if (remote.size !== null && remote.size > maxBytes) {
      remote.stream.destroy()
      throw new NonRetryableError('too_large')
    }
    const bytes = await readCapped(remote.stream, maxBytes, remote.size, signal, timeouts.idleMs)
    // Type by magic bytes and size. Images: also pixel limit and completeness (SVG, GIF, HTML, animated WebP and bombs are refused here,
    // before storage). Videos (decision #98): container signature (mp4, mov, webm) and size only; nothing is parsed or derived.
    const info = isVideo ? inspectVideo(bytes, { maxBytes: VIDEO_MAX_BYTES }) : inspectImage(bytes, DEFAULT_IMAGE_LIMITS)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const imageId = imageIdForTelegramFile(file.id)
    const key = originalKey({ workspaceId, productId: loaded.productId, imageId, ext: info.ext })
    // The original is durable (fsynced, hash-verified) before the database hears about it.
    await putIfAbsentVerified(services.storage, key, bytes, sha256)
    const attached = await attachTelegramImage(db, {
      workspaceId, fileRowId, storageKey: key, sha256, mime: info.mime, bytes: bytes.byteLength, mediaKind: isVideo ? 'video' : 'image', attempt: context.attempt,
      correlationId: context.correlationId ?? undefined, deriveJob: { queueName: DERIVE_QUEUE },
    })
    context.log(attached.created ? (isVideo ? 'original stored, no derivation (video)' : 'original stored, derivation queued') : 'already attached')
  } catch (error) {
    const failure = classify(error)
    const exhausted = !failure.permanent && context.attempt >= context.maxAttempts
    if (!failure.permanent && !exhausted && failure.retryAfterMs !== undefined) {
      // A rate limit names its own wait: finish this job and enqueue the follow-up at that time (Graphile's backoff would guess). The
      // attempt count lives on the file row so a client that keeps answering 429 still ends (`retries_exhausted`).
      const loaded = await loadTelegramFileContext(db, workspaceId, fileRowId).catch(() => null)
      const used = Math.max(loaded?.file.attempts ?? 0, context.attempt - 1) + 1
      if (used < DOWNLOAD_MAX_ATTEMPTS) {
        const waitMs = Math.min(Math.max(failure.retryAfterMs, 1000), MAX_RETRY_AFTER_MS)
        await recordTelegramFileFailure(db, { workspaceId, fileRowId, attempt: used, code: failure.code, final: false }).catch(() => undefined)
        await db
          .transaction((tx) => enqueueDownload(tx, { workspaceId, fileRowId, runAt: new Date(Date.now() + waitMs), keySuffix: `a${used}`, correlationId: context.correlationId ?? undefined }))
          .then(() => context.log(`rate limited; follow-up in ${Math.round(waitMs / 1000)} s`))
        return
      }
    }
    if (failure.permanent && !exhausted && HELD_BACK_CODES.has(failure.code)) {
      // ONE transaction: the failed state and the notification. If it fails the file stays `pending` and the job is retried.
      await notifyHeldBackFile(db, services, workspaceId, fileRowId, { attempt: context.attempt, code: failure.code }).catch(() => {
        throw new Error('held-back bookkeeping failed')
      })
      throw failure.error
    }
    // Best effort: a failed bookkeeping write must not hide the real outcome (the job is retried or failed either way).
    await recordTelegramFileFailure(db, { workspaceId, fileRowId, attempt: context.attempt, code: exhausted ? `retries_exhausted:${failure.code}` : failure.code, final: failure.permanent || exhausted }).catch(() => undefined)
    throw failure.error
  }
}
