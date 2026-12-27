// Etsy app key configuration (task E04a): both variables or neither, a bad value stops the worker with the variable NAMED and never echoed. No database.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConfigError, readSettings } from '../src/config.ts'

const base = { DATABASE_URL: 'postgres://u:p@h/x' }
const KEY = 'AbCd1234EfGh5678IjKl9012'
const SECRET = 'sEcReT_value_123'
const messageOf = (env: Record<string, string>): string => {
  try {
    readSettings(env)
  } catch (error) {
    assert.ok(error instanceof ConfigError)
    return error.message
  }
  assert.fail('expected a ConfigError')
}

test('no Etsy variables: no Etsy settings, the worker behaves as before', () => {
  assert.equal(readSettings(base).etsy, undefined)
  assert.equal(readSettings({ ...base, ETSY_API_KEY: '', ETSY_SHARED_SECRET: ' ' }).etsy, undefined)
})

test('both variables: the key is read, trimmed', () => {
  assert.deepEqual(readSettings({ ...base, ETSY_API_KEY: ` ${KEY} `, ETSY_SHARED_SECRET: SECRET }).etsy, { keystring: KEY, sharedSecret: SECRET })
})

test('one variable without the other stops the worker, naming both and echoing neither value', () => {
  for (const env of [{ ETSY_API_KEY: KEY }, { ETSY_SHARED_SECRET: SECRET }] as Array<Record<string, string>>) {
    const message = messageOf({ ...base, ...env })
    assert.match(message, /ETSY_API_KEY and ETSY_SHARED_SECRET must be set together/)
    assert.ok(!message.includes(KEY) && !message.includes(SECRET))
  }
})

test('a value of the wrong shape stops the worker without echoing it', () => {
  const message = messageOf({ ...base, ETSY_API_KEY: KEY, ETSY_SHARED_SECRET: 'has space' })
  assert.match(message, /ETSY_SHARED_SECRET must be/)
  assert.ok(!message.includes('has space') && !message.includes(KEY))
})
