// Off-event-loop image derivation with concurrency 1 (task C03; I03 review: "deriveImage is synchronous CPU work"). Each call starts
// ONE worker thread (`derive-thread.ts`), waits for its result and terminates it, so peak memory is one derivation at a time, the
// WebAssembly heap is freed on every call, and a crash or out-of-memory kill of the thread fails only that attempt (the job is
// retried). Calls are serialised by a promise chain per deriver; the process uses one shared instance (`threadDeriver`).
import { Worker, type ResourceLimits } from 'node:worker_threads'
import { ImageRejectedError, type ImageRejection } from '@marketplace/storage'
import type { DeriveResult } from '@marketplace/storage/derive'

/** The derivation function the handler calls; tests substitute their own. */
export type DeriveFn = (bytes: Uint8Array, options?: { signal?: AbortSignal }) => Promise<DeriveResult>

/** A derivation failure that retrying cannot fix is an `ImageRejectedError`; this is anything else (thread crash, out of memory, timeout): retry. */
export class DeriveInfrastructureError extends Error {
  readonly code: 'thread_failed' | 'timeout' | 'aborted' | 'out_of_memory'
  constructor(code: DeriveInfrastructureError['code']) {
    super(code)
    this.name = 'DeriveInfrastructureError'
    this.code = code
  }
}

// A literal `new URL('./x', import.meta.url)` would be treated as an asset by the bundler: build the name at run time. In the bundle
// (dist/index.js) the thread is the sibling dist/derive-thread.js (apps/worker/vite.config.ts builds both entries).
const threadFile = import.meta.url.endsWith('.ts') ? 'derive-thread.ts' : 'derive-thread.js'
const threadUrl = new URL(threadFile, import.meta.url)

/**
 * The V8 heap of the thread is capped (a bitmap lives in WebAssembly memory and typed arrays, outside this cap; those are bounded
 * by the pixel limit of inspectImage: about 16 to 19 bytes per pixel, docs/storage.md). The cap stops a runaway JS allocation.
 */
export const DEFAULT_THREAD_LIMITS: ResourceLimits = { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 }

export function createThreadDeriver(
  options: { timeoutMs?: number; resourceLimits?: ResourceLimits; /** Bounded wait for a terminated thread before the next derivation starts. */ terminateTimeoutMs?: number; /** Test hooks: another thread script and extra workerData. */ threadUrl?: URL; threadData?: Record<string, unknown> } = {},
): DeriveFn {
  const timeoutMs = options.timeoutMs ?? 120_000
  const terminateTimeoutMs = options.terminateTimeoutMs ?? 5_000
  let tail: Promise<void> = Promise.resolve()

  const once = (bytes: Uint8Array, signal?: AbortSignal): Promise<DeriveResult> =>
    new Promise<DeriveResult>((resolve, reject) => {
      if (signal?.aborted) return reject(new DeriveInfrastructureError('aborted'))
      // A private copy is transferred (the caller keeps its own bytes for the retry path).
      const input = new Uint8Array(bytes)
      // `env: {}` and `execArgv: []`: the thread gets no copy of the process environment (DATABASE_URL, secrets) and no inherited flags.
      const worker = new Worker(options.threadUrl ?? threadUrl, {
        workerData: { bytes: input, ...options.threadData }, transferList: [input.buffer as ArrayBuffer], resourceLimits: options.resourceLimits ?? DEFAULT_THREAD_LIMITS, env: {}, execArgv: [],
      })
      let settled = false
      // The thread is STOPPED (bounded wait) before the outcome is delivered, so the next derivation never starts while this one still holds memory.
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        const stopped = new Promise<void>((done) => {
          const bound = setTimeout(done, terminateTimeoutMs)
          worker.terminate().then(() => { clearTimeout(bound); done() }, () => { clearTimeout(bound); done() })
        })
        void stopped.then(action)
      }
      const timer = setTimeout(() => finish(() => reject(new DeriveInfrastructureError('timeout'))), timeoutMs)
      const onAbort = () => finish(() => reject(new DeriveInfrastructureError('aborted')))
      signal?.addEventListener('abort', onAbort, { once: true })
      worker.once('message', (m: { ok: true; result: DeriveResult } | { ok: false; kind: 'rejected'; reason: ImageRejection } | { ok: false; kind: 'failed' }) =>
        finish(() => (m.ok ? resolve(m.result) : m.kind === 'rejected' ? reject(new ImageRejectedError(m.reason)) : reject(new DeriveInfrastructureError('thread_failed')))),
      )
      worker.once('error', (error: Error & { code?: string }) =>
        finish(() => reject(new DeriveInfrastructureError(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'out_of_memory' : 'thread_failed'))),
      )
      worker.once('exit', () => finish(() => reject(new DeriveInfrastructureError('thread_failed'))))
    })

  return (bytes, callOptions = {}) => {
    const { signal } = callOptions
    const previous = tail
    let release!: () => void
    tail = new Promise<void>((resolve) => (release = resolve))
    return new Promise<DeriveResult>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DeriveInfrastructureError('aborted'))
        void previous.then(release)
        return
      }
      // A call queued behind a slow one is abandoned the moment its own signal aborts (a shutdown is not delayed by the call ahead).
      let cancelled = false
      const onAbort = () => {
        cancelled = true
        reject(new DeriveInfrastructureError('aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      void previous.then(() => {
        signal?.removeEventListener('abort', onAbort)
        if (cancelled) return release()
        once(bytes, signal).then(resolve, reject).finally(release)
      })
    })
  }
}

/** The process-wide deriver: every derivation in this worker goes through it, one at a time. */
export const threadDeriver: DeriveFn = createThreadDeriver()
