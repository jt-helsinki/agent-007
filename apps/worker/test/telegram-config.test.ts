// Telegram configuration (task C01): validation, no value is ever echoed, webhook refused, the API base rule. No database.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConfigError, readSettings } from '../src/config.ts'
import { FAKE_TOKEN } from '../test-support/fake-bot-api.ts'

const base = { DATABASE_URL: 'postgres://u:p@h/x' }
const withTg = (extra: Record<string, string>) => ({ ...base, TELEGRAM_BOT_TOKEN: FAKE_TOKEN, TELEGRAM_ALLOWED_USER_IDS: '111, 222', ...extra })
const messageOf = (env: Record<string, string>): string => {
  try {
    readSettings(env)
  } catch (error) {
    assert.ok(error instanceof ConfigError)
    return error.message
  }
  assert.fail('expected a ConfigError')
}

test('no token: no Telegram settings, the worker behaves as before', () => {
  assert.equal(readSettings(base).telegram, undefined)
  assert.equal(readSettings({ ...base, TELEGRAM_BOT_TOKEN: '', TELEGRAM_ALLOWED_USER_IDS: '' }).telegram, undefined)
})

test('a valid configuration: ids deduplicated, bot id derived, default API base', () => {
  const t = readSettings(withTg({ TELEGRAM_ALLOWED_USER_IDS: '111,222, 111', TELEGRAM_MODE: 'polling' })).telegram!
  assert.deepEqual(t.allowedUserIds, [111n, 222n])
  assert.equal(t.botId, '123456789')
  assert.equal(t.apiBase, 'https://api.telegram.org')
  assert.equal(t.mode, 'polling')
})

test('the token format is checked and the token is never echoed', () => {
  for (const bad of ['nonsense', '123:short', '12345:' + 'a'.repeat(40), '123456789:' + 'a'.repeat(29), '123456789:' + 'a'.repeat(30) + '!', ' 1234567890123:' + 'a'.repeat(35)]) {
    const text = messageOf(withTg({ TELEGRAM_BOT_TOKEN: bad }))
    assert.match(text, /TELEGRAM_BOT_TOKEN/)
    assert.ok(!text.includes(bad.trim()), 'the value is not echoed')
  }
  assert.ok(readSettings(withTg({ TELEGRAM_BOT_TOKEN: '123456:' + 'a_B-'.repeat(8) })).telegram)
})

test('allowed ids: required with a token, numeric only, nothing echoed', () => {
  assert.match(messageOf({ ...base, TELEGRAM_BOT_TOKEN: FAKE_TOKEN }), /TELEGRAM_ALLOWED_USER_IDS/)
  for (const bad of ['@owner', '12,abc', '0', '-5', '1.5', '12,,13', ',', '99999999999999999999', '9007199254740993']) {
    const text = messageOf(withTg({ TELEGRAM_ALLOWED_USER_IDS: bad }))
    assert.match(text, /TELEGRAM_ALLOWED_USER_IDS/)
    assert.ok(bad.length < 4 || !text.includes(bad), 'the value is not echoed')
  }
})

test('webhook mode is refused with a clear error, whatever else is set; unknown modes too', () => {
  assert.match(messageOf(withTg({ TELEGRAM_MODE: 'webhook' })), /webhook is not built/)
  assert.match(messageOf({ ...base, TELEGRAM_MODE: 'webhook' }), /webhook is not built/)
  assert.match(messageOf(withTg({ TELEGRAM_MODE: 'carrier-pigeon' })), /TELEGRAM_MODE/)
})

test('TELEGRAM_API_BASE: https, or http only for loopback; no credentials, path, query', () => {
  const ok = (v: string) => readSettings(withTg({ TELEGRAM_API_BASE: v })).telegram!.apiBase
  assert.equal(ok('https://api.telegram.org/'), 'https://api.telegram.org')
  assert.equal(ok('http://127.0.0.1:8081'), 'http://127.0.0.1:8081')
  assert.equal(ok('http://localhost:9'), 'http://localhost:9')
  for (const bad of ['http://api.telegram.org', 'http://127.0.0.1.evil.test', 'ftp://127.0.0.1', 'https://u:p@api.telegram.org', 'https://x.test/path', 'https://x.test/?a=b', 'https://x.test/#f', 'not a url']) {
    const text = messageOf(withTg({ TELEGRAM_API_BASE: bad }))
    assert.match(text, /TELEGRAM_API_BASE/)
    assert.ok(!text.includes(bad), 'the value is not echoed')
  }
})

test('16-digit user ids are accepted when they are safe integers', () => {
  assert.deepEqual(readSettings(withTg({ TELEGRAM_ALLOWED_USER_IDS: '1234567890123456' })).telegram!.allowedUserIds, [1234567890123456n])
})

test('TELEGRAM_API_BASE is a test aid: refused in production without the flag; a non-loopback override needs the flag everywhere', () => {
  const ok = (extra: Record<string, string>) => readSettings(withTg(extra)).telegram!.apiBase
  assert.equal(ok({ TELEGRAM_API_BASE: 'http://127.0.0.1:9', NODE_ENV: 'test' }), 'http://127.0.0.1:9')
  assert.match(messageOf(withTg({ TELEGRAM_API_BASE: 'http://127.0.0.1:9', NODE_ENV: 'production' })), /refused in production/)
  assert.equal(ok({ TELEGRAM_API_BASE: 'http://127.0.0.1:9', NODE_ENV: 'production', TELEGRAM_ALLOW_TEST_API_BASE: '1' }), 'http://127.0.0.1:9')
  // a non-loopback host would receive the token
  assert.match(messageOf(withTg({ TELEGRAM_API_BASE: 'https://proxy.example.test', NODE_ENV: 'test' })), /needs TELEGRAM_ALLOW_TEST_API_BASE=1/)
  assert.equal(ok({ TELEGRAM_API_BASE: 'https://proxy.example.test', NODE_ENV: 'test', TELEGRAM_ALLOW_TEST_API_BASE: '1' }), 'https://proxy.example.test')
  // the official host spelled out is not an override
  assert.equal(ok({ TELEGRAM_API_BASE: 'https://api.telegram.org', NODE_ENV: 'production' }), 'https://api.telegram.org')
  for (const bad of ['https://proxy.example.test', 'http://127.0.0.1:9']) assert.ok(!messageOf(withTg({ TELEGRAM_API_BASE: bad, NODE_ENV: 'production' })).includes(bad))
})
