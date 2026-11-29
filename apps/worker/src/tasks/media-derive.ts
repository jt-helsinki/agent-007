// media.derive_image (task C03): makes the thumbnail and web variants of one stored original and records the outcome.
//
// Readiness rule (decided here, documented in docs/storage.md): an image is READY for the gallery and for listings exactly when
// `upload_state = 'uploaded'`, which this handler (and the web upload path) sets together with a non-empty `variants`. `pending` =
// original stored, derivatives not made yet (UI: processing); `failed` = the original is kept, derivation gave up (UI: derivatives
// failed). The original file is never touched or deleted by this task.
//
// The CPU/WebAssembly work runs in a worker thread (media/derive-pool.ts), one at a time, so the event loop stays responsive and the
// WebAssembly memory is returned when the thread ends. Everything here is idempotent: derivative keys are fixed by the image id and
// written with `putIfAbsentVerified`; an `uploaded` image is a no-op.
import { getProductImage, NonRetryableError, parseImageVariants, setImageDerivatives } from '@marketplace/db'
import { ImageRejectedError, StorageError } from '@marketplace/storage'
import { storeDerivatives } from '@marketplace/storage/derive'
import { DeriveInfrastructureError } from '../media/derive-pool.ts'
import type { TaskHandler } from './types.ts'

/** Graphile named queue: its jobs run one at a time (defence in depth next to the in-process mutex of the deriver). */
export const DERIVE_QUEUE = 'media:derive'

const readAll = async (stream: AsyncIterable<unknown>): Promise<Buffer> => {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks)
}

export const mediaDeriveImage: TaskHandler<'media.derive_image'> = async ({ workspaceId, imageId }, context) => {
  const { db, services } = context
  const image = await getProductImage(db, workspaceId, imageId) // scoped by workspace: another workspace's id is "not found"
  if (!image) throw new NonRetryableError('image_not_found')
  if (image.uploadState === 'uploaded' && parseImageVariants(image.variants).length > 0) {
    context.log('already derived')
    return
  }
  if (!services.storage) throw new Error('storage is not configured')
  const storage = services.storage

  /** Records the final failure on the row (the original stays) and returns the error to throw. */
  const giveUp = async (reason: string, permanent: boolean, cause: Error): Promise<Error> => {
    // never overwrites an image another run already finished (`uploaded`)
    await setImageDerivatives(db, { workspaceId, imageId, variants: [], uploadState: 'failed', onlyIfNotUploaded: true })
    context.log(`derivation failed: ${reason}`)
    return permanent ? new NonRetryableError(`derive_${reason}`) : cause
  }

  let bytes: Buffer
  try {
    const { stream } = await storage.get(image.storageKey, { verifySha256: image.sha256 })
    bytes = await readAll(stream)
  } catch (error) {
    // A missing or altered original will not heal by waiting. Anything else (I/O) is retried.
    if (error instanceof StorageError && (error.code === 'not_found' || error.code === 'checksum_mismatch')) throw await giveUp(`original_${error.code}`, true, error)
    if (context.attempt >= context.maxAttempts) throw await giveUp('original_unreadable', false, new Error('derivation failed: original_unreadable'))
    throw new Error('derivation failed: original_unreadable')
  }

  let derived
  try {
    derived = await services.derive(bytes, { signal: context.abortSignal })
  } catch (error) {
    if (error instanceof ImageRejectedError) throw await giveUp(`rejected_${error.reason}`, true, error)
    const code = error instanceof DeriveInfrastructureError ? error.code : 'failed'
    const retryable = new Error(`derivation failed: ${code}`)
    if (context.attempt >= context.maxAttempts) throw await giveUp(code, false, retryable)
    throw retryable
  }

  let stored
  try {
    stored = await storeDerivatives(storage, { workspaceId, productId: image.productId, imageId, derived: derived.variants })
  } catch (error) {
    // An existing derivative with different bytes (a codec upgrade changed the output) is never overwritten: fail for good, keep the original.
    if (error instanceof StorageError && error.code === 'checksum_mismatch') throw await giveUp('derivative_differs', true, error)
    if (context.attempt >= context.maxAttempts) throw await giveUp('store_failed', false, new Error('derivation failed: store_failed'))
    throw new Error('derivation failed: store_failed')
  }
  try {
    // Never replaces an image that another run (a duplicate delivery) already finished: the guard makes this a no-op then.
    const row = await setImageDerivatives(db, { workspaceId, imageId, variants: stored.variants, uploadState: 'uploaded', onlyIfNotUploaded: true })
    if (!row) {
      const current = await getProductImage(db, workspaceId, imageId)
      if (current) {
        context.log('already derived by another run')
        return // the files are the same keys with the same hashes the winner wrote: keep them
      }
      // The image was deleted while we worked: remove what THIS attempt created and fail for good.
      for (const key of stored.created) await storage.delete(key).catch(() => undefined)
      throw new NonRetryableError('image_not_found')
    }
  } catch (error) {
    if (error instanceof NonRetryableError) throw error
    // The row did not take the result: remove only what THIS attempt created so a retry starts clean (it may even differ after an upgrade).
    for (const key of stored.created) await storage.delete(key).catch(() => undefined)
    throw error
  }
  context.log(`derivatives stored (${stored.variants.length})`)
}
