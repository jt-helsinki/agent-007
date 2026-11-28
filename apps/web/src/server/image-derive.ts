import type { DerivedVariant } from '@marketplace/storage/derive'
import { DEFAULT_IMAGE_LIMITS, type ImageLimits } from '@marketplace/storage'
import { PublicError } from './public-errors'

/**
 * Limits of the WEB upload path. Derivation allocates about 96 MB plus 16 to 19 bytes per input pixel (docs/storage.md, measured), and
 * the web container has a 512 MB limit, so the web path accepts at most 20 MiB and 12.5 million pixels (a 4032x3024 phone photo is 12.2 MP;
 * 12.0 would refuse the most common 12 MP phone) while the shared limit stays 24 MP for the worker. Larger photos are refused with
 * `dimensions_too_large`, never stored.
 */
export const WEB_IMAGE_LIMITS: ImageLimits = { ...DEFAULT_IMAGE_LIMITS, maxBytes: 20 * 1024 * 1024, maxPixels: 12_500_000 }

/** One derivation at a time per process (mutex of 1); at most this many uploads may wait for it, the rest get 503 `busy`. */
export const MAX_QUEUED_DERIVATIONS = 2

export type DeriveFn = (bytes: Uint8Array) => Promise<DerivedVariant[]>

let tail: Promise<unknown> = Promise.resolve()
let waiting = 0

/** Runs `job` after every earlier one finished (process-wide). Refuses with `busy` when too many are already waiting. */
export function withDeriveLock<T>(job: () => Promise<T>): Promise<T> {
  if (waiting >= MAX_QUEUED_DERIVATIONS + 1) throw new PublicError('busy', 503)
  waiting++
  const run = tail.then(job, job)
  tail = run.then(() => undefined, () => undefined).finally(() => {
    waiting--
  })
  return run
}

/**
 * Production derivation: loads the codecs lazily (WebAssembly, `@marketplace/storage/derive`, never imported at module load or
 * from the package root), under the mutex, with the web pixel cap.
 */
export const deriveForWeb: DeriveFn = (bytes) =>
  withDeriveLock(async () => {
    const { deriveImage } = await import('@marketplace/storage/derive')
    return (await deriveImage(bytes, { limits: WEB_IMAGE_LIMITS })).variants
  })
