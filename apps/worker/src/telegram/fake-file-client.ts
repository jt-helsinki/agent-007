// In-memory TelegramFileClient for tests (task C03). Files are registered by id; failures can be scripted per call; every call is
// counted. Not used by the production worker.
import { Readable } from 'node:stream'
import { TelegramFileError, type TelegramFile, type TelegramFileClient } from './file-client.ts'

export type FakeFile = {
  bytes: Uint8Array
  /** What `getFile` reports as the size; default is the real length, `null` models a missing size, another number a lying one. */
  declaredSize?: number | null
  /** Stream the bytes in chunks of this size (default 16 KiB). */
  chunkSize?: number
  /** Called between chunks (a hook to make the stream slow or to simulate a crash mid-download). */
  onChunk?: (index: number) => void | Promise<void>
}

export class FakeTelegramFileClient implements TelegramFileClient {
  readonly files = new Map<string, FakeFile>()
  /** Errors thrown by the next `getFile` calls, one per call (consumed in order). */
  readonly script: Array<TelegramFileError | Error> = []
  calls = 0
  /** Calls in flight right now and the most there ever were (for concurrency tests). */
  active = 0
  maxActive = 0

  add(fileId: string, bytes: Uint8Array, extra: Omit<FakeFile, 'bytes'> = {}): this {
    this.files.set(fileId, { bytes, ...extra })
    return this
  }

  /** Parks the next `getFile` until its signal aborts (a client that never answers). */
  hangNext = false
  /** Every maxBytes the worker passed. */
  readonly maxBytesSeen: number[] = []

  async getFile(fileId: string, options: { signal?: AbortSignal; maxBytes?: number } = {}): Promise<TelegramFile> {
    if (options.maxBytes !== undefined) this.maxBytesSeen.push(options.maxBytes)
    this.calls++
    this.active++
    this.maxActive = Math.max(this.maxActive, this.active)
    try {
      await Promise.resolve()
      options.signal?.throwIfAborted()
      if (this.hangNext) {
        this.hangNext = false
        await new Promise<never>((_, reject) => options.signal?.addEventListener('abort', () => reject(new TelegramFileError('timeout')), { once: true }))
      }
      const planned = this.script.shift()
      if (planned) throw planned
      const file = this.files.get(fileId)
      if (!file) throw new TelegramFileError('not_found')
      const size = file.declaredSize === undefined ? file.bytes.byteLength : file.declaredSize
      const chunk = file.chunkSize ?? 16 * 1024
      async function* chunks() {
        let index = 0
        for (let at = 0; at < file!.bytes.byteLength; at += chunk) {
          await file!.onChunk?.(index++)
          yield Buffer.from(file!.bytes.subarray(at, at + chunk))
        }
      }
      return { size, stream: Readable.from(chunks(), { objectMode: false }) }
    } finally {
      this.active--
    }
  }
}
