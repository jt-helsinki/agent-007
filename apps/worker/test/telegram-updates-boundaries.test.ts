// Mutation-testing additions (task C10): exact limits of the Telegram update classifier and the fixed reply texts. No database.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TELEGRAM_VIDEO_MAX_BYTES } from '@marketplace/storage'
import { classifyUpdate, largestPhoto, MAX_CAPTION_CHARS, MAX_TEXT_CHARS, updateIdOf } from '../src/telegram/updates.ts'
import { HELP_TEXT, NOTICES, replyFor } from '../src/telegram/replies.ts'

const ME = 4242
const ALLOWED = new Set<bigint>([BigInt(ME)])
const chat = { id: ME, type: 'private' }
const from = { id: ME, is_bot: false }
const msg = (over: Record<string, unknown> = {}, updateId = 7) => ({ update_id: updateId, message: { message_id: 70, chat, from, ...over } })
const code = (u: unknown) => {
  const c = classifyUpdate(u, ALLOWED)
  return c.kind === 'drop' ? c.code : 'accept'
}
const accepted = (u: unknown) => {
  const c = classifyUpdate(u, ALLOWED)
  assert.equal(c.kind, 'accept')
  return c.kind === 'accept' ? c : (undefined as never)
}

test('update ids: a non-negative safe integer only, zero is fine', () => {
  assert.equal(updateIdOf({ update_id: 0 }), 0)
  assert.equal(updateIdOf({ update_id: 5 }), 5)
  for (const bad of [-1, 1.5, '5', null, Number.NaN, 2 ** 60, undefined]) assert.equal(updateIdOf({ update_id: bad }), null)
  for (const bad of [null, 5, 'x', [], undefined]) assert.equal(updateIdOf(bad), null)
  assert.equal(code({ update_id: 0, message: msg({ text: 'x' }).message }), 'accept')
})

test('ids: chat, sender and message ids must be non-zero safe integers; the message id may not be negative', () => {
  assert.equal(code(msg({ chat: { id: 0, type: 'private' }, from: { id: 0, is_bot: false }, text: 'x' })), 'malformed')
  assert.equal(code(msg({ message_id: 0, text: 'x' })), 'malformed')
  assert.equal(code(msg({ message_id: -3, text: 'x' })), 'malformed')
  assert.equal(code(msg({ message_id: 1.5, text: 'x' })), 'malformed')
  assert.equal(code(msg({ message_id: 1, text: 'x' })), 'accept')
  assert.equal(code(msg({ from: { id: 0, is_bot: false }, text: 'x' })), 'no_sender')
  assert.equal(code(msg({ from: 'x', text: 'x' })), 'no_sender')
  assert.equal(code(msg({ from: { id: ME }, text: 'x' })), 'accept') // is_bot absent is a human
  assert.equal(code(msg({ chat: { id: ME, type: 5 }, text: 'x' })), 'malformed')
  assert.equal(code(msg({ chat: 'x', text: 'x' })), 'malformed')
  assert.equal(code({ update_id: 1, message: [] }), 'malformed')
})

test('a drop of the owner carries the chat id and the authorised flag, a stranger does not', () => {
  const owner = classifyUpdate(msg({ forward_date: 1, text: 'x' }), ALLOWED)
  assert.deepEqual(owner, { kind: 'drop', updateId: 7, code: 'forwarded', authorised: true, chatId: BigInt(ME) })
  const stranger = classifyUpdate(msg({ chat: { id: 9, type: 'private' }, from: { id: 9, is_bot: false }, text: 'x' }), ALLOWED)
  assert.deepEqual(stranger, { kind: 'drop', updateId: 7, code: 'unauthorized' })
  assert.deepEqual(classifyUpdate(null, ALLOWED), { kind: 'drop', updateId: null, code: 'malformed' })
  const late = classifyUpdate(msg({ message_id: -1, text: 'x' }), ALLOWED)
  assert.deepEqual(late, { kind: 'drop', updateId: 7, code: 'malformed', authorised: true, chatId: BigInt(ME) })
  assert.equal(code(msg({ is_automatic_forward: true, text: 'x' })), 'forwarded')
  assert.equal(code(msg({ forward_from: { id: 1 }, text: 'x' })), 'forwarded')
  assert.equal(code(msg({ forwardish: 1, text: 'x' })), 'accept')
})

test('text and caption are cut at their caps; a group id is cut one character past its own cap', () => {
  const t = accepted(msg({ text: 'x'.repeat(MAX_TEXT_CHARS + 10) }))
  assert.equal((t.message.text ?? '').length, MAX_TEXT_CHARS)
  assert.equal(MAX_TEXT_CHARS, 4096)
  assert.equal(MAX_CAPTION_CHARS, 1024)
  const p = accepted(msg({ photo: [{ file_id: 'a', width: 1, height: 1 }], caption: 'c'.repeat(2000), media_group_id: 'g'.repeat(100) }))
  assert.equal((p.message.caption ?? '').length, 1024)
  assert.equal((p.message.mediaGroupId ?? '').length, 65)
  const short = accepted(msg({ photo: [{ file_id: 'a' }], caption: 'hi', media_group_id: 'g1' }))
  assert.equal(short.message.caption, 'hi')
  assert.equal(short.message.mediaGroupId, 'g1')
  const none = accepted(msg({ photo: [{ file_id: 'a' }], caption: 5, media_group_id: 5 }))
  assert.equal(none.message.caption, null)
  assert.equal(none.message.mediaGroupId, null)
  assert.equal(accepted(msg({ text: 'x' })).message.messageId, 70n)
  assert.equal(accepted(msg({ text: 'x' })).message.updateId, 7n)
  assert.equal(accepted(msg({ text: 'x' })).message.chatId, BigInt(ME))
  assert.equal(accepted(msg({ text: 'x' })).message.senderId, BigInt(ME))
})

test('largestPhoto: by area, then size; skips unusable entries; looks at 20 entries; cuts the unique id', () => {
  assert.equal(largestPhoto('x'), null)
  assert.equal(largestPhoto([]), null)
  assert.equal(largestPhoto([{ file_id: '' }, { file_id: 'x'.repeat(513) }, { file_id: 5 }, null, 'x']), null)
  assert.deepEqual(largestPhoto([{ file_id: 'small', width: 10, height: 10 }, { file_id: 'big', width: 100, height: 100 }, { file_id: 'mid', width: 50, height: 50 }]), { fileId: 'big', fileUniqueId: null })
  assert.equal(largestPhoto([{ file_id: 'a', width: 10, height: 10, file_size: 5 }, { file_id: 'b', width: 10, height: 10, file_size: 9 }])?.fileId, 'b')
  assert.equal(largestPhoto([{ file_id: 'a', width: 10, height: 10, file_size: 9 }, { file_id: 'b', width: 10, height: 10, file_size: 5 }])?.fileId, 'a')
  assert.equal(largestPhoto([{ file_id: 'a', width: 10, height: 10, file_size: 5 }, { file_id: 'b', width: 10, height: 10, file_size: 5 }])?.fileId, 'a')
  assert.equal(largestPhoto([{ file_id: 'a' }, { file_id: 'b', width: 1, height: 1 }])?.fileId, 'b')
  assert.equal(largestPhoto([{ file_id: 'a', width: -5, height: 10 }, { file_id: 'b', width: 1, height: 1 }])?.fileId, 'b')
  assert.equal(largestPhoto([{ file_id: 'x'.repeat(512), width: 1, height: 1 }])?.fileId, 'x'.repeat(512))
  const twenty = Array.from({ length: 21 }, (_, i) => ({ file_id: `f${i}`, width: i + 1, height: i + 1 }))
  assert.equal(largestPhoto(twenty)?.fileId, 'f19')
  assert.equal(largestPhoto([{ file_id: 'a', file_unique_id: 'u'.repeat(200) }])?.fileUniqueId?.length, 128)
  assert.equal(largestPhoto([{ file_id: 'a', file_unique_id: 'u1' }])?.fileUniqueId, 'u1')
  assert.equal(code(msg({ photo: [] })), 'malformed')
  assert.equal(code(msg({ photo: 'x' })), 'malformed')
})

test('videos: type, size and file id rules', () => {
  const video = (over: Record<string, unknown>) => msg({ video: { file_id: 'v', ...over } })
  assert.equal(code(video({})), 'accept')
  assert.equal(code(video({ mime_type: 'VIDEO/MP4' })), 'accept')
  for (const m of ['video/mp4', 'video/quicktime', 'video/webm']) assert.equal(code(video({ mime_type: m })), 'accept')
  assert.equal(code(video({ mime_type: 'video/x-matroska' })), 'unsupported_video')
  assert.equal(code(video({ mime_type: 5 })), 'unsupported_video')
  assert.equal(code(video({ file_size: TELEGRAM_VIDEO_MAX_BYTES })), 'accept')
  assert.equal(code(video({ file_size: TELEGRAM_VIDEO_MAX_BYTES + 1 })), 'video_too_large')
  assert.equal(code(video({ file_size: -1 })), 'accept')
  assert.equal(code(msg({ video: 'x' })), 'malformed')
  assert.equal(code(msg({ video: { file_id: '' } })), 'malformed')
  assert.equal(code(msg({ video: { file_id: 'x'.repeat(513) } })), 'malformed')
  assert.equal(code(msg({ video: { file_id: 'x'.repeat(512) } })), 'accept')
  assert.equal(code(msg({ video: { file_id: 5 } })), 'malformed')
  const a = accepted(video({ file_unique_id: 'u'.repeat(200), mime_type: 'video/mp4' }))
  assert.deepEqual(a.message.files, [{ fileId: 'v', fileUniqueId: 'u'.repeat(128), mediaKind: 'video' }])
  assert.deepEqual(accepted(video({})).message.files, [{ fileId: 'v', fileUniqueId: null, mediaKind: 'video' }])
  assert.equal(code(msg({ video_note: {}, video: { file_id: 'v' } })), 'unsupported_content')
  assert.equal(code(msg({ animation: {}, document: { file_id: 'd', mime_type: 'video/mp4' } })), 'unsupported_content')
})

test('documents: images and videos by declared type, with size and id rules', () => {
  const doc = (over: Record<string, unknown>) => msg({ document: { file_id: 'd', ...over } })
  for (const m of ['image/jpeg', 'image/png', 'image/webp', 'IMAGE/PNG', 'video/mp4', 'video/quicktime', 'video/webm']) assert.equal(code(doc({ mime_type: m })), 'accept')
  for (const m of ['image/gif', 'application/pdf', 'text/plain', '']) assert.equal(code(doc({ mime_type: m })), 'unsupported_document')
  assert.equal(code(doc({})), 'unsupported_document')
  assert.equal(code(msg({ document: 'x' })), 'unsupported_document')
  assert.equal(code(msg({ document: { file_id: '', mime_type: 'image/png' } })), 'malformed')
  assert.equal(code(msg({ document: { file_id: 'x'.repeat(513), mime_type: 'image/png' } })), 'malformed')
  assert.equal(code(msg({ document: { mime_type: 'image/png' } })), 'malformed')
  assert.equal(code(doc({ mime_type: 'video/mp4', file_size: TELEGRAM_VIDEO_MAX_BYTES })), 'accept')
  assert.equal(code(doc({ mime_type: 'video/mp4', file_size: TELEGRAM_VIDEO_MAX_BYTES + 1 })), 'video_too_large')
  assert.equal(code(doc({ mime_type: 'image/png', file_size: TELEGRAM_VIDEO_MAX_BYTES + 1 })), 'accept') // the size cap is for videos only
  assert.deepEqual(accepted(doc({ mime_type: 'image/png', file_unique_id: 'u' })).message.files, [{ fileId: 'd', fileUniqueId: 'u' }])
  assert.deepEqual(accepted(doc({ mime_type: 'video/webm' })).message.files, [{ fileId: 'd', fileUniqueId: null, mediaKind: 'video' }])
  assert.equal(accepted(doc({ mime_type: 'image/png', file_unique_id: 'u'.repeat(300) })).message.files?.[0]?.fileUniqueId?.length, 128)
  assert.equal(code(msg({ photo: [{ file_id: 'p' }], document: { file_id: 'd', mime_type: 'image/gif' } })), 'accept') // a photo wins
})

test('every reply is a fixed text; only commands get one', () => {
  const cmd = (result: object) => ({ outcome: 'command', command: 'done', result }) as never
  const expected: Array<[string, string | null]> = [
    ['cancelled', 'Cancelled. Nothing was created.'],
    ['cancel_too_late', 'Too late to cancel: the product was already created. Delete it in the app if you do not want it.'],
    ['already_done', 'That one is already done.'],
    ['nothing_open', 'Nothing is open right now.'],
    ['session_started', 'Adding photos or videos to that product. Send them, then /done to finish (or /cancel). It also finishes by itself after a few quiet minutes.'],
    ['capture_started', 'New product started. Send the photos or videos, then /done to finish (or /cancel to discard). It also finishes by itself after a few quiet minutes. If it has no title yet, send one as a text message.'],
    ['add_needs_sku', 'Usage: /add followed by the SKU.'],
    ['unknown_sku', 'I could not find that SKU.'],
    ['add_needs_confirmation', 'That product is already approved or listed. Adding photos or videos to it needs your confirmation in the app.'],
    ['help', HELP_TEXT],
    ['unknown_command', 'Unknown command. Send /help for the list.'],
    ['finalisation_requested', null],
  ]
  for (const [kind, text] of expected) assert.equal(replyFor(cmd({ kind })), text, kind)
  assert.equal(replyFor({ outcome: 'ignored' } as never), null)
  assert.equal(replyFor({ outcome: 'recorded' } as never), null)
  assert.match(HELP_TEXT, /^Send a photo, video or album with a caption/)
  assert.deepEqual(Object.keys(NOTICES).sort(), ['forwarded', 'rejected', 'skipped', 'unsupported_content', 'unsupported_document', 'unsupported_video', 'video_too_large'])
  assert.equal(NOTICES.forwarded, 'Forwarded messages are not accepted. Please send the photo directly to me.')
  assert.equal(NOTICES.rejected, 'That album could not be read. Please send the photos again.')
  assert.equal(NOTICES.skipped, 'One message could not be processed. Please resend it.')
  assert.match(NOTICES.video_too_large, /larger than 20 MB/)
  assert.match(NOTICES.unsupported_video, /MP4, MOV or WebM/)
  assert.match(NOTICES.unsupported_document, /JPEG, PNG or WebP/)
  assert.match(NOTICES.unsupported_content, /Round videos/)
})
