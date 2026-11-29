// A stand-in derivation thread for the pool tests. workerData (besides `bytes`): `slowMs` blocks this thread synchronously (like real
// decoding), `marker` writes a file when the thread starts and again, after the block, when it finishes (a forcibly stopped thread
// never writes the second one), `mode` = 'oom' allocates until the heap limit, 'throw' throws an uncaught error.
import { appendFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'

const data = workerData as { slowMs?: number; marker?: string; mode?: string }
if (data.marker) appendFileSync(data.marker, 'started\n')
if (data.mode === 'throw') throw new Error('uncaught in thread')
if (data.mode === 'oom') {
  const hog: number[][] = []
  for (;;) hog.push(new Array(1_000_000).fill(1))
}
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, data.slowMs ?? 300)
if (data.marker) appendFileSync(data.marker, 'finished\n')
parentPort!.postMessage({ ok: true, result: { source: { mime: 'image/png', width: 1, height: 1, ext: 'png' }, variants: [] } })
