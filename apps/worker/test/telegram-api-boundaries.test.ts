// Mutation-testing additions (task C10): the classification tables and failure mapping of the Telegram transport (local fake only, no token).
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { BotApi, BotApiError, reasonOf, retryAfterMs, sleepUnlessAborted, statusToCode, wrapFetchError } from '../src/telegram/api.ts'
import { FakeBotApi, FAKE_TOKEN } from '../test-support/fake-bot-api.ts'

test('reasonOf: fixed classes from Telegram descriptions, case-insensitive', () => {
  const table: Array<[unknown, string]> = [
    ['Bad Request: chat not found', 'chat_not_found'], ['CHAT NOT FOUND', 'chat_not_found'], ['Forbidden: bot was blocked by the user', 'blocked'],
    ['Forbidden: user is deactivated', 'deactivated'], ['Forbidden: bot was kicked from the group chat', 'deactivated'], ['Forbidden: CHAT_WRITE_FORBIDDEN', 'deactivated'],
    ['Bad Request: file is too big', 'file_too_big'], ['Bad Request: message is too long', 'message_too_long'], ['Bad Request: wrong file_id or the file is temporarily unavailable', 'file_not_found'],
    ['Bad Request: invalid file id', 'file_not_found'], ['Bad Request: file not found', 'file_not_found'], ['something else', 'other'], ['', 'other'], [undefined, 'other'], [5, 'other'], [null, 'other'],
  ]
  for (const [input, expected] of table) assert.equal(reasonOf(input), expected, String(input))
})

test('retryAfterMs: seconds to milliseconds, at least 1 s, at most 1 h, nothing for bad values', () => {
  assert.equal(retryAfterMs(5), 5000)
  assert.equal(retryAfterMs(0), 1000)
  assert.equal(retryAfterMs(0.2), 1000)
  assert.equal(retryAfterMs(1.2), 1200)
  assert.equal(retryAfterMs(1.0004), 1001)
  assert.equal(retryAfterMs(3600), 3_600_000)
  assert.equal(retryAfterMs(3601), 3_600_000)
  assert.equal(retryAfterMs(1e12), 3_600_000)
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '5', null, undefined]) assert.equal(retryAfterMs(bad), undefined)
})

test('statusToCode and wrapFetchError', () => {
  const table: Array<[number, string]> = [[401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [409, 'conflict'], [429, 'rate_limited'], [500, 'server_error'], [503, 'server_error'], [599, 'server_error'], [400, 'bad_request'], [418, 'bad_request'], [499, 'bad_request'], [399, 'server_error'], [302, 'server_error'], [200, 'server_error']]
  for (const [status, code] of table) assert.equal(statusToCode(status), code, String(status))
  assert.equal(wrapFetchError(false, true).code, 'aborted')
  assert.equal(wrapFetchError(true, true).code, 'aborted')
  assert.equal(wrapFetchError(true, false).code, 'timeout')
  assert.equal(wrapFetchError(false, false).code, 'network')
})

test('BotApiError carries only the code as its message', () => {
  const e = new BotApiError('rate_limited', { status: 429, reason: 'blocked', retryAfterMs: 1500 })
  assert.deepEqual([e.name, e.message, e.code, e.status, e.reason, e.retryAfterMs], ['BotApiError', 'rate_limited', 'rate_limited', 429, 'blocked', 1500])
  const plain = new BotApiError('network')
  assert.deepEqual([plain.status, plain.reason, plain.retryAfterMs], [undefined, 'other', undefined])
})

test('urls: the base loses trailing slashes, the token is only in the path', () => {
  const api = new BotApi({ token: 'T', apiBase: 'https://example.test///' })
  assert.equal(api.methodUrl('getMe'), 'https://example.test/botT/getMe')
  assert.equal(api.fileUrl('photos/a.jpg'), 'https://example.test/file/botT/photos/a.jpg')
})

test('sleepUnlessAborted ends early and quietly when aborted, and waits otherwise', async () => {
  const c = new AbortController()
  const start = Date.now()
  setTimeout(() => c.abort(), 20)
  await sleepUnlessAborted(5000, c.signal)
  assert.ok(Date.now() - start < 2000)
  const t = Date.now()
  await sleepUnlessAborted(60, new AbortController().signal)
  assert.ok(Date.now() - t >= 50)
})

let fake: FakeBotApi
before(async () => {
  fake = await FakeBotApi.start()
})
after(() => fake.close())
const api = () => new BotApi({ token: FAKE_TOKEN, apiBase: fake.url })
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    assert.ok(e instanceof BotApiError)
    return e
  }
  assert.fail('expected a BotApiError')
}

test('call returns the result of a good envelope, including a falsy one', async () => {
  const me = await api().call<{ username: string }>('getMe', {}, { timeoutMs: 2000 })
  assert.equal(me.username, 'fake_shop_bot')
  fake.plan('sendMessage', { body: { ok: true, result: 0 } })
  assert.equal(await api().call('sendMessage', {}, { timeoutMs: 2000 }), 0)
  fake.plan('sendMessage', { body: { ok: true, result: null } })
  assert.equal(await api().call('sendMessage', {}, { timeoutMs: 2000 }), null)
})

test('call: a 200 without the documented envelope is invalid_response with the status', async () => {
  for (const body of [{ ok: false, result: 1 }, { ok: true }, { result: 1 }, [], 'x', 5]) {
    fake.plan('sendMessage', { body })
    const e = await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))
    assert.deepEqual([e.code, e.status], ['invalid_response', 200], JSON.stringify(body))
  }
  fake.plan('sendMessage', { raw: Buffer.from('not json'), status: 200 })
  assert.equal((await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))).code, 'invalid_response')
  fake.plan('sendMessage', { raw: Buffer.from(''), status: 200 })
  assert.equal((await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))).code, 'invalid_response')
})

test('call: error statuses map to codes, reasons and retry delays', async () => {
  fake.plan('sendMessage', { status: 429, body: { ok: false, description: 'Too Many Requests', parameters: { retry_after: 7 } } })
  let e = await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))
  assert.deepEqual([e.code, e.status, e.reason, e.retryAfterMs], ['rate_limited', 429, 'other', 7000])
  fake.plan('sendMessage', { status: 403, body: { ok: false, description: 'Forbidden: bot was blocked by the user' } })
  e = await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))
  assert.deepEqual([e.code, e.status, e.reason, e.retryAfterMs], ['forbidden', 403, 'blocked', undefined])
  fake.plan('sendMessage', { status: 502, raw: Buffer.from('<html>bad gateway</html>') })
  e = await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))
  assert.deepEqual([e.code, e.status, e.reason], ['server_error', 502, 'other'])
  fake.plan('sendMessage', { status: 409, body: { ok: false } })
  assert.equal((await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))).code, 'conflict')
  fake.plan('sendMessage', { status: 400, body: [1, 2] })
  assert.equal((await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))).code, 'bad_request')
  fake.plan('sendMessage', { status: 400, body: null as never })
  assert.equal((await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))).code, 'bad_request')
})

test('call: a wrong token is unauthorized, a dropped connection is network, a slow answer is timeout, an abort is aborted', async () => {
  const wrong = new BotApi({ token: '1:wrong', apiBase: fake.url })
  assert.equal((await failure(wrong.call('getMe', {}, { timeoutMs: 2000 }))).code, 'unauthorized')
  fake.plan('getMe', { drop: true })
  assert.equal((await failure(api().call('getMe', {}, { timeoutMs: 2000 }))).code, 'network')
  fake.plan('getMe', { hang: true })
  assert.equal((await failure(api().call('getMe', {}, { timeoutMs: 100 }))).code, 'timeout')
  fake.plan('getMe', { hang: true })
  const c = new AbortController()
  setTimeout(() => c.abort(), 50)
  assert.equal((await failure(api().call('getMe', {}, { timeoutMs: 5000, signal: c.signal }))).code, 'aborted')
  const pre = new AbortController()
  pre.abort()
  assert.equal((await failure(api().call('getMe', {}, { timeoutMs: 5000, signal: pre.signal }))).code, 'aborted')
  const unreachable = new BotApi({ token: FAKE_TOKEN, apiBase: 'http://127.0.0.1:1' })
  assert.equal((await failure(unreachable.call('getMe', {}, { timeoutMs: 2000 }))).code, 'network')
})

test('call: a body over the cap is response_too_large, at the cap it is fine; a redirect is refused', async () => {
  const payload = (n: number) => JSON.stringify({ ok: true, result: 'x'.repeat(n) })
  const exact = payload(100)
  fake.plan('sendMessage', { raw: Buffer.from(exact), status: 200, headers: { 'content-type': 'application/json' } })
  assert.equal(await api().call('sendMessage', {}, { timeoutMs: 2000, maxBytes: Buffer.byteLength(exact) }), 'x'.repeat(100))
  fake.plan('sendMessage', { raw: Buffer.from(exact), status: 200 })
  assert.equal((await failure(api().call('sendMessage', {}, { timeoutMs: 2000, maxBytes: Buffer.byteLength(exact) - 1 }))).code, 'response_too_large')
  fake.plan('sendMessage', { raw: Buffer.from(''), status: 302, headers: { location: `${fake.url}/elsewhere` } })
  assert.equal((await failure(api().call('sendMessage', {}, { timeoutMs: 2000 }))).code, 'network')
})
