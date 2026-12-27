// Mutation-testing additions (task C10): every default, bound and message of the worker settings (pure, no database).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConfigError, readSettings, readTelegramSettings } from '../src/config.ts'
import { FAKE_TOKEN } from '../test-support/fake-bot-api.ts'

const base = { DATABASE_URL: 'postgres://x:y@127.0.0.1:1/z' }
const tg = (extra: Record<string, string> = {}) => ({ TELEGRAM_BOT_TOKEN: FAKE_TOKEN, TELEGRAM_ALLOWED_USER_IDS: '42', ...extra })
const message = (fn: () => unknown): string => {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof ConfigError)
    return error.message
  }
  throw new Error('expected a ConfigError')
}

test('defaults', () => {
  const s = readSettings(base)
  assert.deepEqual({ ...s, telegram: undefined, ai: undefined }, {
    databaseUrl: base.DATABASE_URL, heartbeatFile: '/tmp/worker-heartbeat', heartbeatIntervalMs: 30_000, concurrency: 2, pollIntervalMs: 2000, shutdownTimeoutMs: 20_000,
    poolMax: 6, lockWaitMs: 45_000, storageRoot: undefined, s3: undefined, telegram: undefined, ai: undefined, credentialKeys: undefined, etsy: undefined, ebay: undefined,
  })
  assert.equal(readSettings({ ...base, STORAGE_ROOT: '' }).storageRoot, undefined)
  // task H08: STORAGE_DRIVER=s3 reads the S3_* settings; a missing one is named, a value is never echoed
  const s3 = { STORAGE_DRIVER: 's3', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'AKID-SECRET-1', S3_SECRET_ACCESS_KEY: 'SHHH-SECRET-2' }
  assert.equal(readSettings({ ...base, STORAGE_DRIVER: 'filesystem' }).s3, undefined)
  assert.deepEqual(readSettings({ ...base, ...s3 }).s3, { bucket: 'b', region: 'us-east-1', accessKeyId: 'AKID-SECRET-1', secretAccessKey: 'SHHH-SECRET-2', forcePathStyle: false })
  assert.throws(() => readSettings({ ...base, ...s3, S3_BUCKET: '' }), /S3_BUCKET/)
  assert.throws(() => readSettings({ ...base, STORAGE_DRIVER: 'gcs' }), /STORAGE_DRIVER/)
  for (const bad of [{ S3_ENDPOINT: 'ftp://x' }, { S3_FORCE_PATH_STYLE: 'yes' }]) {
    try { readSettings({ ...base, ...s3, ...bad }); assert.fail('expected a refusal') } catch (e) { assert.ok(!/SECRET/.test(String((e as Error).message))) }
  }
  assert.equal(readSettings({ ...base, STORAGE_ROOT: '/data' }).storageRoot, '/data')
  assert.equal(readSettings({ ...base, HEARTBEAT_FILE: '/x' }).heartbeatFile, '/x')
  assert.equal(readSettings({ ...base, HEARTBEAT_FILE: '' }).heartbeatFile, '')
})

test('heartbeat interval accepts only positive finite numbers', () => {
  assert.equal(readSettings({ ...base, HEARTBEAT_INTERVAL_MS: '500' }).heartbeatIntervalMs, 500)
  assert.equal(readSettings({ ...base, HEARTBEAT_INTERVAL_MS: '1' }).heartbeatIntervalMs, 1)
  for (const bad of ['0', '-5', 'abc', 'Infinity']) assert.equal(readSettings({ ...base, HEARTBEAT_INTERVAL_MS: bad }).heartbeatIntervalMs, 30_000, bad)
  assert.equal(readSettings({ ...base, HEARTBEAT_INTERVAL_MS: '' }).heartbeatIntervalMs, 30_000)
})

test('integer settings are bounded on both sides and named in the message', () => {
  const cases: [string, number, number][] = [['WORKER_CONCURRENCY', 1, 4], ['WORKER_POLL_INTERVAL_MS', 100, 60_000], ['WORKER_SHUTDOWN_TIMEOUT_MS', 1000, 120_000], ['WORKER_LOCK_WAIT_MS', 0, 300_000]]
  for (const [name, min, max] of cases) {
    const read = (v: string) => readSettings({ ...base, [name]: v })
    assert.doesNotThrow(() => read(String(min)), `${name} min`)
    assert.doesNotThrow(() => read(String(max)), `${name} max`)
    for (const bad of [String(min - 1), String(max + 1), '1.5', 'x']) assert.equal(message(() => read(bad)), `${name} must be an integer from ${min} to ${max}`, `${name} ${bad}`)
    assert.doesNotThrow(() => readSettings({ ...base, [name]: '' }), `${name} empty uses the default`)
  }
  assert.equal(readSettings({ ...base, WORKER_CONCURRENCY: '4' }).poolMax, 8)
  assert.equal(readSettings({ ...base, WORKER_CONCURRENCY: '3', WORKER_POOL_MAX: '6' }).poolMax, 6)
  assert.equal(message(() => readSettings({ ...base, WORKER_CONCURRENCY: '3', WORKER_POOL_MAX: '5' })), 'WORKER_POOL_MAX must be an integer from 6 to 10')
  assert.equal(message(() => readSettings({ ...base, WORKER_POOL_MAX: '11' })), 'WORKER_POOL_MAX must be an integer from 5 to 10')
  assert.equal(readSettings({ ...base, WORKER_LOCK_WAIT_MS: '0' }).lockWaitMs, 0)
  assert.equal(message(() => readSettings({})), 'DATABASE_URL is not set')
  assert.equal(message(() => readSettings({ DATABASE_URL: '' })), 'DATABASE_URL is not set')
})

test('telegram mode and token', () => {
  assert.equal(readTelegramSettings({}), undefined)
  assert.equal(readTelegramSettings({ TELEGRAM_MODE: ' polling ' }), undefined)
  assert.equal(readTelegramSettings({ TELEGRAM_MODE: '  ' }), undefined)
  assert.equal(readTelegramSettings({ TELEGRAM_BOT_TOKEN: '   ' }), undefined)
  assert.equal(message(() => readTelegramSettings({ TELEGRAM_MODE: 'webhook' })), 'TELEGRAM_MODE=webhook is not built; only polling is supported')
  assert.equal(message(() => readTelegramSettings({ TELEGRAM_MODE: 'other' })), 'TELEGRAM_MODE must be polling (webhook is not built)')
  assert.equal(message(() => readTelegramSettings({ TELEGRAM_BOT_TOKEN: 'nope', TELEGRAM_ALLOWED_USER_IDS: '1' })), 'TELEGRAM_BOT_TOKEN has an invalid format (expected <digits>:<token>)')
  const s = readTelegramSettings(tg({ TELEGRAM_BOT_TOKEN: ` ${FAKE_TOKEN} `, TELEGRAM_MODE: 'polling' }))
  assert.equal(s?.token, FAKE_TOKEN)
  assert.equal(s?.botId, FAKE_TOKEN.slice(0, FAKE_TOKEN.indexOf(':')))
  assert.equal(s?.mode, 'polling')
  assert.equal(s?.apiBase, 'https://api.telegram.org')
})

test('allowed user ids', () => {
  const ids = (v?: string) => readTelegramSettings(v === undefined ? { TELEGRAM_BOT_TOKEN: FAKE_TOKEN } : tg({ TELEGRAM_ALLOWED_USER_IDS: v }))
  const list = 'TELEGRAM_ALLOWED_USER_IDS must list at least one numeric Telegram user id when TELEGRAM_BOT_TOKEN is set'
  assert.equal(message(() => ids()), list)
  assert.equal(message(() => ids('   ')), list)
  assert.deepEqual(ids(' 5 , 7,5 ')?.allowedUserIds, [5n, 7n])
  assert.deepEqual(ids('9007199254740991')?.allowedUserIds, [9007199254740991n])
  assert.deepEqual(ids('1'.repeat(16))?.allowedUserIds, [BigInt('1'.repeat(16))])
  const form = 'TELEGRAM_ALLOWED_USER_IDS must be comma-separated positive integers (numeric user ids, not usernames)'
  for (const bad of ['0', '01', '-1', '@name', 'a', '1,,2', '1,', '1'.repeat(17), '9007199254740993', '1.5', ' ']) assert.equal(message(() => ids(bad)), bad === ' ' ? list : form, JSON.stringify(bad))
  const fifty = Array.from({ length: 50 }, (_, i) => String(i + 1)).join(',')
  assert.equal(ids(fifty)?.allowedUserIds.length, 50)
  assert.equal(message(() => ids(`${fifty},51`)), 'TELEGRAM_ALLOWED_USER_IDS lists more than 50 ids')
  assert.equal(ids(`${fifty},50`)?.allowedUserIds.length, 50)
  assert.ok(!message(() => ids('bad')).includes('bad'))
})

test('the Telegram API base is a guarded test aid', () => {
  const base2 = (v: string, extra: Record<string, string> = {}) => readTelegramSettings(tg({ TELEGRAM_API_BASE: v, ...extra }))?.apiBase
  const shape = 'TELEGRAM_API_BASE must be an https URL (http only for 127.0.0.1 or localhost) with no credentials, path, query or fragment'
  assert.equal(base2('  '), 'https://api.telegram.org')
  assert.equal(base2('https://api.telegram.org'), 'https://api.telegram.org')
  assert.equal(base2('https://api.telegram.org/'), 'https://api.telegram.org')
  assert.equal(base2('https://api.telegram.org', { NODE_ENV: 'production' }), 'https://api.telegram.org')
  for (const bad of ['nonsense', 'ftp://127.0.0.1', 'http://example.com', 'http://127.0.0.1:1/x', 'http://127.0.0.1:1/?a=1', 'http://127.0.0.1:1/#f', 'http://u:p@127.0.0.1:1', 'http://u@127.0.0.1:1', 'http://:p@127.0.0.1:1']) {
    assert.equal(message(() => base2(bad)), shape, bad)
  }
  for (const ok of ['http://127.0.0.1:9', 'http://localhost:9', 'http://[::1]:9', 'http://127.0.0.1:9/']) assert.equal(base2(ok), new URL(ok).origin, ok)
  assert.equal(message(() => base2('http://127.0.0.1:9', { NODE_ENV: 'production' })), 'TELEGRAM_API_BASE is a test aid and is refused in production (set TELEGRAM_ALLOW_TEST_API_BASE=1 only for a test)')
  assert.equal(base2('http://127.0.0.1:9', { NODE_ENV: 'production', TELEGRAM_ALLOW_TEST_API_BASE: '1' }), 'http://127.0.0.1:9')
  assert.equal(message(() => base2('https://example.com')), 'TELEGRAM_API_BASE outside loopback would receive the bot token and needs TELEGRAM_ALLOW_TEST_API_BASE=1 (tests only)')
  assert.equal(message(() => base2('https://example.com', { TELEGRAM_ALLOW_TEST_API_BASE: 'yes' })), 'TELEGRAM_API_BASE outside loopback would receive the bot token and needs TELEGRAM_ALLOW_TEST_API_BASE=1 (tests only)')
  assert.equal(base2('https://example.com', { TELEGRAM_ALLOW_TEST_API_BASE: '1' }), 'https://example.com')
})
