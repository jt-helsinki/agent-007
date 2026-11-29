// The real notification sender against the LOCAL fake Bot API (task C01). No database, no real network, no real token.
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { after, before, beforeEach, test } from 'node:test'
import { NonRetryableError } from '@marketplace/db'
import { NotificationDeferredError } from '../src/notifications/sender.ts'
import { BotApi } from '../src/telegram/api.ts'
import { createTelegramSender, MAX_MESSAGE_CHARS } from '../src/telegram/real-sender.ts'
import { FAKE_TOKEN, FakeBotApi } from '../test-support/fake-bot-api.ts'

let fake: FakeBotApi
let alerts = 0
const sender = () => createTelegramSender(new BotApi({ token: FAKE_TOKEN, apiBase: fake.url }), { onUnauthorized: () => void alerts++, timeoutMs: 300 })
before(async () => {
  fake = await FakeBotApi.start()
})
after(async () => fake.close())
beforeEach(() => {
  fake.script.clear()
  fake.sent.length = 0
  alerts = 0
})
const fails = async (run: () => Promise<unknown>): Promise<Error> => {
  try {
    await run()
  } catch (error) {
    const dump = `${String(error)} ${JSON.stringify(error)} ${inspect(error, { depth: 5, showHidden: true })}`
    for (const secret of [FAKE_TOKEN, FAKE_TOKEN.split(':')[1]!, fake.url, '4242']) assert.ok(!dump.includes(secret), 'nothing identifying leaks')
    return error as Error
  }
  assert.fail('expected a failure')
}

test('success: HTML, no link preview, the message id comes back', async () => {
  const sent = await sender().send('4242', '<b>Hi</b>', { parseMode: 'HTML' })
  assert.equal(typeof sent.messageId, 'number')
  assert.deepEqual(fake.sent.map((b) => [b.chat_id, b.text, b.parse_mode, b.disable_web_page_preview]), [[4242, '<b>Hi</b>', 'HTML', true]])
})

test('the text limit and a malformed chat id are refused before any request', async () => {
  assert.ok((await fails(() => sender().send('4242', 'x'.repeat(MAX_MESSAGE_CHARS + 1), { parseMode: 'HTML' }))) instanceof NonRetryableError)
  assert.ok((await fails(() => sender().send('4242', '', { parseMode: 'HTML' }))) instanceof NonRetryableError)
  assert.ok((await fails(() => sender().send('@channel', 'x', { parseMode: 'HTML' }))) instanceof NonRetryableError)
  await sender().send('4242', 'x'.repeat(MAX_MESSAGE_CHARS), { parseMode: 'HTML' })
  assert.equal(fake.sent.length, 1)
})

test('400 chat not found, 400 bad request, 403 blocked and 403 deactivated are NonRetryableError', async () => {
  const table: Array<[number, string]> = [
    [400, 'Bad Request: chat not found'],
    [400, "Bad Request: can't parse entities"],
    [403, 'Forbidden: bot was blocked by the user'],
    [403, 'Forbidden: user is deactivated'],
  ]
  for (const [status, description] of table) {
    fake.plan('sendMessage', { status, body: { ok: false, error_code: status, description } })
    const error = await fails(() => sender().send('4242', 'x', { parseMode: 'HTML' }))
    assert.ok(error instanceof NonRetryableError, description)
  }
})

test('429 defers with retry_after (the notification handler keeps the row pending); without it a default; capped at one hour', async () => {
  fake.plan('sendMessage', { status: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 12', parameters: { retry_after: 12 } } })
  const error = await fails(() => sender().send('4242', 'x', { parseMode: 'HTML' }))
  assert.ok(error instanceof NotificationDeferredError)
  assert.equal(error.retryAfterMs, 12_000)
  fake.plan('sendMessage', { status: 429, body: { ok: false } })
  assert.equal(((await fails(() => sender().send('4242', 'x', { parseMode: 'HTML' }))) as NotificationDeferredError).retryAfterMs, 30_000)
  fake.plan('sendMessage', { status: 429, body: { ok: false, parameters: { retry_after: 10 ** 9 } } })
  assert.equal(((await fails(() => sender().send('4242', 'x', { parseMode: 'HTML' }))) as NotificationDeferredError).retryAfterMs, 3_600_000)
})

test('5xx, a dropped connection, a redirect, a timeout and a body without a message id are retryable plain errors', async () => {
  const steps = [{ status: 500, body: { ok: false } }, { status: 502, raw: Buffer.from('<html>') }, { drop: true }, { status: 302, headers: { location: 'https://evil.test' }, body: {} }, { hang: true }, { body: { ok: true, result: {} } }]
  for (const step of steps) {
    fake.plan('sendMessage', step)
    const error = await fails(() => sender().send('4242', 'x', { parseMode: 'HTML' }))
    assert.ok(!(error instanceof NonRetryableError) && !(error instanceof NotificationDeferredError), JSON.stringify(step))
  }
})

test('401 is retryable (the owner can fix the token) and alerts once', async () => {
  const s = sender()
  for (let i = 0; i < 2; i++) {
    fake.plan('sendMessage', { status: 401, body: { ok: false, description: 'Unauthorized' } })
    const error = await fails(() => s.send('4242', 'x', { parseMode: 'HTML' }))
    assert.ok(!(error instanceof NonRetryableError))
    assert.match(error.message, /unauthorized/)
  }
  assert.equal(alerts, 1)
})
