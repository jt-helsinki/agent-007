// Time bounds for a streamed video upload (task C09). A body that stalls (no chunk for `idleMs`) or runs past the overall deadline is
// aborted: the source is destroyed (the socket is released), the temp file is removed by storage.put, and the caller's slot is freed.
import { PublicError } from './public-errors'

/** No chunk for this long aborts the upload (a dead or stalled client). */
export const VIDEO_IDLE_TIMEOUT_MS = 60_000
/** The overall deadline scales with the cap at a floor speed of 256 KiB/s, never below 5 minutes and never above 30 minutes. */
export const VIDEO_MIN_DEADLINE_MS = 5 * 60_000
export const VIDEO_MAX_DEADLINE_MS = 30 * 60_000
export const videoDeadlineMs = (maxBytes: number): number =>
  Math.min(VIDEO_MAX_DEADLINE_MS, Math.max(VIDEO_MIN_DEADLINE_MS, Math.ceil(maxBytes / (256 * 1024)) * 1000))

type Destroyable = AsyncIterable<Uint8Array> & { destroy?: (error?: Error) => unknown }

/**
 * Wraps a chunk source so that each read must finish within `idleMs` and the whole read within `deadlineMs`. On a timeout it destroys
 * the source and throws `PublicError('video_timeout', 408)`. Whatever ends the iteration (end, error, early return), the source is
 * destroyed and the timers are cleared.
 */
export async function* guardedBody(source: Destroyable, options: { idleMs: number; deadlineMs: number; state?: { timedOut: boolean } }): AsyncGenerator<Uint8Array> {
  // `storage.put` turns any error thrown by its source into a generic storage error, so the timeout is also recorded in `state` for the caller.
  const timeout = () => {
    if (options.state) options.state.timedOut = true
    return new PublicError('video_timeout', 408)
  }
  const iterator = source[Symbol.asyncIterator]()
  const started = Date.now()
  let timer: NodeJS.Timeout | undefined
  try {
    for (;;) {
      const left = options.deadlineMs - (Date.now() - started)
      if (left <= 0) throw timeout()
      const wait = Math.min(options.idleMs, left)
      const step = await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeout()), wait)
        }),
      ])
      clearTimeout(timer)
      if (step.done) return
      yield step.value
    }
  } finally {
    clearTimeout(timer)
    source.destroy?.()
    void Promise.resolve(iterator.return?.()).catch(() => undefined) // not awaited: a stalled source would never answer
  }
}

/**
 * Node's HTTP server cuts a request that takes longer than `requestTimeout` (default 300 s) to ARRIVE, body included, which would end
 * a legitimate large video upload on a slow link. `request.runtime.node.req.socket.server` is that server (srvx exposes the Node
 * request); its limit is raised to the upload deadline plus a minute, never lowered. A no-op when the request is not a Node one (tests).
 * Returns the value now in force, or null when no server was found.
 */
export function ensureRequestTimeout(request: Request, minimumMs: number): number | null {
  const server = (request as unknown as { runtime?: { node?: { req?: { socket?: { server?: { requestTimeout?: number } } } } } }).runtime?.node?.req?.socket?.server
  if (!server || typeof server.requestTimeout !== 'number') return null
  if (server.requestTimeout !== 0 && server.requestTimeout < minimumMs) server.requestTimeout = minimumMs
  return server.requestTimeout
}
