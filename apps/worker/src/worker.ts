import { closeSync, openSync, utimesSync } from 'node:fs'
import { run, type Runner } from 'graphile-worker'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { Client, Pool } from 'pg'
import { CredentialVault, Keyring, dbFromPool, describeError, enabledTaskNames, reconcileJobLedger, releaseOrphanedLocks, writeWorkerHeartbeat, type Db } from '@marketplace/db'
import type { WorkerSettings } from './config.ts'
import { makeGraphileLogger } from './logger.ts'
import { FilesystemStorage, type Storage } from '@marketplace/storage'
import { createS3Storage } from '@marketplace/storage/s3'
import { threadDeriver } from './media/derive-pool.ts'
import type { WorkerServices } from './media/services.ts'
import { AI_CALL_TIMEOUT_MS } from './ai/generate.ts'
import type { AiRuntime } from './ai/provider.ts'
import { resolveProvider } from './ai/registry.ts'
import { unconfiguredTelegramFileClient } from './telegram/file-client.ts'
import { BotApi } from './telegram/api.ts'
import { startTelegramPoller, type PollerTuning, type RunningPoller } from './telegram/poller.ts'
import { createTelegramFileClient, type FileClientTimeouts } from './telegram/real-file-client.ts'
import { createTelegramSender } from './telegram/real-sender.ts'
import { createProviderCatalog } from '@marketplace/integrations/providers'
import { buildEbayProvider } from './ebay/provider.ts'
import { buildEtsyProvider } from './etsy/provider.ts'
import { createAccountAdapterResolver } from './accounts/resolver.ts'
import { buildHandlers, handlers as realHandlers, type TaskHandlers } from './tasks/index.ts'
import { ensureMaintenanceScheduled } from './tasks/accounts.ts'
import { ensureListingMaintenanceScheduled } from './tasks/listing-maintenance.ts'
import { ensureOrdersScheduled } from './tasks/orders.ts'
import { ensureReconcileScheduled } from './tasks/reconcile.ts'
import { ensureExportSweepScheduled, ensureReportSchedulesScheduled } from './tasks/exports.ts'
import { ensureOrphanCleanupScheduled, ensureSweepScheduled } from './tasks/storage-sweep.ts'
import { buildTaskList } from './wrap.ts'

/**
 * The key of the session-level advisory lock held for the whole life of the process (exactly one worker may run). A stable bigint
 * derived from a label and the database PASSWORD of this deployment, so another application or tenant on the same cluster cannot
 * collide with it by accident or take it on purpose without knowing the password. Residual risk: anything connecting as the SAME
 * role (web shares it) can still compute the key or take any advisory lock; see docs/worker.md.
 */
export function workerLockKey(databaseUrl: string): string {
  let password = ''
  try {
    password = decodeURIComponent(new URL(databaseUrl).password)
  } catch {
    // an unparsable URL fails at connect time anyway
  }
  return createHash('sha256').update(`marketplace-worker-lock:v1:${password}`).digest().readBigInt64BE(0).toString()
}

export type StartOptions = {
  settings: WorkerSettings
  /** Version written to the database heartbeat. */
  version: string
  /** Tests substitute handlers; production uses the registry. */
  handlers?: TaskHandlers
  /** Tests substitute parts of the media services (storage, Telegram client, derivation); the rest comes from the settings. */
  services?: Partial<WorkerServices>
  /** Tests shorten the poller's timings and the file client's timeouts (production uses the defaults). */
  telegramTuning?: { poller?: Partial<PollerTuning>; files?: Partial<FileClientTimeouts> }
  log?: (line: string) => void
  /** Called once if the single-instance lock connection errors or ends: the lock is gone, so the caller must stop and exit 1. */
  onLockLost?: () => void
}

export type RunningWorker = {
  db: Db
  pool: Pool
  /** Graphile's worker ids are internal; this is the runner's promise: it rejects if the queue loop dies. */
  done: Promise<void>
  /** Graceful stop: no new jobs, waits for in-flight jobs up to `shutdownTimeoutMs`, then forces. `clean` is false if it had to force. */
  stop(): Promise<{ clean: boolean }>
}

/**
 * Starts the worker: bounded pool (application_name `worker`) -> single-instance lock -> release the locks of a crashed predecessor
 * -> reconcile the ledger -> heartbeat -> Graphile Worker. Throws (and closes everything) if any step before the queue loop fails.
 * The pool carries Graphile's LISTEN client, its job queries and the handlers' ledger and business queries.
 */
export async function startWorker(options: StartOptions): Promise<RunningWorker> {
  const { settings, version } = options
  const log = options.log ?? ((line: string) => console.log(line))
  const secrets = secretsOf(settings.databaseUrl)
  const describe = (error: unknown) => describeError(error, secrets)

  const pool = new Pool({ connectionString: settings.databaseUrl, application_name: 'worker', max: settings.poolMax })
  // An idle client can error (for example when Postgres restarts); without a handler that would crash the process.
  pool.on('error', (error) => log(`worker: idle database client error: ${describe(error)}`))
  // Graphile checks that every checked-out client has an error listener too.
  pool.on('connect', (client) => client.on('error', (error) => log(`worker: database client error: ${describe(error)}`)))
  const db = dbFromPool(pool)
  const fsStorage = settings.s3 ? null : settings.storageRoot ? new FilesystemStorage(settings.storageRoot) : null
  // STORAGE_DRIVER=s3 (decision #145): the bucket credentials join `secrets` so even a library message that quotes them is masked.
  if (settings.s3) secrets.push(settings.s3.accessKeyId, settings.s3.secretAccessKey)
  const storage: Storage | null = settings.s3 ? createS3Storage(settings.s3) : fsStorage
  // Telegram (task C01): only when a bot token is configured (config.ts). The token lives in `api` and nowhere else; `secrets` (used to scrub every
  // logged or stored error) includes it so even a library message that quotes it is masked.
  const telegram = settings.telegram
  const api = telegram ? new BotApi({ token: telegram.token, apiBase: telegram.apiBase }) : undefined
  if (telegram) secrets.push(telegram.token)
  const alertUnauthorized = once(() => log('worker: ALERT Telegram rejected the bot token (telegram_unauthorized); replace the bot token in the worker environment and restart it'))
  // AI (task C04): fixtures only. An unset or unknown AI_PROVIDER means AI is off; the value is never logged unless it is a registered key.
  const aiProvider = resolveProvider(settings.ai.provider, { currency: settings.ai.budgetCurrency })
  const aiRuntime: AiRuntime = { provider: aiProvider, monthlyBudgetMicros: settings.ai.monthlyBudgetMicros, budgetCurrency: settings.ai.budgetCurrency, callTimeoutMs: AI_CALL_TIMEOUT_MS }
  if (settings.ai.provider !== undefined) log(aiProvider ? `worker: AI provider "${aiProvider.id}" is active` : 'worker: AI_PROVIDER does not name a registered provider; AI is off')
  // Accounts (task M03): the credential vault (key ring from MARKETPLACE_CREDENTIAL_KEYS; without a key it fails closed), the provider catalog (the mock providers
  // only in this build) and the real adapter resolver. The key is a secret: it joins `secrets` so even a library message that quotes it is masked.
  if (settings.credentialKeys) secrets.push(settings.credentialKeys, ...settings.credentialKeys.split(',').map((entry) => entry.slice(entry.indexOf(':') + 1)))
  // Etsy (task E04a, decision #131): offered only when the app key is set (src/etsy/provider.ts). The app key joins `secrets` like the other keys.
  if (settings.etsy) secrets.push(settings.etsy.keystring, settings.etsy.sharedSecret)
  const etsy = buildEtsyProvider({ db, storage, key: settings.etsy })
  // eBay (task E02): offered only when a keyset is set (src/ebay/provider.ts). Client ids and secrets join `secrets` (the RuName is not a secret).
  for (const set of [settings.ebay?.sandbox, settings.ebay?.production]) if (set) secrets.push(set.clientId, set.clientSecret)
  const ebay = buildEbayProvider({ db, storage, keysets: settings.ebay })
  const accountServices = { vault: new CredentialVault(db, Keyring.fromEnv(settings.credentialKeys)), catalog: createProviderCatalog({ extra: [etsy, ebay].filter((p) => p !== undefined) }) }
  const services: WorkerServices = {
    accounts: accountServices,
    marketplace: createAccountAdapterResolver({ db, ...accountServices }),
    storage,
    sweepTmp: fsStorage ? (maxAgeMs) => fsStorage.sweepTmp(maxAgeMs) : null,
    telegramFiles: api ? createTelegramFileClient(api, { timeouts: options.telegramTuning?.files, onUnauthorized: alertUnauthorized }) : unconfiguredTelegramFileClient,
    derive: threadDeriver,
    ai: aiRuntime,
    ...options.services,
  }

  let lock: Client | undefined
  let closing = false
  const lockKey = workerLockKey(settings.databaseUrl)
  let timer: NodeJS.Timeout | undefined
  let runner: Runner | undefined
  let poller: RunningPoller | undefined
  const closeAll = async () => {
    closing = true
    if (timer) clearInterval(timer)
    if (lock) {
      await lock.query('select pg_advisory_unlock($1::bigint)', [lockKey]).catch(() => undefined)
      await lock.end().catch(() => undefined)
      lock = undefined
    }
    await Promise.race([pool.end().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 3000).unref())])
  }

  try {
    await pool.query('select 1')
    lock = await acquireSingleInstanceLock(settings, lockKey)
    // The lock lives and dies with this connection. If it errors or ends (network drop, pg_terminate_backend, server restart) the
    // lock is gone and a second worker could start: stop taking work and exit (index.ts), the restart policy brings a clean one.
    const lost = (why: string) => (error?: unknown) => {
      if (closing) return
      closing = true
      log(`worker: single-instance lock connection ${why}${error ? `: ${describe(error)}` : ''}; stopping`)
      options.onLockLost?.()
    }
    lock.on('error', lost('error'))
    lock.on('end', lost('ended'))
    // Everything still locked in the queue belongs to a dead predecessor (we hold the lock): release it so those jobs run again now
    // instead of after Graphile's hard-coded 4 hours.
    const released = await releaseOrphanedLocks(db)
    if (released.jobs > 0) log(`worker: released ${released.jobs} job lock(s) left by a crashed worker`)
    const repaired = await reconcileJobLedger(db)
    const changed = repaired.lost.length + repaired.failedFromQueue.length + repaired.requeued.length + repaired.adopted.length + repaired.untracked.length
    if (changed > 0) {
      log(
        `worker: ledger reconciled: ${repaired.lost.length} lost, ${repaired.failedFromQueue.length} failed, ${repaired.requeued.length} requeued, ${repaired.adopted.length} adopted, ${repaired.untracked.length} untracked`,
      )
    }

    const beat = (): void => {
      touch(settings.heartbeatFile)
      writeWorkerHeartbeat(db, version).catch((error) => log(`worker: database heartbeat failed: ${describe(error)}`))
    }
    beat()

    // Task identifiers already in the queue that this worker does not register would wait forever (Graphile only fetches registered
    // tasks): give each a fallback that fails it in one attempt, ledgered.
    const enabled = enabledTaskNames()
    const queued = await db.execute<{ task_identifier: string }>(sql`select distinct task_identifier from graphile_worker.jobs`)
    const unknown = queued.rows.map((r) => r.task_identifier).filter((name) => !(enabled as string[]).includes(name))
    runner = await run({
      pgPool: pool,
      taskList: buildTaskList(options.handlers ?? (api ? buildHandlers(createTelegramSender(api, { onUnauthorized: alertUnauthorized })) : realHandlers), db, { enabled, unknown, secrets, services, log }),
      concurrency: settings.concurrency,
      pollInterval: settings.pollIntervalMs,
      noHandleSignals: true, // index.ts owns SIGTERM/SIGINT
      parsedCronItems: [], // no schedules yet (they arrive with later tasks); also stops Graphile looking for a crontab file
      // Jobs are told to stop shortly before the shutdown bound ends; Graphile's default (5 s) would cut jobs short of it.
      gracefulShutdownAbortTimeout: Math.max(500, settings.shutdownTimeoutMs - 2000),
      logger: makeGraphileLogger(secrets, log),
    })
    log('worker: started, database reachable')
    // The Telegram poller is an in-process service of this (single) worker: started after the queue, stopped first (docs/worker.md).
    if (telegram && api) {
      poller = startTelegramPoller({ db, api, botId: telegram.botId, allowedUserIds: telegram.allowedUserIds, log, onUnauthorized: alertUnauthorized, tuning: options.telegramTuning?.poller })
      log('worker: telegram poller started (long polling)')
    }
    // The 6-hour tmp sweep is an application schedule (docs/worker.md): seed its self-rescheduling chain, idempotently. Before the
    // owner exists there is no workspace to attach the job to; the heartbeat tick below tries again until it works.
    let sweepSeeded = !services.sweepTmp
    let exportSweepSeeded = !services.storage // task RPT03: the expired-export sweep needs storage
    let reportSchedulesSeeded = !services.storage // task RPT04: scheduled reports produce exports, which need storage
    let orphanCleanupSeeded = !services.storage // task H08: the daily orphan cleanup needs storage
    // Only when a credential key is configured (without one no account can exist): a worker without it has nothing to maintain, and a standing job would
    // keep every test that waits for an empty queue from ever seeing one.
    let maintenanceSeeded = !settings.credentialKeys
    let listingMaintenanceSeeded = !settings.credentialKeys // task S03: quantity sweep and uncertain-intent reconcile, same gate
    // Order polling (task S01): same gate, same reason (no credential key means no connected account to poll).
    let ordersSeeded = !settings.credentialKeys
    let reconcileSeeded = !settings.credentialKeys
    const seedSweep = () => {
      if (!exportSweepSeeded) {
        ensureExportSweepScheduled(db).then(
          (ok) => void (exportSweepSeeded = ok),
          (error) => log(`worker: could not schedule the export sweep: ${describe(error)}`),
        )
      }
      if (!orphanCleanupSeeded) {
        ensureOrphanCleanupScheduled(db).then(
          (ok) => void (orphanCleanupSeeded = ok),
          (error) => log(`worker: could not schedule the orphan cleanup: ${describe(error)}`),
        )
      }
      if (!reportSchedulesSeeded) {
        ensureReportSchedulesScheduled(db).then(
          (ok) => void (reportSchedulesSeeded = ok),
          (error) => log(`worker: could not schedule the report schedules: ${describe(error)}`),
        )
      }
      if (!sweepSeeded) {
        ensureSweepScheduled(db).then(
          (ok) => void (sweepSeeded = ok),
          (error) => log(`worker: could not schedule the storage sweep: ${describe(error)}`),
        )
      }
      // Account upkeep (task M03): refreshes, health checks, key rotation and purges, every 30 minutes.
      if (!maintenanceSeeded) {
        ensureMaintenanceScheduled(db).then(
          (ok) => void (maintenanceSeeded = ok),
          (error) => log(`worker: could not schedule the account maintenance: ${describe(error)}`),
        )
      }
      if (!listingMaintenanceSeeded) {
        ensureListingMaintenanceScheduled(db).then(
          (ok) => void (listingMaintenanceSeeded = ok),
          (error) => log(`worker: could not schedule the listing maintenance: ${describe(error)}`),
        )
      }
      if (!ordersSeeded) {
        ensureOrdersScheduled(db).then(
          (ok) => void (ordersSeeded = ok),
          (error) => log(`worker: could not schedule the order polling: ${describe(error)}`),
        )
      }
      // Reconciliation (task S04): hourly, per enabled and connected account; same gate as the maintenance.
      if (!reconcileSeeded) {
        ensureReconcileScheduled(db).then(
          (ok) => void (reconcileSeeded = ok),
          (error) => log(`worker: could not schedule the reconciliation: ${describe(error)}`),
        )
      }
    }
    seedSweep()
    timer = setInterval(() => {
      seedSweep()
      beat()
      log('worker: heartbeat')
    }, settings.heartbeatIntervalMs)
  } catch (error) {
    await poller?.stop().catch(() => undefined)
    await runner?.kill().catch(() => undefined)
    await closeAll()
    throw error
  }

  const active = runner
  let stopping: Promise<{ clean: boolean }> | undefined
  return {
    db,
    pool,
    done: active.promise,
    stop: () => {
      stopping ??= (async () => {
        if (timer) clearInterval(timer)
        let clean = true
        // The poller first: its long poll is aborted at once, so it cannot hold the shutdown (bounded anyway).
        const pollerStopped = Promise.race([poller?.stop().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000).unref())])
        const graceful = active.stop().then(() => true)
        const bound = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), settings.shutdownTimeoutMs).unref())
        if (!(await Promise.race([graceful, bound]))) {
          clean = false
          log('worker: in-flight jobs did not finish in time; forcing shutdown (they will be retried)')
          await Promise.race([active.kill('shutdown bound exceeded').catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 3000).unref())])
          // Graphile's forceful shutdown does not always release what it was running (verified: the job stayed locked). We hold the
          // single-instance lock and are about to exit, so every remaining lock is ours: release it now (the attempt still counts)
          // so a restart retries the job at once. The ledger row stays `running` until the next start's reconciliation requeues it.
          await Promise.race([releaseOrphanedLocks(db).catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 3000).unref())])
        }
        await pollerStopped
        await closeAll()
        return { clean }
      })()
      return stopping
    },
  }
}

/**
 * Takes the process-wide advisory lock on a DEDICATED connection (a plain `pg.Client` with TCP keep-alive, not a pool member, so a
 * pool recycling can never drop it). While it is held no other worker is alive (a dead process's session ends and releases it),
 * which is what makes `releaseOrphanedLocks` safe. Retries for `lockWaitMs` (a killed predecessor's connection can linger), then throws.
 */
async function acquireSingleInstanceLock(settings: WorkerSettings, key: string): Promise<Client> {
  const client = new Client({ connectionString: settings.databaseUrl, application_name: 'worker', keepAlive: true })
  client.on('error', () => undefined) // replaced by the lost-lock handler once the lock is held; a connect-time error is thrown below
  await client.connect()
  const deadline = Date.now() + settings.lockWaitMs
  for (;;) {
    const { rows } = await client.query<{ ok: boolean }>('select pg_try_advisory_lock($1::bigint) as ok', [key])
    if (rows[0]?.ok) return client
    if (Date.now() >= deadline) {
      await client.end().catch(() => undefined)
      throw new Error('another worker instance is running (single-instance lock is held); run exactly one worker replica')
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

function once(fn: () => void): () => void {
  let done = false
  return () => {
    if (done) return
    done = true
    fn()
  }
}

function touch(file: string): void {
  const now = new Date()
  try {
    utimesSync(file, now, now)
  } catch {
    closeSync(openSync(file, 'w'))
  }
}

/** Literal values to strip from anything printed: the whole connection string and its password. */
export function secretsOf(databaseUrl: string): string[] {
  const secrets = [databaseUrl]
  try {
    const password = decodeURIComponent(new URL(databaseUrl).password)
    if (password) secrets.push(password)
  } catch {
    // an unparsable URL is still removed whole
  }
  return secrets
}
