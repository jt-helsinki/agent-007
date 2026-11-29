// Reports whether the thread can see a process environment variable: width 1 = visible, 0 = not.
import { parentPort } from 'node:worker_threads'

parentPort!.postMessage({ ok: true, result: { source: { mime: 'image/png', width: process.env.C03_SECRET_PROBE ? 1 : 0, height: 1, ext: 'png' }, variants: [] } })
