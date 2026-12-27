// Environment parsing for the worker process. Reads only the variables below: DATABASE_URL (the least-privilege app role in Docker),
// HEARTBEAT_FILE, HEARTBEAT_INTERVAL_MS and the WORKER_* tuning knobs. WORKER_CONCURRENCY is capped at 4 (task C03): the 768m memory budget
// assumes the default 2 and the serial media queues (one download buffer, one derivation); see docs/storage.md, Memory. No auth variables.
// Telegram (task C01, WORKER ONLY: the web service never receives these): TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS, TELEGRAM_MODE
// (polling only), TELEGRAM_API_BASE (tests point it at a local fake). Errors name the variable, never echo a value (the token above all).
// AI (task C04, WORKER ONLY, no key): AI_PROVIDER (a registry key; only `fixture` exists; anything else = AI off), AI_MONTHLY_BUDGET_MICROS, AI_BUDGET_CURRENCY.
// Accounts (task M03, decision #114, WORKER AND WEB): MARKETPLACE_CREDENTIAL_KEYS, the credential key ring (secret; validated here, never echoed).
// Etsy (task E04a, WORKER AND WEB): ETSY_API_KEY and ETSY_SHARED_SECRET, the registered app (both secret; set together or not at all).
// eBay (task E02, WORKER AND WEB): EBAY_APP_ID, EBAY_CERT_ID (secret) and EBAY_RUNAME; all three or none (a -SBX- App ID is the sandbox, a -PRD- one is refused: production is switched off, #170).
import { parseCredentialKeys } from '@marketplace/domain'
import { ebayKeysetsFromEnv, type EbayKeysets } from '@marketplace/ebay'
import { etsyAppKeyFromEnv, type EtsyAppKey } from '@marketplace/etsy'
import { readS3Config, storageDriverIsS3, type S3Config } from '@marketplace/storage/s3'

export type TelegramSettings = {
  /** The bot token. Secret: never log it, never put it in an error, a URL that is printed, a payload or a client bundle. */
  token: string
  /** The bot's numeric id (the part of the token before the colon; public). */
  botId: string
  /** Numeric Telegram user ids that may talk to the bot (private chat id = user id). At least one. */
  allowedUserIds: readonly bigint[]
  mode: 'polling'
  /** `https://api.telegram.org` unless TELEGRAM_API_BASE says otherwise (https only; http for loopback, for tests). No trailing slash. */
  apiBase: string
}

/** AI (task C04, WORKER ONLY; no key exists in this task). */
export type AiSettings = {
  /** AI_PROVIDER as written (trimmed); resolved against the registry by the worker. Undefined = unset. An unknown value is not an error: AI is off. */
  provider: string | undefined
  /** AI_MONTHLY_BUDGET_MICROS: millionths of the budget currency per calendar month (UTC). 0 or unset refuses every generation. */
  monthlyBudgetMicros: bigint
  /** AI_BUDGET_CURRENCY: three capital letters. Default EUR. */
  budgetCurrency: string
}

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
  /** STORAGE_DRIVER=s3 (decision #145): the S3_* settings. SECRET (key id and secret): never log, never put in an error. Undefined means the filesystem adapter. */
  s3: S3Config | undefined
  /** Undefined when TELEGRAM_BOT_TOKEN is not set: no poller, unconfigured sender and file client (the behaviour before C01). */
  telegram: TelegramSettings | undefined
  ai: AiSettings
  /** MARKETPLACE_CREDENTIAL_KEYS (task M03, decision #114), WORKER AND WEB: `id:base64` entries, the first one current. SECRET: never log, never put in an error. Undefined when unset: the vault then fails closed. Validated at start (malformed = refuse to start). */
  credentialKeys: string | undefined
  /** ETSY_API_KEY and ETSY_SHARED_SECRET (task E04a), WORKER AND WEB: the registered Etsy app. SECRET: never log, never put in an error. Undefined when neither is set: Etsy is not offered. */
  etsy: EtsyAppKey | undefined
  /** EBAY_APP_ID, EBAY_CERT_ID and EBAY_RUNAME (task E02), WORKER AND WEB: the registered eBay app keysets. The client secrets are SECRET: never log, never put in an error. Undefined when none is set: eBay is not offered. */
  ebay: EbayKeysets | undefined
}

export class ConfigError extends Error {}

function intIn(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) throw new ConfigError(`${name} must be an integer from ${min} to ${max}`)
  return value
}

export const TOKEN_PATTERN = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/
export const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org'
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])
const MAX_ALLOWED_IDS = 50

/** Reads the Telegram variables. Every message names the variable only: the values (the token, ids) are never echoed. */
export function readTelegramSettings(env: NodeJS.ProcessEnv): TelegramSettings | undefined {
  const mode = (env.TELEGRAM_MODE ?? '').trim()
  if (mode !== '' && mode !== 'polling') {
    throw new ConfigError(mode === 'webhook' ? 'TELEGRAM_MODE=webhook is not built; only polling is supported' : 'TELEGRAM_MODE must be polling (webhook is not built)')
  }
  const token = (env.TELEGRAM_BOT_TOKEN ?? '').trim()
  if (token === '') return undefined
  if (!TOKEN_PATTERN.test(token)) throw new ConfigError('TELEGRAM_BOT_TOKEN has an invalid format (expected <digits>:<token>)')
  const rawIds = (env.TELEGRAM_ALLOWED_USER_IDS ?? '').trim()
  if (rawIds === '') throw new ConfigError('TELEGRAM_ALLOWED_USER_IDS must list at least one numeric Telegram user id when TELEGRAM_BOT_TOKEN is set')
  const ids = new Set<bigint>()
  for (const part of rawIds.split(',')) {
    const id = part.trim()
    if (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))) throw new ConfigError('TELEGRAM_ALLOWED_USER_IDS must be comma-separated positive integers (numeric user ids, not usernames)')
    ids.add(BigInt(id))
  }
  if (ids.size > MAX_ALLOWED_IDS) throw new ConfigError(`TELEGRAM_ALLOWED_USER_IDS lists more than ${MAX_ALLOWED_IDS} ids`)
  return { token, botId: token.slice(0, token.indexOf(':')), allowedUserIds: [...ids], mode: 'polling', apiBase: readApiBase(env) }
}

/**
 * TELEGRAM_API_BASE is a TEST AID. It is honoured only when NODE_ENV is not `production` or TELEGRAM_ALLOW_TEST_API_BASE=1, and a
 * non-loopback override (it would receive the bot token) needs the explicit flag in every environment. Otherwise the worker refuses to start.
 */
function readApiBase(env: NodeJS.ProcessEnv): string {
  const value = (env.TELEGRAM_API_BASE ?? '').trim()
  if (value === '') return DEFAULT_TELEGRAM_API_BASE
  const bad = new ConfigError('TELEGRAM_API_BASE must be an https URL (http only for 127.0.0.1 or localhost) with no credentials, path, query or fragment')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw bad
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))
  if (!secure || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw bad
  if (url.origin === DEFAULT_TELEGRAM_API_BASE) return url.origin
  const allowed = env.TELEGRAM_ALLOW_TEST_API_BASE === '1'
  if (env.NODE_ENV === 'production' && !allowed) throw new ConfigError('TELEGRAM_API_BASE is a test aid and is refused in production (set TELEGRAM_ALLOW_TEST_API_BASE=1 only for a test)')
  if (!LOOPBACK.has(url.hostname) && !allowed) throw new ConfigError('TELEGRAM_API_BASE outside loopback would receive the bot token and needs TELEGRAM_ALLOW_TEST_API_BASE=1 (tests only)')
  return url.origin
}

const MAX_BUDGET_MICROS = 1_000_000_000_000n // 1 000 000 units of the currency: far above any sane monthly budget, far below bigint overflow in the database

/** Reads AI_PROVIDER, AI_MONTHLY_BUDGET_MICROS and AI_BUDGET_CURRENCY. Messages name the variable, never echo a value. */
export function readAiSettings(env: NodeJS.ProcessEnv): AiSettings {
  const provider = (env.AI_PROVIDER ?? '').trim()
  const rawBudget = (env.AI_MONTHLY_BUDGET_MICROS ?? '').trim()
  let monthlyBudgetMicros = 0n
  if (rawBudget !== '') {
    if (!/^\d{1,13}$/.test(rawBudget) || BigInt(rawBudget) > MAX_BUDGET_MICROS) throw new ConfigError('AI_MONTHLY_BUDGET_MICROS must be a whole number of millionths from 0 to 1000000000000')
    monthlyBudgetMicros = BigInt(rawBudget)
  }
  const budgetCurrency = (env.AI_BUDGET_CURRENCY ?? '').trim() || 'EUR'
  if (!/^[A-Z]{3}$/.test(budgetCurrency)) throw new ConfigError('AI_BUDGET_CURRENCY must be three capital letters (for example EUR)')
  return { provider: provider === '' ? undefined : provider, monthlyBudgetMicros, budgetCurrency }
}

/** MARKETPLACE_CREDENTIAL_KEYS: unset or blank means "no vault" (accounts cannot be read); a value that is set must be well formed. The message names the variable only, never the value. */
export function readCredentialKeys(env: NodeJS.ProcessEnv): string | undefined {
  const raw = (env.MARKETPLACE_CREDENTIAL_KEYS ?? '').trim()
  if (raw === '') return undefined
  const parsed = parseCredentialKeys(raw)
  if (!parsed.ok) throw new ConfigError('MARKETPLACE_CREDENTIAL_KEYS is malformed (expected comma-separated id:base64 entries of 32-byte keys; the first entry is the current key)')
  return raw
}

export function readEbayKeysets(env: NodeJS.ProcessEnv): EbayKeysets | undefined {
  try {
    return ebayKeysetsFromEnv(env)
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : 'the eBay app keyset is malformed') // the message names the variables, never a value
  }
}

export function readEtsyAppKey(env: NodeJS.ProcessEnv): EtsyAppKey | undefined {
  try {
    return etsyAppKeyFromEnv(env)
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : 'the Etsy app key is malformed') // the message names the variable, never a value
  }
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
    s3: storageDriverIsS3(env) ? readS3Config(env) : undefined,
    telegram: readTelegramSettings(env),
    ai: readAiSettings(env),
    credentialKeys: readCredentialKeys(env),
    etsy: readEtsyAppKey(env),
    ebay: readEbayKeysets(env),
  }
}
