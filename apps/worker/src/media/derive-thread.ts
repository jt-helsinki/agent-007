// Runs INSIDE a worker_threads Worker (spawned by derive-pool.ts, one per derivation, then terminated): decodes the image with the
// jSquash WebAssembly codecs and makes the variants. Keeping this off the main thread means the event loop (Graphile's keepalives,
// the heartbeat, the ledger writes) never stalls while a 12 to 24 MP photo is decoded, and ending the thread returns the WebAssembly
// memory to the operating system (the codecs never give it back inside a process). Input and output cross the boundary as transferred
// buffers; errors cross as plain data (an `ImageRejectedError` reason, or a generic failure with no message).
import { parentPort, workerData } from 'node:worker_threads'
import { deriveImage } from '@marketplace/storage/derive'
import { ImageRejectedError } from '@marketplace/storage'

if (!parentPort) throw new Error('derive-thread must run as a worker thread')
const port = parentPort
try {
  const result = await deriveImage(workerData.bytes as Uint8Array)
  port.postMessage({ ok: true, result }, result.variants.map((v) => v.bytes.buffer as ArrayBuffer))
} catch (error) {
  port.postMessage(error instanceof ImageRejectedError ? { ok: false, kind: 'rejected', reason: error.reason } : { ok: false, kind: 'failed' })
}
