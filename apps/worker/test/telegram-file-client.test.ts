// The real Telegram file client against the LOCAL fake Bot API (task C01). No database, no real network, no real token.
import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { createServer } from 'node:http'
import { after, before, beforeEach, describe, test } from 'node:test'
import type { AddressInfo } from 'node:net'
import { BotApi } from '../src/telegram/api.ts'
import { TelegramFileError, type TelegramFileClient } from '../src/telegram/file-client.ts'
import { BOT_API_DOWNLOAD_LIMIT, createTelegramFileClient, validateFilePath } from '../src/telegram/real-file-client.ts'
import { FAKE_TOKEN, FakeBotApi } from '../test-support/fake-bot-api.ts'

let fake: FakeBotApi
let alerts = 0
let client: TelegramFileClient
const make = (timeouts = {}) => createTelegramFileClient(new BotApi({ token: FAKE_TOKEN, apiBase: fake.url }), { timeouts, onUnauthorized: () => void alerts++ })
before(async () => {
  fake = await FakeBotApi.start()
})
after(async () => {
  await fake.close()
})
beforeEach(() => {
  fake.script.clear()
  fake.files.clear()
  fake.downloadHits = 0
  alerts = 0
  client = make()
})

const read = async (stream: NodeJS.ReadableStream): Promise<Buffer> => {
  const parts: Buffer[] = []
  for await (const c of stream) parts.push(c as Buffer)
  return Buffer.concat(parts)
}
const failure = async (run: () => Promise<unknown>): Promise<TelegramFileError> => {
  try {
    await run()
  } catch (error) {
    assert.ok(error instanceof TelegramFileError, `a TelegramFileError, got ${String(error)}`)
    return error
  }
  assert.fail('expected a failure')
}
/** Nothing that could identify the token, the path or the file id may be reachable from a thrown value. */
const assertClean = (error: unknown, ...secrets: string[]) => {
  const dump = [String(error), (error as Error).message, JSON.stringify(error), inspect(error, { depth: 6, showHidden: true })].join('\n')
  for (const secret of [FAKE_TOKEN, FAKE_TOKEN.split(':')[1]!, fake.url, ...secrets]) assert.ok(!dump.includes(secret), `leaked ${secret.slice(0, 6)}`)
}

describe('success', () => {
  test('getFile then download: the bytes, the declared size, and the file endpoint carries the token', async () => {
    fake.addFile('FILE-ID-1', { path: 'photos/file_1.jpg', bytes: Buffer.from('hello bytes') })
    const file = await client.getFile('FILE-ID-1', { maxBytes: 1000 })
    assert.equal(file.size, 11)
    assert.equal((await read(file.stream)).toString(), 'hello bytes')
    assert.equal(fake.downloadHits, 1)
  })
  test('a missing declared size gives null and the Content-Length is used', async () => {
    fake.addFile('F', { path: 'photos/a.png', bytes: Buffer.from('abc'), declaredSize: null })
    const file = await client.getFile('F', { maxBytes: 1000 })
    assert.equal(file.size, 3)
    await read(file.stream)
  })
})

describe('size limits', () => {
  test('declared too large by getFile', async () => {
    fake.addFile('F', { path: 'photos/a.jpg', bytes: Buffer.from('x'), declaredSize: 5000 })
    const error = await failure(() => client.getFile('F', { maxBytes: 1000 }))
    assert.equal(error.code, 'too_large')
    assert.equal(error.retryable, false)
    assert.equal(fake.downloadHits, 0, 'refused before the download')
  })
  test('the 20 MB Bot API cap is a permanent too_large even when the caller allows more', async () => {
    fake.addFile('F', { path: 'photos/a.jpg', bytes: Buffer.from('x'), declaredSize: BOT_API_DOWNLOAD_LIMIT + 1 })
    assert.equal((await failure(() => client.getFile('F', { maxBytes: 100 * 1024 * 1024 }))).code, 'too_large')
  })
  test('Telegram answering 400 "file is too big" is too_large', async () => {
    fake.plan('getFile', { status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: file is too big' } })
    assert.equal((await failure(() => client.getFile('F', { maxBytes: 1000 }))).code, 'too_large')
  })
  test('declared by Content-Length', async () => {
    fake.addFile('F', { path: 'photos/a.jpg', bytes: Buffer.alloc(5000), declaredSize: 10 })
    assert.equal((await failure(() => client.getFile('F', { maxBytes: 1000 }))).code, 'too_large')
  })
  test('lying about the size: stopped while streaming', async () => {
    fake.addFile('F', { path: 'photos/a.jpg', bytes: Buffer.alloc(2000), declaredSize: 10 })
    fake.plan('download', { raw: Buffer.alloc(5000, 1) }) // no Content-Length semantics trusted: the body is longer than allowed
    const file = await client.getFile('F', { maxBytes: 1000 })
    const error = await failure(() => read(file.stream))
    assert.equal(error.code, 'too_large')
  })
})

describe('file_path validation', () => {
  test('the accepted and refused forms', () => {
    for (const ok of ['photos/file_1.jpg', 'documents/a-b_c.png', 'x']) assert.equal(validateFilePath(ok), ok)
    const refused = ['', '/etc/passwd', '../x', 'a/../b', 'a/./b', 'a//b', 'http://evil.test/x', 'https:evil', 'a:b', 'a b', 'a\nb', 'a\u0000b', 'a?x=1', 'a#f', 'a\\b', 'a%2e%2e/b', 'a@b', '.', '..', 'a/', 'x'.repeat(257), 12, null, undefined, {}, ['a']]
    for (const bad of refused) assert.equal(validateFilePath(bad), null, String(bad))
  })
  test('a response with a bad path is not_found and the path is never requested or echoed', async () => {
    for (const evil of ['../../etc/passwd', 'http://evil.test/x', '//evil.test/x', '/abs']) {
      fake.plan('getFile', { body: { ok: true, result: { file_id: 'F', file_path: evil, file_size: 3 } } })
      const error = await failure(() => client.getFile('F', { maxBytes: 1000 }))
      assert.equal(error.code, 'not_found')
      assertClean(error, evil)
    }
    assert.equal(fake.downloadHits, 0)
  })
})

describe('error classification (and nothing leaks)', () => {
  const secretId = 'SECRET-FILE-ID-xyz'
  const cases: Array<[string, () => void, string, boolean]> = [
    ['getFile 400 unknown file', () => fake.plan('getFile', { status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: wrong file_id' } }), 'not_found', false],
    ['getFile 404', () => fake.plan('getFile', { status: 404, body: { ok: false, error_code: 404, description: 'Not Found' } }), 'not_found', false],
    ['getFile 401', () => fake.plan('getFile', { status: 401, body: { ok: false, error_code: 401, description: 'Unauthorized' } }), 'unauthorized', false],
    ['getFile 403', () => fake.plan('getFile', { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden' } }), 'unauthorized', false],
    ['getFile 500', () => fake.plan('getFile', { status: 500, body: { ok: false } }), 'server_error', true],
    ['getFile 502 html', () => fake.plan('getFile', { status: 502, raw: Buffer.from('<html>bad gateway</html>') }), 'server_error', true],
    ['getFile connection dropped', () => fake.plan('getFile', { drop: true }), 'network', true],
    ['getFile redirect', () => fake.plan('getFile', { status: 302, headers: { location: 'https://evil.test/' }, body: {} }), 'network', true],
    ['download 404', () => { fake.addFile(secretId, { path: 'p/a.jpg', bytes: Buffer.from('x') }); fake.plan('download', { status: 404, body: {} }) }, 'not_found', false],
    ['download 403', () => { fake.addFile(secretId, { path: 'p/a.jpg', bytes: Buffer.from('x') }); fake.plan('download', { status: 403, body: {} }) }, 'unauthorized', false],
    ['download 500', () => { fake.addFile(secretId, { path: 'p/a.jpg', bytes: Buffer.from('x') }); fake.plan('download', { status: 503, body: {} }) }, 'server_error', true],
    ['download redirect', () => { fake.addFile(secretId, { path: 'p/a.jpg', bytes: Buffer.from('x') }); fake.plan('download', { status: 301, headers: { location: 'https://evil.test/x' }, body: {} }) }, 'network', true],
    ['download dropped', () => { fake.addFile(secretId, { path: 'p/a.jpg', bytes: Buffer.from('x') }); fake.plan('download', { drop: true }) }, 'network', true],
  ]
  for (const [name, arrange, code, retryable] of cases) {
    test(name, async () => {
      arrange()
      const error = await failure(() => client.getFile(secretId, { maxBytes: 1000 }))
      assert.equal(error.code, code)
      assert.equal(error.retryable, retryable)
      assert.equal(error.message, code, 'the message is the code only')
      assertClean(error, secretId, 'p/a.jpg')
    })
  }
  test('429 is retryable with retryAfterMs from parameters.retry_after (getFile) and from the header (download)', async () => {
    fake.plan('getFile', { status: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } } })
    const a = await failure(() => client.getFile('F', { maxBytes: 1000 }))
    assert.deepEqual([a.code, a.retryable, a.retryAfterMs], ['rate_limited', true, 7000])
    fake.addFile('F', { path: 'p/a.jpg', bytes: Buffer.from('x') })
    fake.plan('download', { status: 429, headers: { 'retry-after': '3' }, body: {} })
    const b = await failure(() => client.getFile('F', { maxBytes: 1000 }))
    assert.deepEqual([b.code, b.retryAfterMs], ['rate_limited', 3000])
    fake.plan('getFile', { status: 429, body: { ok: false, parameters: { retry_after: 999999 } } })
    assert.equal((await failure(() => client.getFile('F', { maxBytes: 1000 }))).retryAfterMs, 3_600_000, 'capped at one hour')
  })
  test('401 and 403 alert once per client', async () => {
    for (let i = 0; i < 3; i++) {
      fake.plan('getFile', { status: i === 1 ? 403 : 401, body: { ok: false } })
      assert.equal((await failure(() => client.getFile('F', { maxBytes: 1000 }))).code, 'unauthorized')
    }
    assert.equal(alerts, 1)
  })
  test('a wrong token reaches the fake as 401: unauthorized, and the token is not in the error', async () => {
    const wrong = createTelegramFileClient(new BotApi({ token: '999999999:AAWRONGwrongWRONGwrongWRONGwrongWRONG', apiBase: fake.url }))
    const error = await failure(() => wrong.getFile('F', { maxBytes: 1000 }))
    assert.equal(error.code, 'unauthorized')
    assertClean(error, '999999999:AAWRONGwrongWRONGwrongWRONGwrongWRONG')
  })
  test('a connection refused (nothing listens) is a network error without the URL', async () => {
    const dead = createServer()
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', r))
    const port = (dead.address() as AddressInfo).port
    await new Promise<void>((r) => dead.close(() => r()))
    const c = createTelegramFileClient(new BotApi({ token: FAKE_TOKEN, apiBase: `http://127.0.0.1:${port}` }))
    const error = await failure(() => c.getFile('F', { maxBytes: 1000 }))
    assert.equal(error.code, 'network')
    assertClean(error, String(port))
  })
})

describe('timeouts', () => {
  test('connect timeout on getFile', async () => {
    fake.plan('getFile', { hang: true })
    const error = await failure(() => make({ connectMs: 80 }).getFile('F', { maxBytes: 1000 }))
    assert.equal(error.code, 'timeout')
    assert.equal(error.retryable, true)
  })
  test('connect timeout on the download', async () => {
    fake.addFile('F', { path: 'p/a.jpg', bytes: Buffer.from('x') })
    fake.plan('download', { hang: true })
    assert.equal((await failure(() => make({ connectMs: 80 }).getFile('F', { maxBytes: 1000 }))).code, 'timeout')
  })
  test('idle timeout while streaming (body stalls)', async () => {
    fake.addFile('F', { path: 'p/a.jpg', bytes: Buffer.from('x') })
    fake.plan('download', { raw: Buffer.from('partial'), stall: true, headers: { 'content-length': '100' } })
    const file = await make({ idleMs: 80 }).getFile('F', { maxBytes: 1000 })
    assert.equal((await failure(() => read(file.stream))).code, 'timeout')
  })
  test('the caller signal aborts the whole operation', async () => {
    fake.plan('getFile', { hang: true })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 60)
    const error = await failure(() => client.getFile('F', { maxBytes: 1000, signal: controller.signal }))
    assert.equal(error.code, 'timeout')
  })
  test('the overall deadline bounds a slow body', async () => {
    fake.addFile('F', { path: 'p/a.jpg', bytes: Buffer.from('x') })
    fake.plan('download', { raw: Buffer.from('partial'), stall: true, headers: { 'content-length': '100' } })
    const file = await make({ deadlineMs: 120, idleMs: 10_000 }).getFile('F', { maxBytes: 1000 })
    assert.equal((await failure(() => read(file.stream))).code, 'timeout')
  })
})
