// Worker process (task I04): Graphile Worker on PostgreSQL, one replica. Entry point only: environment, signals, exit codes. The
// behaviour contract of the F03 skeleton is kept: fail fast without DATABASE_URL, redacted errors (never the connection string or
// password), SIGTERM/SIGINT stop gracefully (waiting for in-flight jobs up to WORKER_SHUTDOWN_TIMEOUT_MS) and exit 0,
// HEARTBEAT_FILE touched every HEARTBEAT_INTERVAL_MS (the container healthcheck reads its mtime; the database heartbeat is the
// `worker.heartbeat` setting). It connects as the app role, imports no auth code and needs no auth variable.
import pkg from '../package.json' with { type: 'json' }
import { describeError } from '@marketplace/db'
import { ConfigError, readSettings, type WorkerSettings } from './config.ts'
import { secretsOf, startWorker } from './worker.ts'

let settings: WorkerSettings
try {
  settings = readSettings()
} catch (error) {
  console.error(`worker: ${error instanceof ConfigError ? error.message : 'invalid configuration'}`)
  process.exit(1)
}
let stopping = false
const describe = (error: unknown) => describeError(error, secretsOf(settings.databaseUrl))

// Last-resort handlers: one scrubbed line (no stack, no URL), then exit 1 so the restart policy brings a clean process.
process.on('uncaughtException', (error) => {
  console.error('worker: uncaught exception:', describe(error))
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  console.error('worker: unhandled rejection:', describe(reason))
  process.exit(1)
})

let running: Awaited<ReturnType<typeof startWorker>> | undefined
try {
  running = await startWorker({
    settings,
    version: process.env.APP_VERSION ?? pkg.version,
    // The single-instance lock is gone: another worker could now start. Stop the runner (bounded) and exit 1.
    onLockLost: () => {
      stopping = true
      setTimeout(() => process.exit(1), 5000).unref()
      void (running ? running.stop() : Promise.resolve()).finally(() => process.exit(1))
    },
  })
} catch (error) {
  console.error('worker: startup failed:', describe(error))
  process.exit(1)
}

function stop(signal: string): void {
  if (stopping) return
  stopping = true
  console.log(`worker: ${signal} received, stopping`)
  // Last resort: never outlive the bound by much, whatever hangs.
  setTimeout(() => {
    console.error('worker: shutdown did not complete in time')
    process.exit(1)
  }, settings.shutdownTimeoutMs + 8000).unref()
  running?.stop().then(
    ({ clean }) => process.exit(clean ? 0 : 1),
    (error) => {
      console.error('worker: shutdown failed:', describe(error))
      process.exit(1)
    },
  )
}
process.once('SIGTERM', () => stop('SIGTERM'))
process.once('SIGINT', () => stop('SIGINT'))

// The queue loop ended on its own (a fatal Graphile error): do not linger half-alive, let the restart policy take over.
running?.done.then(
  () => {
    if (!stopping) {
      console.error('worker: queue loop ended unexpectedly')
      process.exit(1)
    }
  },
  (error) => {
    if (!stopping) {
      console.error('worker: queue loop failed:', describe(error))
      process.exit(1)
    }
  },
)
