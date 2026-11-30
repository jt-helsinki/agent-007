// The Telegram poller (task C01) against real PostgreSQL (app role) and the LOCAL fake Bot API: persistence and offset ordering, poison
// updates, replay, error handling without a tight loop, shutdown, seeding, replies. No real network, no real token.
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { NOTIFICATION_SETTINGS_KEY, persistTelegramUpdate, recordIncomingMessage, TELEGRAM_OFFSET_KEY } from '@marketplace/db'
import { BotApi, sleepUnlessAborted } from '../src/telegram/api.ts'
import { startTelegramPoller, type PollerTuning, type RunningPoller } from '../src/telegram/poller.ts'
import { FAKE_TOKEN, FakeBotApi } from '../test-support/fake-bot-api.ts'
import { newWorkspace, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'

const OWNER = 4242
const STRANGER = 7100200301 // a canary: this exact number must never reach a log line, a status row or a reply
const CANARY_TEXT = 'leak-canary-text-9d41'
const BOT_ID = FAKE_TOKEN.split(':')[0]!
let h: Handles
let fake: FakeBotApi
let workspaceId: string
let poller: RunningPoller | undefined
let lines: string[] = []
let alerts = 0
let slept: number[] = []

before(async () => {
  fake = await FakeBotApi.start()
  if (skipDb) return
  await prepare()
  h = openPools()
})
after(async () => {
  await fake.close()
  await h?.close()
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  workspaceId = await newWorkspace(h.owner)
  fake.updates.length = 0
  fake.sent.length = 0
  fake.getUpdatesRequests.length = 0
  fake.script.clear()
  fake.calls.length = 0
  fake.holdCapMs = 150
  lines = []
  alerts = 0
  slept = []
})
afterEach(async () => {
  await poller?.stop()
  poller = undefined
})

/** A sleep that records the requested delay and returns quickly (the delay VALUES are what the tests assert), unless aborted. */
const fastSleep: PollerTuning['sleep'] = (ms, signal) =>
  new Promise((resolve) => {
    slept.push(ms)
    const timer = setTimeout(resolve, 5)
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true })
  })
const start = (over: Partial<Parameters<typeof startTelegramPoller>[0]> = {}, tuning: Partial<PollerTuning> = {}) => {
  poller = startTelegramPoller({
    db: h.appDb, api: new BotApi({ token: FAKE_TOKEN, apiBase: fake.url }), botId: BOT_ID, allowedUserIds: [BigInt(OWNER)],
    log: (line) => lines.push(line), onUnauthorized: () => void alerts++,
    tuning: { sleep: fastSleep, longPollSeconds: 1, minEmptyPollMs: 20, ...tuning }, ...over,
  })
  return poller
}
const photo = (updateId: number, caption = 'Blue jacket', extra: Record<string, unknown> = {}) =>
  FakeBotApi.message(updateId, OWNER, { photo: [{ file_id: `F${updateId}`, file_unique_id: `U${updateId}`, width: 800, height: 600, file_size: 5000 }], caption }, extra)
const text = (updateId: number, body: string, userId = OWNER) => FakeBotApi.message(updateId, userId, { text: body })
const offsetRow = async () => (await h.owner.query(`select value from settings where key = $1`, [TELEGRAM_OFFSET_KEY])).rows[0]?.value as { next: number; botId: string; lastAcceptedAt?: string } | undefined
const count = async (table: string) => Number((await h.owner.query(`select count(*)::int as n from ${table}`)).rows[0].n)
const jobs = async () => Number((await h.owner.query(`select count(*)::int as n from graphile_worker.jobs`)).rows[0].n)
const offsetIs = (next: number) => async () => ((await offsetRow())?.next === next ? true : undefined)

describe('persistence and the offset', { skip: skipDb }, () => {
  test('a photo is persisted, the offset advances after it, the next poll confirms it', async () => {
    fake.push(photo(100, 'Blue jacket', { media_group_id: 'G1' }))
    start()
    await until('offset 101', offsetIs(101))
    const stored = await offsetRow()
    assert.deepEqual([stored?.next, stored?.botId, typeof (stored as { lastAcceptedAt?: string }).lastAcceptedAt], [101, BOT_ID, 'string'])
    assert.equal(await count('telegram_messages'), 1)
    assert.equal(await count('telegram_files'), 1)
    const file = (await h.owner.query(`select file_id from telegram_files`)).rows[0]
    assert.equal(file.file_id, 'F100')
    await until('the next getUpdates carries offset 101 and allowed_updates ["message"]', async () => fake.getUpdatesRequests.some((r) => r.offset === 101) || undefined)
    assert.ok(fake.getUpdatesRequests.every((r) => JSON.stringify(r.allowed_updates) === '["message"]'))
    // the intake armed the finalise timer in the same transaction (downloads are enqueued when the product is created)
    assert.equal(await jobs(), 1)
  })

  test('a duplicate update (same id twice, and the same message under a new update id) persists once', async () => {
    fake.push(photo(100), photo(100))
    fake.push({ ...photo(101), message: { ...(photo(100).message as object) } }) // same chat+message id, new update id
    start()
    await until('offset 102', offsetIs(102))
    assert.equal(await count('telegram_messages'), 1)
    assert.equal(await count('telegram_submissions'), 1)
  })

  test('replay of an update whose data is already stored (duplicate) is harmless and the offset then advances', async () => {
    await recordIncomingMessage(h.appDb, { workspaceId, updateId: 100n, chatId: BigInt(OWNER), senderId: BigInt(OWNER), messageId: 1000n, caption: 'X', files: [{ fileId: 'F100' }] })
    assert.equal(await offsetRow(), undefined)
    fake.push(photo(100))
    start()
    await until('offset 101', offsetIs(101))
    assert.equal(await count('telegram_messages'), 1)
    assert.equal(await count('telegram_files'), 1)
  })

  test('persistTelegramUpdate: an error in the apply step rolls back the writes AND leaves the offset unchanged', async () => {
    await assert.rejects(
      persistTelegramUpdate(h.appDb, { workspaceId, botId: BOT_ID, updateId: 5 }, async (tx) => {
        await recordIncomingMessage(tx, { workspaceId, updateId: 5n, chatId: 1n, senderId: 1n, messageId: 1n, caption: 'c', files: [{ fileId: 'a' }] })
        throw new Error('boom')
      }),
      /boom/,
    )
    assert.equal(await offsetRow(), undefined)
    assert.equal(await count('telegram_messages'), 0)
    const ok = await persistTelegramUpdate(h.appDb, { workspaceId, botId: BOT_ID, updateId: 5 }, async () => 'done')
    assert.deepEqual(ok, { applied: true, result: 'done' })
    assert.equal((await offsetRow())?.next, 6)
    // stale replay (below the offset) is skipped without calling apply
    const stale = await persistTelegramUpdate(h.appDb, { workspaceId, botId: BOT_ID, updateId: 3 }, async () => assert.fail('must not run'))
    assert.deepEqual(stale, { applied: false })
    assert.equal((await offsetRow())?.next, 6)
  })

  test('an offset stored for ANOTHER bot id is ignored (a replaced token starts from the new bot)', async () => {
    await h.owner.query(`insert into settings (workspace_id, key, value) values ($1, $2, $3::jsonb)`, [workspaceId, TELEGRAM_OFFSET_KEY, JSON.stringify({ next: 999999, botId: '555555' })])
    fake.push(photo(100))
    start()
    await until('offset 101 for this bot', offsetIs(101))
    assert.equal(await count('telegram_messages'), 1)
  })

  test('a persistence failure leaves the offset unchanged; a transient (connection) failure is retried forever, never skipped', async () => {
    let calls = 0
    fake.push(photo(100))
    start({ record: async () => { calls++; throw Object.assign(new Error('connection terminated'), { code: '08006' }) } }, { maxItemFailures: 2 })
    await until('three attempts', async () => (calls >= 3 ? true : undefined))
    assert.equal(await offsetRow(), undefined, 'the offset did not move')
    assert.equal(poller!.stats.skippedAfterErrors, 0)
    assert.ok(slept.length >= 2 && slept.every((ms) => ms > 0), 'it backed off between attempts')
    assert.ok(fake.getUpdatesRequests.every((r) => r.offset === undefined || r.offset <= 100), 'the offset sent to Telegram never passed the failing update')
  })
})

describe('poison and policy', { skip: skipDb }, () => {
  test('every unauthorised or unsupported update advances the offset, persists nothing and gets NO reply', async () => {
    fake.push(
      text(10, CANARY_TEXT, STRANGER), // a stranger
      FakeBotApi.message(11, OWNER, { text: 'hi', chat: { id: -100123, type: 'group' } }), // a group
      { update_id: 12, edited_message: { message_id: 1, chat: { id: OWNER, type: 'private' }, from: { id: OWNER, is_bot: false }, text: 'x' } },
      { update_id: 13, channel_post: { message_id: 1, chat: { id: -1, type: 'channel' }, text: 'x' } },
      FakeBotApi.message(14, STRANGER, { sticker: { file_id: 's' } }),
      FakeBotApi.message(15, STRANGER, { document: { file_id: 'd', mime_type: 'application/pdf' } }),
      { update_id: 16, message: 'not an object' },
      FakeBotApi.message(17, STRANGER, { text: '/cancel' }, { forward_origin: { type: 'user' } }),
      text(19, 'plain text with no submission'), // ignored by the intake (an authorised sender, no open submission)
      text(20, CANARY_TEXT, STRANGER), // the LAST update is a policy drop: it must still be acknowledged
    )
    start()
    await until('offset 21', offsetIs(21))
    assert.equal(await count('telegram_messages'), 0)
    assert.equal(await count('telegram_submissions'), 0)
    assert.equal(fake.sent.length, 0, 'no reply to anybody')
    assert.equal(poller!.stats.dropped.unauthorized, 5)
    assert.equal(poller!.stats.dropped.not_private, 1)
    // logs carry fixed codes only, and the expected fixed-code lines exist
    const log = lines.join('\n')
    assert.ok(!log.includes(String(STRANGER)) && !log.includes(CANARY_TEXT) && !log.includes('plain text with no submission'))
    assert.ok(lines.some((l) => l.includes('dropped by policy (unauthorized)')))
    assert.ok(lines.some((l) => l.includes('dropped by policy (not_private)')))
  })

  test('the drop log is rate limited per code (injected clock)', async () => {
    let clock = 1_700_000_000_000
    start({}, { now: () => clock })
    const dropped = async (n: number) => until(`dropped ${n}`, async () => ((poller!.stats.dropped.unauthorized ?? 0) >= n ? true : undefined))
    const logged = () => lines.filter((l) => l.includes('dropped by policy (unauthorized)'))
    fake.push(text(10, 'x', STRANGER))
    await dropped(1)
    fake.push(text(11, 'x', STRANGER))
    await dropped(2)
    assert.equal(logged().length, 1, 'the second drop inside the interval is not logged')
    clock += 61_000
    fake.push(text(12, 'x', STRANGER))
    await dropped(3)
    assert.equal(logged().length, 2)
    assert.match(logged()[1]!, /\(2x\)/, 'the pending count is reported')
  })

  test('an update the intake ignores or rejects, as the only one, is acknowledged too', async () => {
    fake.push(text(60, 'plain text with no submission'))
    start()
    await until('offset 61', offsetIs(61))
    fake.push(FakeBotApi.message(61, OWNER, { photo: [{ file_id: 'PX', width: 1, height: 1 }], media_group_id: 'x'.repeat(200) }))
    await until('offset 62', offsetIs(62))
    assert.equal(await count('telegram_messages'), 0)
  })

  test('a poison update among good ones does not block the queue: the good ones around it are persisted', async () => {
    fake.push(photo(20, 'First'), text(21, 'x', 31337), FakeBotApi.message(22, OWNER, { photo: [{ file_id: 'G2', width: 2, height: 2 }], caption: 'Second' }))
    start()
    await until('offset 23', offsetIs(23))
    assert.equal(await count('telegram_messages'), 2)
  })

  test('a deterministic persistence failure is skipped after maxItemFailures; the next update is still processed', async () => {
    let calls = 0
    fake.push(photo(30, 'bad'), photo(31, 'good'))
    start(
      { record: async (tx, input) => { if (input.updateId === 30n) { calls++; throw Object.assign(new Error('violates constraint'), { code: '23505' }) } return recordIncomingMessage(tx, input) } },
      { maxItemFailures: 3 },
    )
    await until('offset 32', offsetIs(32))
    assert.equal(calls, 3)
    assert.equal(poller!.stats.skippedAfterErrors, 1)
    assert.equal(await count('telegram_messages'), 1)
    assert.ok(lines.some((l) => l.includes('update_skipped_after_errors')))
  })
})

describe('error handling without a tight loop', { skip: skipDb }, () => {
  test('409 Conflict: fixed log code, a LONG backoff, then polling resumes', async () => {
    fake.plan('getUpdates', { status: 409, body: { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' } })
    fake.push(photo(100))
    start({}, { conflictDelayMs: 10_000 })
    await until('persisted after the conflict', offsetIs(101))
    const first = slept[0]!
    assert.ok(first >= 5_000 && first <= 10_000, `conflict delay ${first}`)
    assert.ok(lines.some((l) => l.includes('telegram_conflict')))
  })

  test('401: polling continues with a LONG jittered pause, one alert per state change, the state is published, and it recovers', async () => {
    fake.plan('getUpdates', { status: 401, body: { ok: false } }, { status: 401, body: { ok: false } })
    fake.push(photo(100))
    start({}, { random: () => 0.5 })
    await until('the alert', async () => (alerts >= 1 ? true : undefined))
    await until('recovered and persisted', offsetIs(101))
    const long = slept.filter((ms) => ms >= 300_000 && ms <= 900_000)
    assert.equal(long.length, 2, `two long pauses, got ${slept.join(',')}`)
    assert.equal(long[0], 600_000)
    assert.equal(alerts, 1, 'one alert for the whole unauthorized period')
    assert.equal(lines.filter((l) => l.includes('ALERT')).length, 1)
    assert.ok(lines.some((l) => l.includes('accepted again')))
    assert.ok(!lines.join('\n').includes(FAKE_TOKEN))
  })

  test('a wrong token (getMe 401) keeps retrying slowly and fetches nothing', async () => {
    start({ api: new BotApi({ token: '999999999:AAWRONGwrongWRONGwrongWRONGwrongWRONG', apiBase: fake.url }) })
    await until('unauthorized', async () => (slept.length >= 2 ? true : undefined))
    assert.equal(fake.calls.filter((c) => c.method === 'getUpdates').length, 0)
    assert.ok(slept.every((ms) => ms >= 300_000))
  })

  test('429: waits exactly retry_after, then continues', async () => {
    fake.plan('getUpdates', { status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 9 } } })
    fake.push(photo(100))
    start()
    await until('persisted', offsetIs(101))
    assert.equal(slept[0], 9000)
  })

  test('5xx, a dropped connection and a bad envelope: exponential backoff with jitter, capped, never zero', async () => {
    fake.plan('getUpdates', { status: 500, body: {} }, { status: 502, raw: Buffer.from('<html>') }, { drop: true }, { status: 200, body: { ok: true, result: 'nope' } }, { status: 503, body: {} })
    fake.push(photo(100))
    start({}, { backoffBaseMs: 1000, backoffMaxMs: 4000, random: () => 0 })
    await until('persisted', offsetIs(101))
    const failures = slept.slice(0, 5)
    // random() = 0: equal jitter gives exactly half the ceiling: min(4000, 1000*2^n) / 2
    assert.deepEqual(failures, [1000, 2000, 2000, 2000, 2000])
    assert.ok(failures.every((ms) => ms > 0))
    assert.ok(!lines.join('\n').includes(FAKE_TOKEN) && !lines.join('\n').includes(fake.url))
  })

  test('an empty answer that returns instantly is followed by a pause (no hot loop)', async () => {
    fake.holdCapMs = 0
    start({}, { minEmptyPollMs: 250 })
    await until('a few polls', async () => (slept.filter((ms) => ms === 250).length >= 3 ? true : undefined))
  })
})

describe('shutdown', { skip: skipDb }, () => {
  test('stop() aborts an in-flight long poll within the bound', async () => {
    fake.holdCapMs = 30_000
    start({}, { longPollSeconds: 25, sleep: sleepUnlessAborted })
    await until('a long poll is open', async () => (fake.openLongPolls === 1 ? true : undefined))
    const began = Date.now()
    await poller!.stop()
    assert.ok(Date.now() - began < 2000, `stopped in ${Date.now() - began} ms`)
    assert.equal(poller!.stats.state, 'stopped')
  })

  test('stop() ends a backoff sleep at once', async () => {
    fake.plan('getUpdates', { status: 409, body: { ok: false } })
    start({}, { sleep: sleepUnlessAborted, conflictDelayMs: 60_000, conflictMaxMs: 60_000 })
    await until('backing off', async () => (poller!.stats.state === 'backing_off' ? true : undefined))
    const began = Date.now()
    await poller!.stop()
    assert.ok(Date.now() - began < 2000)
  })
})

describe('seeding notifications.telegram', { skip: skipDb }, () => {
  const row = async () => (await h.owner.query(`select value from settings where key = $1`, [NOTIFICATION_SETTINGS_KEY])).rows[0]?.value
  test('created from the chat of the FIRST ACCEPTED message (not the first allowlist entry); nothing before it, nothing from a dropped update; idempotent; never overwrites an owner choice', async () => {
    fake.push(text(10, 'hello', STRANGER)) // dropped: unauthorised
    start({ allowedUserIds: [77n, 88n] })
    await until('the dropped update is acknowledged', offsetIs(11))
    assert.equal(await row(), undefined, 'a dropped update seeds nothing, and polling alone seeds nothing')
    fake.push(text(11, '/help', 88)) // accepted, from the SECOND allowed id
    await until('seeded from that chat', async () => (await row()) || undefined)
    assert.deepEqual(await row(), { enabled: true, chatId: '88' })
    fake.push(text(12, '/help', 77)) // a later accepted message from another allowed chat does not change it
    await until('offset 13', offsetIs(13))
    assert.deepEqual(await row(), { enabled: true, chatId: '88' })
    await poller!.stop()
    await h.owner.query(`update settings set value = $2::jsonb where key = $1`, [NOTIFICATION_SETTINGS_KEY, JSON.stringify({ enabled: false, chatId: '5' })])
    fake.push(text(13, '/help', 88))
    start({ allowedUserIds: [77n, 88n] })
    await until('offset 14', offsetIs(14))
    assert.deepEqual(await row(), { enabled: false, chatId: '5' })
  })
})

describe('no workspace yet', { skip: skipDb }, () => {
  test('nothing is fetched (so nothing can be lost) until the owner exists', async () => {
    await h.reset()
    fake.push(photo(100))
    start()
    await until('waiting', async () => (poller!.stats.state === 'waiting_for_workspace' ? true : undefined))
    assert.equal(fake.calls.filter((c) => c.method === 'getUpdates').length, 0)
    workspaceId = await newWorkspace(h.owner)
    await until('persisted after setup', offsetIs(101))
  })
})

describe('replies', { skip: skipDb }, () => {
  test('commands are answered with fixed text; a duplicate is silent; a stranger gets nothing', async () => {
    fake.push(text(40, '/cancel'))
    start()
    await until('a reply', async () => (fake.sent.length >= 1 ? true : undefined))
    assert.equal(fake.sent[0]!.chat_id, OWNER)
    assert.match(String(fake.sent[0]!.text), /Nothing is open/)
    fake.push(text(41, '/help'), text(42, '/cancel', 31337))
    await until('help reply', async () => (fake.sent.length >= 2 ? true : undefined))
    assert.match(String(fake.sent[1]!.text), /Commands/)
    await until('offset 43', offsetIs(43))
    assert.equal(fake.sent.length, 2, 'the stranger got no answer')
  })

  test('a failing reply never fails ingestion: the offset still advances', async () => {
    fake.plan('sendMessage', { status: 403, body: { ok: false, description: 'Forbidden: bot was blocked by the user' } })
    fake.push(text(50, '/cancel'), photo(51))
    start()
    await until('offset 52', offsetIs(52))
    assert.equal(await count('telegram_messages'), 1)
    assert.ok(lines.some((l) => l.includes('reply could not be sent')))
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------
const skippedRing = async () => ((await h.owner.query(`select value from settings where key = 'telegram.skipped'`)).rows[0]?.value?.items ?? []) as Array<{ updateId: number; code: string; at: string }>
const statusRow = async () => (await h.owner.query(`select value from settings where key = 'telegram.status'`)).rows[0]?.value as Record<string, unknown> | undefined
const setOffset = (next: number, lastAcceptedAt: Date = new Date()) =>
  h.owner.query(`insert into settings (workspace_id, key, value) values ($1, $2, $3::jsonb) on conflict (workspace_id, key) do update set value = excluded.value`, [workspaceId, TELEGRAM_OFFSET_KEY, JSON.stringify({ next, botId: BOT_ID, lastAcceptedAt: lastAcceptedAt.toISOString() })])
const heic = (updateId: number) => FakeBotApi.message(updateId, OWNER, { document: { file_id: `leak-canary-file-${updateId}`, mime_type: 'image/heic' }, caption: CANARY_TEXT })

describe('oversized getUpdates answers', { skip: skipDb }, () => {
  const big = (n: number) => '漢'.repeat(n)
  test('a batch over the cap of unauthorised non-ASCII text shrinks the page; the poller then ingests the owner and never loops on one offset', async () => {
    for (let i = 0; i < 30; i++) fake.push(text(100 + i, big(100_000), STRANGER))
    fake.push(text(130, '/help'))
    start()
    await until('offset 131', offsetIs(131), 30_000)
    const limits = fake.getUpdatesRequests.map((r) => r.limit)
    assert.deepEqual(limits.slice(0, 2), [20, 10], 'the page size was halved on the oversized answer')
    assert.ok(limits.some((l, i) => i > 2 && l! > 10), 'and restored after successes')
    assert.ok(lines.some((l) => l.includes('response_too_large')))
    // never the same (offset, limit) twice in a row while failing: no tight loop on one offset
    const failedPairs = fake.getUpdatesRequests.filter((r) => r.limit === 20 && r.offset === undefined)
    assert.equal(failedPairs.length, 1)
    assert.equal(fake.sent.length, 1, 'the owner got the /help answer')
    assert.equal(poller!.stats.dropped.unauthorized, 30)
  })

  test('a single update that is still over the cap is skipped with a durable record, and the next one is ingested', async () => {
    await setOffset(200)
    fake.push(text(200, big(1_700_000), STRANGER), text(201, '/help'))
    start()
    await until('offset 202', offsetIs(202), 30_000)
    assert.deepEqual((await skippedRing()).map((e) => [e.updateId, e.code]), [[200, 'response_too_large']])
    assert.equal(poller!.stats.limit >= 1, true)
    assert.equal(fake.sent.length, 1)
  })
})

describe('update id restart after idleness', { skip: skipDb }, () => {
  test('ids restarted low after a 7-day-old offset: the offset is not trusted, the new message is ingested', async () => {
    await setOffset(5000, new Date(Date.now() - 7 * 24 * 3600_000))
    fake.push(photo(12, 'After the reset'))
    start()
    await until('offset 13', offsetIs(13))
    assert.equal(fake.getUpdatesRequests[0]!.offset, undefined, 'getUpdates was called without the stale offset')
    assert.equal(await count('telegram_messages'), 1)
    assert.ok(lines.some((l) => l.includes('telegram_offset_reset')))
  })

  test('a genuine replay inside the window is still dropped, counted and logged as a fixed code', async () => {
    await setOffset(5000, new Date())
    fake.plan('getUpdates', { body: { ok: true, result: [photo(12, 'old replay')] } })
    start()
    await until('stale counted', async () => (poller!.stats.stale >= 1 ? true : undefined))
    assert.equal(await count('telegram_messages'), 0)
    assert.equal((await offsetRow())?.next, 5000)
    assert.ok(lines.some((l) => l.includes('stale_update')))
  })
})

describe('database error classes and escalation', { skip: skipDb }, () => {
  test('transient SQLSTATEs escalate with doubling delays (the counter survives successful getUpdates calls); the update is never skipped early', async () => {
    const { classifyDbError } = await import('../src/telegram/poller.ts')
    const withCode = (code: string, message = 'x') => Object.assign(new Error(message), { code })
    for (const code of ['40P01', '40001', '57014', '55P03', '55006', '53100', '53300', '08006', '57P01']) assert.equal(classifyDbError(withCode(code)), 'transient', code)
    assert.equal(classifyDbError(withCode('22007', 'canceling statement due to statement timeout')), 'deterministic', 'a code beats a message that mentions a timeout')
    assert.equal(classifyDbError(withCode('23505')), 'deterministic')
    assert.equal(classifyDbError(new TypeError('x')), 'transient', 'an error without a code is not clearly deterministic')
    assert.equal(classifyDbError(Object.assign(new Error('wrapped'), { cause: withCode('23503') })), 'deterministic')

    let calls = 0
    fake.push(photo(100))
    start({ record: async () => { calls++; throw withCode('40P01') } }, { backoffBaseMs: 1000, backoffMaxMs: 16_000, random: () => 0, maxItemFailures: 2 })
    await until('six attempts', async () => (calls >= 6 ? true : undefined))
    assert.deepEqual(slept.slice(0, 5), [1000, 2000, 4000, 8000, 8000].map((ms, i) => [1000, 2000, 4000, 8000, 8000][i]), 'escalating')
    assert.equal(poller!.stats.skippedAfterErrors, 0)
    assert.equal(await offsetRow(), undefined)
  })

  test('a transient failure that lasts over the long ceiling is finally skipped with a ring record', async () => {
    let clock = 1_700_000_000_000
    let calls = 0
    fake.push(photo(100), photo(101))
    start({ record: async (tx, input) => { if (input.updateId === 100n) { calls++; clock += 40 * 60_000; throw Object.assign(new Error('x'), { code: '57014' }) } return recordIncomingMessage(tx, input) } }, { now: () => clock })
    await until('offset 102', offsetIs(102))
    assert.equal(calls, 3)
    assert.deepEqual((await skippedRing()).map((e) => [e.updateId, e.code]), [[100, 'skipped_after_errors']])
  })

  test('a deterministic failure leaves a ring record and ONE fixed notice to the owner', async () => {
    fake.push(photo(30, 'bad'))
    start({ record: async () => { throw Object.assign(new Error('violates constraint'), { code: '23505' }) } }, { maxItemFailures: 2 })
    await until('offset 31', offsetIs(31))
    assert.deepEqual((await skippedRing()).map((e) => e.code), ['skipped_after_errors'])
    await until('the notice', async () => (fake.sent.length >= 1 ? true : undefined))
    assert.match(String(fake.sent[0]!.text), /could not be processed/)
  })
})

describe('visibility: ring, status, notices', { skip: skipDb }, () => {
  test('a HEIC document from the owner gets ONE notice, a ring record; a stranger gets nothing; the ring survives a restart', async () => {
    let clock = 1_700_000_000_000
    fake.push(heic(10), heic(11), text(12, '/help', STRANGER))
    start({}, { now: () => clock })
    await until('offset 13', offsetIs(13))
    await until('a notice', async () => (fake.sent.length >= 1 ? true : undefined))
    assert.equal(fake.sent.length, 1, 'the second notice inside the interval is suppressed')
    assert.equal(fake.sent[0]!.chat_id, OWNER)
    assert.match(String(fake.sent[0]!.text), /JPEG, PNG or WebP/)
    assert.deepEqual((await skippedRing()).map((e) => [e.updateId, e.code]), [[10, 'unsupported_document'], [11, 'unsupported_document']])
    await poller!.stop()
    // restart: the ring is durable and keeps growing
    clock += 120_000
    fake.push(FakeBotApi.message(13, OWNER, { photo: [{ file_id: 'leak-canary-file-13', width: 4, height: 4 }], media_group_id: 'g'.repeat(200) }))
    start({}, { now: () => clock })
    await until('offset 14', offsetIs(14))
    assert.deepEqual((await skippedRing()).map((e) => e.code), ['unsupported_document', 'unsupported_document', 'rejected'])
    assert.ok((await skippedRing()).every((e) => Object.keys(e).sort().join() === 'at,code,updateId'))
    await until('the rejected notice', async () => (fake.sent.length >= 2 ? true : undefined))
    assert.match(String(fake.sent[1]!.text), /album could not be read/)
  })

  test('forwarded and unsupported content from the owner are noticed too (each once per interval)', async () => {
    let clock = 1_700_000_000_000
    start({}, { now: () => clock })
    fake.push(FakeBotApi.message(10, OWNER, { text: 'x' }, { forward_origin: { type: 'user' } }))
    await until('forwarded notice', async () => (fake.sent.length >= 1 ? true : undefined))
    clock += 61_000
    fake.push(FakeBotApi.message(11, OWNER, { video_note: { file_id: 'v' } }))
    await until('content notice', async () => (fake.sent.length >= 2 ? true : undefined))
    assert.match(String(fake.sent[0]!.text), /Forwarded/)
    assert.match(String(fake.sent[1]!.text), /Round videos/)
    assert.deepEqual((await skippedRing()).map((e) => e.code), ['forwarded', 'unsupported_content'])
  })

  test('telegram.status is published (running, then stopped) and holds no token, id or text', async () => {
    fake.push(heic(10), text(11, CANARY_TEXT, STRANGER))
    start()
    await until('offset 12', offsetIs(12))
    const running = await until('a running status', async () => ((await statusRow())?.state === 'running' ? await statusRow() : undefined))
    assert.deepEqual(Object.keys(running).sort(), ['accepted', 'allowlist', 'dropped', 'lastErrorCode', 'lastPollAt', 'skipped', 'stale', 'state', 'updatedAt'])
    assert.equal(running.allowlist, 1)
    await poller!.stop()
    assert.equal((await statusRow())?.state, 'stopped')
    const dump = JSON.stringify(await statusRow()) + JSON.stringify(await skippedRing())
    for (const secret of [FAKE_TOKEN, FAKE_TOKEN.split(':')[1]!, String(OWNER), String(STRANGER), CANARY_TEXT, 'leak-canary-file']) assert.ok(!dump.includes(secret), `status leaks ${secret}`)
  })

  test('a backoff state is published', async () => {
    fake.plan('getUpdates', { status: 500, body: {} })
    start({}, { sleep: async () => { await new Promise((r) => setTimeout(r, 60)) } })
    await until('backoff status', async () => ((await statusRow())?.state === 'backoff' ? true : undefined))
    assert.equal((await statusRow())?.lastErrorCode, 'telegram_server_error')
  })
})

describe('replies after the batch, per chat, rate limited', { skip: skipDb }, () => {
  test('a burst of commands with a 429 on the first send: replies wait retry_after, are capped, and never block ingestion', async () => {
    fake.plan('sendMessage', { status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 2 } } })
    for (let i = 0; i < 8; i++) fake.push(text(10 + i, '/help'))
    start()
    await until('offset 18', offsetIs(18))
    await until('replies', async () => (fake.sent.length >= 5 ? true : undefined))
    assert.equal(fake.sent.length, 5, 'capped per batch')
    assert.ok(slept.includes(2000), 'the 429 retry_after was honoured')
    assert.ok(slept.filter((ms) => ms > 0 && ms <= 1000).length >= 3, 'the per-chat gap was applied between replies')
    assert.ok(lines.some((l) => l.includes('replies_dropped')))
  })
})

describe('no progress is not a hot loop', { skip: skipDb }, () => {
  test('a non-empty batch of entries without an update id is followed by a pause', async () => {
    fake.plan('getUpdates', { body: { ok: true, result: [{ nothing: 1 }, { message: {} }] } })
    start({}, { minEmptyPollMs: 77 })
    await until('the pause', async () => (slept.includes(77) ? true : undefined))
    assert.equal(poller!.stats.dropped.malformed, 2)
  })
})

describe('persist before acknowledge, proven with a database that refuses the offset write', { skip: skipDb }, () => {
  const block = () =>
    h.owner.query(`
      create or replace function c01_block_offset() returns trigger language plpgsql as $$
      begin if new.key = 'telegram.offset' then raise exception 'offset write refused' using errcode = '08006'; end if; return new; end $$;
      create trigger c01_block_offset before insert or update on settings for each row execute function c01_block_offset()`)
  const unblock = () => h.owner.query(`drop trigger if exists c01_block_offset on settings; drop function if exists c01_block_offset()`)
  afterEach(async () => {
    await poller?.stop()
    poller = undefined
    if (!skipDb) await unblock()
  })

  test('the data write happened, then the offset write failed: zero messages, zero jobs, offset unchanged, redelivered, then applied', async () => {
    await block()
    let applied = 0
    fake.push(photo(100))
    start({ record: async (tx, input) => { const r = await recordIncomingMessage(tx, input); applied++; return r } })
    await until('the data write was attempted twice', async () => (applied >= 2 ? true : undefined))
    assert.equal(await count('telegram_messages'), 0)
    assert.equal(await count('telegram_files'), 0)
    assert.equal(await count('telegram_submissions'), 0)
    assert.equal(await jobs(), 0)
    assert.equal(await offsetRow(), undefined)
    assert.ok(fake.getUpdatesRequests.every((r) => r.offset === undefined || r.offset <= 100), 'Telegram was never told a higher offset')
    await unblock()
    await until('offset 101', offsetIs(101))
    assert.equal(await count('telegram_messages'), 1)
    assert.equal(await jobs(), 1)
  })

  test('a rolled-back command sends no reply; after the offset write works the reply is sent once', async () => {
    await block()
    let tried = 0
    fake.push(text(40, '/cancel'))
    start({ record: async (tx, input) => { tried++; return recordIncomingMessage(tx, input) } })
    await until('two attempts', async () => (tried >= 2 ? true : undefined))
    assert.equal(fake.sent.length, 0, 'no reply before the commit')
    await unblock()
    await until('offset 41', offsetIs(41))
    await until('the reply', async () => (fake.sent.length >= 1 ? true : undefined))
    assert.equal(fake.sent.length, 1)
  })

  test('a policy drop whose offset write fails is redelivered, then acknowledged', async () => {
    await block()
    fake.push(text(10, 'x', STRANGER))
    start()
    await until('two polls of the same update', async () => (fake.getUpdatesRequests.length >= 3 ? true : undefined))
    assert.equal(await offsetRow(), undefined)
    assert.equal(poller!.stats.dropped.unauthorized ?? 0, 0, 'not counted as done while the write failed')
    await unblock()
    await until('offset 11', offsetIs(11))
  })
})
