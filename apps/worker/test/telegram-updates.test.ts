// Authorisation and mapping of Telegram updates (task C01). Pure, table driven. No database.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyUpdate, largestPhoto, type Classified } from '../src/telegram/updates.ts'
import { replyFor } from '../src/telegram/replies.ts'

const ME = 4242
const ALLOWED = new Set<bigint>([BigInt(ME)])
const private_ = { id: ME, type: 'private' }
const from = { id: ME, is_bot: false, first_name: 'Owner' }
const msg = (over: Record<string, unknown> = {}, updateId = 7) => ({ update_id: updateId, message: { message_id: 70, date: 1, chat: private_, from, ...over } })
const drop = (c: Classified) => (c.kind === 'drop' ? c.code : `accepted:${c.kind}`)

test('authorisation table: only a private chat, a human, and BOTH ids on the allowlist are accepted', () => {
  const table: Array<[string, unknown, string]> = [
    ['text from the owner', msg({ text: 'hello' }), 'accept'],
    ['other user in a private chat', msg({ text: 'hi', chat: { id: 5, type: 'private' }, from: { id: 5, is_bot: false } }), 'unauthorized'],
    ['allowed sender in a GROUP (chat id not allowlisted)', msg({ text: 'hi', chat: { id: -100123, type: 'group' } }), 'not_private'],
    ['allowed sender in a supergroup', msg({ text: 'hi', chat: { id: -100123, type: 'supergroup' } }), 'not_private'],
    ['channel post sender', msg({ text: 'hi', chat: { id: -100999, type: 'channel' } }), 'not_private'],
    ['group whose chat id is allowlisted by mistake', msg({ text: 'hi', chat: { id: ME, type: 'group' } }), 'not_private'],
    ['private chat, allowlisted chat but a different from.id', msg({ text: 'hi', from: { id: 5, is_bot: false } }), 'unauthorized'],
    ['private chat, allowlisted from.id but a different chat id', msg({ text: 'hi', chat: { id: 5, type: 'private' } }), 'unauthorized'],
    ['a bot sender', msg({ text: 'hi', from: { id: ME, is_bot: true } }), 'bot_sender'],
    ['no from', msg({ text: 'hi', from: undefined }), 'no_sender'],
    ['forwarded (forward_origin)', msg({ text: 'hi', forward_origin: { type: 'user' } }), 'forwarded'],
    ['forwarded (legacy forward_date)', msg({ text: 'hi', forward_date: 1 }), 'forwarded'],
    ['edited message', { update_id: 8, edited_message: { message_id: 1, chat: private_, from, text: 'x' } }, 'unsupported_update'],
    ['channel post update', { update_id: 9, channel_post: { message_id: 1, chat: { id: -1, type: 'channel' }, text: 'x' } }, 'unsupported_update'],
    ['callback query', { update_id: 10, callback_query: { id: 'x' } }, 'unsupported_update'],
    ['my_chat_member', { update_id: 11, my_chat_member: {} }, 'unsupported_update'],
    ['no update id', { message: { chat: private_, from, text: 'x' } }, 'malformed'],
    ['fractional update id', { update_id: 1.5, message: {} }, 'malformed'],
    ['null', null, 'malformed'],
    ['an array', [], 'malformed'],
    ['message that is not an object', { update_id: 3, message: 'x' }, 'malformed'],
    ['chat without id', msg({ chat: { type: 'private' } }), 'malformed'],
    ['string ids', msg({ chat: { id: String(ME), type: 'private' }, from: { id: String(ME), is_bot: false }, text: 'x' }), 'malformed'],
    ['sticker only', msg({ sticker: { file_id: 'x' } }), 'unsupported_content'],
    ['empty text', msg({ text: '' }), 'unsupported_content'],
  ]
  for (const [name, update, expected] of table) {
    const got = classifyUpdate(update, ALLOWED)
    assert.equal(got.kind === 'accept' ? 'accept' : drop(got), expected, name)
  }
})

test('an allowlist of several users accepts each of them, never a stranger', () => {
  const two = new Set<bigint>([1n, 2n])
  const as = (id: number) => classifyUpdate({ update_id: 1, message: { message_id: 1, chat: { id, type: 'private' }, from: { id, is_bot: false }, text: 'x' } }, two).kind
  assert.deepEqual([as(1), as(2), as(3)], ['accept', 'accept', 'drop'])
})

test('mapping: a photo takes the LARGEST size, the caption and the media group', () => {
  const photo = [
    { file_id: 'small', file_unique_id: 'us', width: 90, height: 60, file_size: 1000 },
    { file_id: 'large', file_unique_id: 'ul', width: 1280, height: 960, file_size: 90000 },
    { file_id: 'medium', file_unique_id: 'um', width: 320, height: 240, file_size: 9000 },
  ]
  const got = classifyUpdate(msg({ photo, caption: 'Blue jacket\nPrice: 20', media_group_id: '13579' }, 55), ALLOWED)
  assert.ok(got.kind === 'accept')
  assert.equal(got.updateId, 55)
  assert.deepEqual(got.message, {
    updateId: 55n, chatId: 4242n, senderId: 4242n, messageId: 70n, mediaGroupId: '13579', caption: 'Blue jacket\nPrice: 20', files: [{ fileId: 'large', fileUniqueId: 'ul' }],
  })
  // the same area: the larger declared size wins; entries without a file id are skipped; garbage gives null
  assert.equal(largestPhoto([{ file_id: 'a', width: 10, height: 10, file_size: 1 }, { file_id: 'b', width: 10, height: 10, file_size: 5 }, { width: 99, height: 99 }])?.fileId, 'b')
  assert.equal(largestPhoto([]), null)
  assert.equal(largestPhoto('x'), null)
  assert.equal(classifyUpdate(msg({ photo: [] }), ALLOWED).kind, 'drop')
})

test('mapping: a photo without a caption or group, an album part, a document', () => {
  const single = classifyUpdate(msg({ photo: [{ file_id: 'p', width: 1, height: 1 }] }), ALLOWED)
  assert.ok(single.kind === 'accept' && single.message.mediaGroupId === null && single.message.caption === null)
  for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'IMAGE/JPEG']) {
    const got = classifyUpdate(msg({ document: { file_id: 'd1', file_unique_id: 'ud', mime_type: mime }, caption: 'cap' }), ALLOWED)
    assert.ok(got.kind === 'accept', mime)
    assert.deepEqual(got.message.files, [{ fileId: 'd1', fileUniqueId: 'ud' }])
    assert.equal(got.message.caption, 'cap')
  }
  for (const doc of [{ file_id: 'x', mime_type: 'application/pdf' }, { file_id: 'x', mime_type: 'image/gif' }, { file_id: 'x', mime_type: 'image/svg+xml' }, { file_id: 'x' }]) {
    assert.equal(drop(classifyUpdate(msg({ document: doc }), ALLOWED)), 'unsupported_document')
  }
})

test('mapping: text and every command form is passed on as text', () => {
  for (const text of ['/done', '/cancel', '/new', '/add SKU-1', '/help', '/done@fake_shop_bot', 'Red coat', '/unknown']) {
    const got = classifyUpdate(msg({ text }), ALLOWED)
    assert.ok(got.kind === 'accept')
    assert.equal(got.message.text, text)
    assert.equal(got.message.files, undefined)
  }
})

test('replies: fixed templates, silent where a notification or nothing is due, never user text', () => {
  const r = (result: object) => replyFor({ outcome: 'command', command: 'done', result } as never)
  assert.match(r({ kind: 'cancelled', submissionId: 'x' })!, /Cancelled/)
  assert.match(r({ kind: 'nothing_open' })!, /Nothing is open/)
  assert.match(r({ kind: 'cancel_too_late', submissionId: 'x', productId: 'p' })!, /Too late/)
  assert.match(r({ kind: 'add_needs_confirmation', productId: 'p' })!, /confirmation/)
  assert.equal(r({ kind: 'finalisation_requested', submissionId: 'x' }), null)
  assert.equal(replyFor({ outcome: 'duplicate', submissionId: 'x' }), null)
  assert.equal(replyFor({ outcome: 'ignored' }), null)
  assert.equal(replyFor({ outcome: 'rejected', reason: 'invalid_media_group' }), null)
  for (const kind of ['already_done', 'session_started', 'capture_started', 'add_needs_sku', 'unknown_sku', 'help', 'unknown_command']) {
    const text = r({ kind, submissionId: 's', productId: 'PRODUCT-ID-123' })
    assert.ok(text && !text.includes('PRODUCT-ID-123') && !text.includes('<'), kind)
  }
})

test('defensive caps: text 4096, caption 1024, before anything else sees them', () => {
  const text = classifyUpdate(msg({ text: '/add ' + 'x'.repeat(10_000) }), ALLOWED)
  assert.ok(text.kind === 'accept' && text.message.text!.length === 4096)
  const photo = classifyUpdate(msg({ photo: [{ file_id: 'p', width: 1, height: 1 }], caption: 'c'.repeat(5000) }), ALLOWED)
  assert.ok(photo.kind === 'accept' && photo.message.caption!.length === 1024)
})

test('drops of an AUTHORISED sender are marked (they get a notice and a ring record), a stranger\'s are not', () => {
  const own = classifyUpdate(msg({ sticker: { file_id: 's' } }), ALLOWED)
  assert.ok(own.kind === 'drop' && own.authorised === true && own.chatId === BigInt(ME))
  const fwd = classifyUpdate(msg({ text: 'x', forward_origin: {} }), ALLOWED)
  assert.ok(fwd.kind === 'drop' && fwd.authorised === true)
  const stranger = classifyUpdate(msg({ text: 'x', chat: { id: 5, type: 'private' }, from: { id: 5, is_bot: false } }), ALLOWED)
  assert.ok(stranger.kind === 'drop' && stranger.authorised === undefined && stranger.chatId === undefined)
  const group = classifyUpdate(msg({ text: 'x', chat: { id: -1, type: 'group' } }), ALLOWED)
  assert.ok(group.kind === 'drop' && group.authorised === undefined)
})

// ---- Task C09: video input (decision #98) ----
const MB20 = 20 * 1024 * 1024

test('video: a `video` message and a video document are accepted as media kind video, with the caption and the album id', () => {
  const v = classifyUpdate(msg({ video: { file_id: 'v1', file_unique_id: 'uv', mime_type: 'video/mp4', file_size: 5_000_000, duration: 9 }, caption: 'Lamp', media_group_id: '77' }), ALLOWED)
  assert.ok(v.kind === 'accept')
  assert.deepEqual(v.message.files, [{ fileId: 'v1', fileUniqueId: 'uv', mediaKind: 'video' }])
  assert.equal(v.message.caption, 'Lamp')
  assert.equal(v.message.mediaGroupId, '77')
  for (const mime of ['video/mp4', 'video/quicktime', 'video/webm', 'VIDEO/MP4']) {
    const d = classifyUpdate(msg({ document: { file_id: 'd', mime_type: mime, file_size: 1000 } }), ALLOWED)
    assert.ok(d.kind === 'accept', mime)
    assert.deepEqual(d.message.files, [{ fileId: 'd', fileUniqueId: null, mediaKind: 'video' }], mime)
  }
  // no declared type on a `video` is allowed (the bytes decide later); an image document stays an image (no mediaKind key)
  assert.ok(classifyUpdate(msg({ video: { file_id: 'v2' } }), ALLOWED).kind === 'accept')
  const image = classifyUpdate(msg({ document: { file_id: 'i', mime_type: 'image/png' } }), ALLOWED)
  assert.ok(image.kind === 'accept' && !('mediaKind' in image.message.files![0]!))
})

test('video: other video types, round videos and GIF animations are refused with fixed codes', () => {
  assert.equal(drop(classifyUpdate(msg({ video: { file_id: 'v', mime_type: 'video/x-matroska' } }), ALLOWED)), 'unsupported_video')
  assert.equal(drop(classifyUpdate(msg({ video: { file_id: 'v', mime_type: 5 } }), ALLOWED)), 'unsupported_video')
  assert.equal(drop(classifyUpdate(msg({ document: { file_id: 'd', mime_type: 'video/x-msvideo' } }), ALLOWED)), 'unsupported_document')
  assert.equal(drop(classifyUpdate(msg({ video_note: { file_id: 'n', length: 240, duration: 5 } }), ALLOWED)), 'unsupported_content')
  assert.equal(drop(classifyUpdate(msg({ animation: { file_id: 'a', mime_type: 'video/mp4' } }), ALLOWED)), 'unsupported_content')
  // an animation also arrives with a `document` (mp4): it must NOT be accepted through that field
  assert.equal(drop(classifyUpdate(msg({ animation: { file_id: 'a' }, document: { file_id: 'a', mime_type: 'video/mp4' } }), ALLOWED)), 'unsupported_content')
  assert.equal(drop(classifyUpdate(msg({ video: { file_id: '' } }), ALLOWED)), 'malformed')
})

test('video: a declared size over 20 MiB is refused with video_too_large (owner gets the notice); exactly 20 MiB and an unknown size are accepted', () => {
  assert.equal(drop(classifyUpdate(msg({ video: { file_id: 'v', mime_type: 'video/mp4', file_size: MB20 + 1 } }), ALLOWED)), 'video_too_large')
  assert.equal(drop(classifyUpdate(msg({ document: { file_id: 'd', mime_type: 'video/webm', file_size: MB20 + 1 } }), ALLOWED)), 'video_too_large')
  assert.ok(classifyUpdate(msg({ video: { file_id: 'v', mime_type: 'video/mp4', file_size: MB20 } }), ALLOWED).kind === 'accept')
  assert.ok(classifyUpdate(msg({ video: { file_id: 'v', mime_type: 'video/mp4' } }), ALLOWED).kind === 'accept')
  const big = classifyUpdate(msg({ video: { file_id: 'v', file_size: MB20 + 1 } }), ALLOWED)
  assert.ok(big.kind === 'drop' && big.authorised === true && big.chatId === BigInt(ME))
  // a stranger's oversized video is dropped silently like any other stranger message
  const stranger = classifyUpdate(msg({ video: { file_id: 'v', file_size: MB20 + 1 }, chat: { id: 5, type: 'private' }, from: { id: 5, is_bot: false } }), ALLOWED)
  assert.ok(stranger.kind === 'drop' && stranger.code === 'unauthorized')
})
