// Environment parsing for the worker process. Reads only the variables below: DATABASE_URL (the least-privilege app role in Docker),
// HEARTBEAT_FILE, HEARTBEAT_INTERVAL_MS and the WORKER_* tuning knobs. WORKER_CONCURRENCY is capped at 4 (task C03): the 768m memory budget
// assumes the default 2 and the serial media queues (one download buffer, one derivation); see docs/storage.md, Memory. No auth or marketplace variables.
export type WorkerSettings = {
  databaseUrl: string
  heartbeatFile: string
  heartbeatIntervalMs: number
  concurrency: number
  pollIntervalMs: number
  shutdownTimeoutMs: number
  poolMax: number
  lockWaitMs: number
  /** STORAGE_ROOT (absolute path; `/data/storage` in Docker). Optional: without it the media tasks fail their attempts and retry. */
  storageRoot: string | undefined
}

export class ConfigError extends Error {}

function intIn(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) throw new ConfigError(`${name} must be an integer from ${min} to ${max}`)
  return value
}

export function readSettings(env: NodeJS.ProcessEnv = process.env): WorkerSettings {
  const databaseUrl = env.DATABASE_URL
  if (!databaseUrl) throw new ConfigError('DATABASE_URL is not set')
  const parsedInterval = Number(env.HEARTBEAT_INTERVAL_MS)
  const concurrency = intIn(env, 'WORKER_CONCURRENCY', 2, 1, 4)
  return {
    databaseUrl,
    heartbeatFile: env.HEARTBEAT_FILE ?? '/tmp/worker-heartbeat',
    heartbeatIntervalMs: Number.isFinite(parsedInterval) && parsedInterval > 0 ? parsedInterval : 30_000,
    concurrency,
    pollIntervalMs: intIn(env, 'WORKER_POLL_INTERVAL_MS', 2000, 100, 60_000),
    shutdownTimeoutMs: intIn(env, 'WORKER_SHUTDOWN_TIMEOUT_MS', 20_000, 1000, 120_000),
    // The app role allows 20 connections across web (10) and worker: concurrency + the LISTEN client + ledger/heartbeat headroom (the advisory-lock client is one extra connection outside the pool).
    poolMax: intIn(env, 'WORKER_POOL_MAX', concurrency + 4, concurrency + 3, 10),
    lockWaitMs: intIn(env, 'WORKER_LOCK_WAIT_MS', 45_000, 0, 300_000),
    storageRoot: env.STORAGE_ROOT || undefined,
  }
}
