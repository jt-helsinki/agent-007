// Worker skeleton (task F03). Proves the process starts, reaches the database, reports liveness and stops
// cleanly. Real jobs, schedules and Telegram polling come in I04 (Graphile Worker); nothing here is a job.
// Runs directly under Node's built-in TypeScript type stripping: `node src/index.ts`.
import { closeSync, openSync, utimesSync } from 'node:fs'
import pg from 'pg'

const parsedInterval = Number(process.env.HEARTBEAT_INTERVAL_MS)
const HEARTBEAT_INTERVAL_MS = Number.isFinite(parsedInterval) && parsedInterval > 0 ? parsedInterval : 30_000
const SHUTDOWN_TIMEOUT_MS = 5_000

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  console.error('worker: DATABASE_URL is not set')
  process.exit(1)
}
const heartbeatFile = process.env.HEARTBEAT_FILE ?? '/tmp/worker-heartbeat'

function touchHeartbeat(): void {
  const now = new Date()
  try {
    utimesSync(heartbeatFile, now, now)
  } catch {
    closeSync(openSync(heartbeatFile, 'w'))
  }
}

// Messages only, never the connection string (it carries the password).
function describe(error: unknown): string {
  return error instanceof Error ? error.message.replaceAll(databaseUrl as string, '[redacted]') : 'unknown error'
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
// An idle client can error (for example when Postgres restarts); without a handler that would crash the process.
pool.on('error', (error) => {
  console.error('worker: idle database client error:', describe(error))
})
try {
  await pool.query('select 1')
} catch (error) {
  console.error('worker: database check failed:', describe(error))
  process.exit(1)
}

touchHeartbeat()
console.log('worker: started, database reachable')
const timer = setInterval(() => {
  touchHeartbeat()
  console.log('worker: heartbeat')
}, HEARTBEAT_INTERVAL_MS)

function stop(signal: string): void {
  console.log(`worker: ${signal} received, stopping`)
  clearInterval(timer)
  const bound = setTimeout(() => {
    console.error('worker: pool did not close in time')
    process.exit(1)
  }, SHUTDOWN_TIMEOUT_MS)
  bound.unref()
  pool.end().then(
    () => process.exit(0),
    () => process.exit(1),
  )
}
process.once('SIGTERM', () => stop('SIGTERM'))
process.once('SIGINT', () => stop('SIGINT'))
