// eBay keyset configuration (task E02): all three variables of an environment or none, a bad value stops the worker with the variables NAMED and never echoed. No database.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConfigError, readSettings } from '../src/config.ts'

const base = { DATABASE_URL: 'postgres://u:p@h/x' }
const ID = 'Owner-AppName-SBX-abcd1234-EFGH5678'
const SECRET = 'sEcReT_value_123456'
const RUNAME = 'Some_RuName-abcdef'
const sandbox = { EBAY_APP_ID: ID, EBAY_CERT_ID: SECRET, EBAY_RUNAME: RUNAME }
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
  assert.equal(readSettings({ ...base, EBAY_APP_ID: '', EBAY_CERT_ID: ' ' }).ebay, undefined)
})

test('a complete set with a -SBX- App ID: the sandbox keyset is read, production is absent', () => {
  const ebay = readSettings({ ...base, ...sandbox }).ebay
  assert.equal(ebay?.production, undefined) // before deepEqual: it narrows `ebay` to the compared literal
  assert.deepEqual(ebay, { sandbox: { clientId: ID, clientSecret: SECRET, ruName: RUNAME } })
})

test('part of the keyset stops the worker, naming variables and echoing no value', () => {
  for (const drop of ['EBAY_APP_ID', 'EBAY_CERT_ID', 'EBAY_RUNAME']) {
    const env: Record<string, string> = { ...base, ...sandbox }
    delete env[drop]
    const message = messageOf(env)
    assert.match(message, /EBAY_APP_ID, EBAY_CERT_ID, EBAY_RUNAME/)
    for (const value of [ID, SECRET, RUNAME]) assert.ok(!message.includes(value), 'no value in the message')
  }
})

test('a value of the wrong shape stops the worker without echoing it', () => {
  const message = messageOf({ ...base, ...sandbox, EBAY_CERT_ID: 'has space' })
  assert.match(message, /EBAY_CERT_ID/)
  assert.ok(!message.includes('has space') && !message.includes(ID) && !message.includes(RUNAME))
})

test('a -PRD- App ID stops the worker (production is switched off, owner decision #170), naming the variable and echoing no value', () => {
  const production = { EBAY_APP_ID: 'Owner-AppName-PRD-abcd1234-EFGH5678', EBAY_CERT_ID: SECRET, EBAY_RUNAME: RUNAME }
  const message = messageOf({ ...base, ...production })
  assert.match(message, /EBAY_APP_ID/)
  assert.match(message, /switched off/)
  for (const value of [production.EBAY_APP_ID, SECRET, RUNAME]) assert.ok(!message.includes(value), 'no value in the message')
})

test('an App ID that is neither -SBX- nor -PRD- stops the worker without echoing it', () => {
  const message = messageOf({ ...base, ...sandbox, EBAY_APP_ID: 'Owner-AppName-XYZ-abcd1234-EFGH5678' })
  assert.match(message, /EBAY_APP_ID/)
  assert.ok(!message.includes('XYZ'))
})
