// eBay keyset configuration (task E02): all three variables of an environment or none, a bad value stops the worker with the variables NAMED and never echoed. No database.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConfigError, readSettings } from '../src/config.ts'

const base = { DATABASE_URL: 'postgres://u:p@h/x' }
const ID = 'AbCd1234EfGh5678'
const SECRET = 'sEcReT_value_123456'
const RUNAME = 'Some_RuName-abcdef'
const sandbox = { EBAY_SANDBOX_CLIENT_ID: ID, EBAY_SANDBOX_CLIENT_SECRET: SECRET, EBAY_SANDBOX_RUNAME: RUNAME }
const messageOf = (env: Record<string, string>): string => {
  try {
    readSettings(env)
  } catch (error) {
    assert.ok(error instanceof ConfigError)
    return error.message
  }
  assert.fail('expected a ConfigError')
}

test('no eBay variables: no eBay settings, the worker behaves as before', () => {
  assert.equal(readSettings(base).ebay, undefined)
  assert.equal(readSettings({ ...base, EBAY_SANDBOX_CLIENT_ID: '', EBAY_SANDBOX_CLIENT_SECRET: ' ' }).ebay, undefined)
})

test('a complete sandbox set: that environment is read, the other is absent', () => {
  const ebay = readSettings({ ...base, ...sandbox }).ebay
  assert.equal(ebay?.production, undefined) // before deepEqual: it narrows `ebay` to the compared literal
  assert.deepEqual(ebay, { sandbox: { clientId: ID, clientSecret: SECRET, ruName: RUNAME } })
})

test('part of an environment stops the worker, naming variables and echoing no value', () => {
  for (const drop of ['EBAY_SANDBOX_CLIENT_ID', 'EBAY_SANDBOX_CLIENT_SECRET', 'EBAY_SANDBOX_RUNAME']) {
    const env: Record<string, string> = { ...base, ...sandbox }
    delete env[drop]
    const message = messageOf(env)
    assert.match(message, /EBAY_SANDBOX_/)
    for (const value of [ID, SECRET, RUNAME]) assert.ok(!message.includes(value), 'no value in the message')
  }
})

test('a value of the wrong shape stops the worker without echoing it', () => {
  const message = messageOf({ ...base, ...sandbox, EBAY_SANDBOX_CLIENT_SECRET: 'has space' })
  assert.match(message, /EBAY_SANDBOX_CLIENT_SECRET/)
  assert.ok(!message.includes('has space') && !message.includes(ID) && !message.includes(RUNAME))
})

test('the production keyset stops the worker until the account-deletion endpoint exists (task E05), naming variables and echoing no value', () => {
  const production = { EBAY_PRODUCTION_CLIENT_ID: ID, EBAY_PRODUCTION_CLIENT_SECRET: SECRET, EBAY_PRODUCTION_RUNAME: RUNAME }
  for (const env of [production, { ...sandbox, ...production }]) {
    const message = messageOf({ ...base, ...env })
    assert.match(message, /EBAY_PRODUCTION_/)
    assert.match(message, /E05/)
    for (const value of [ID, SECRET, RUNAME]) assert.ok(!message.includes(value), 'no value in the message')
  }
})
