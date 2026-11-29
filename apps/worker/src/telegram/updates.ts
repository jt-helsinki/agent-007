// Telegram update authorisation and mapping (task C01). PURE: no I/O, no clock, no logging. The policy, stated once:
//  - Only `message` updates are considered; edited_message, channel_post, callback_query and every other type are ignored (and, with
//    `allowed_updates: ["message"]`, normally never delivered).
//  - The chat must be PRIVATE, `from` must be present and not a bot, and BOTH `chat.id` and `from.id` must be in the allowlist AND equal
//    (in a private chat they are the same number; a mismatch is refused).
//  - Only DIRECT messages are accepted: a forwarded message (any `forward_*` field) is refused.
//  - Content: a photo (the largest PhotoSize), a document whose mime type is image/jpeg, image/png or image/webp, a VIDEO (task C09,
//    decision #98: a `video` message or a document of video/mp4, video/quicktime or video/webm, at most 20 MiB as Telegram declares it),
//    or text (commands and plain text). `video_note` (round videos) and `animation` (GIF-like clips, which Telegram also labels as a
//    mp4 `document`) are refused. The declared type only gates this early reply: the download decides by the container bytes.
//    Every other content type is ignored with a fixed code.
//  - A dropped update gets NO reply (no oracle for outsiders). Callers log/count the fixed `DropCode` only: never ids, names or text.
// Raw updates are never stored or logged; captions and ids are personal data.
import type { IncomingMessage } from '@marketplace/db'
import { TELEGRAM_VIDEO_MAX_BYTES } from '@marketplace/storage'

export type DropCode =
  | 'malformed' // not an object / no usable update_id
  | 'unsupported_update' // edited_message, channel_post, callback_query, ... (no `message`)
  | 'not_private' // group, supergroup, channel
  | 'no_sender' // no `from`
  | 'bot_sender' // from.is_bot
  | 'unauthorized' // chat or sender not in the allowlist, or chat.id differs from from.id
  | 'forwarded' // not a direct message
  | 'unsupported_document' // a document that is not jpeg/png/webp or mp4/mov/webm video
  | 'unsupported_video' // a `video` whose declared type is not mp4/mov/webm (task C09)
  | 'video_too_large' // a video declared larger than Telegram lets a bot download (20 MB) (task C09)
  | 'unsupported_content' // sticker, voice, video, location, ... or a message with neither text nor an accepted file

export type MappedMessage = Omit<IncomingMessage, 'workspaceId' | 'botUsername' | 'receivedAt'>

export type Classified =
  | { kind: 'accept'; updateId: number; message: MappedMessage }
  /** `authorised`: the chat and sender passed the allowlist, so the drop is the owner's own message (visible in the skipped ring and answered with a fixed notice); `chatId` is set then. */
  | { kind: 'drop'; updateId: number | null; code: DropCode; authorised?: boolean; chatId?: bigint }

const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp'])
const VIDEO_MIME = new Set(['video/mp4', 'video/quicktime', 'video/webm'])
const MAX_MEDIA_GROUP_ID_CHARS = 64
/** Defensive caps applied BEFORE anything else sees the text (Telegram's own limits: 4096 text, 1024 caption). */
export const MAX_TEXT_CHARS = 4096
export const MAX_CAPTION_CHARS = 1024

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value !== 0
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
/** Any `forward_*` field (forward_origin and the legacy forward_date, forward_from, ...) or `is_automatic_forward` marks a message that was not written here. */
const isForwarded = (message: Record<string, unknown>): boolean => Object.keys(message).some((key) => key.startsWith('forward_') || key === 'is_automatic_forward')

/** The update id if the update has a usable one (a non-negative safe integer), else null. */
export function updateIdOf(update: unknown): number | null {
  return isRecord(update) && isCount(update.update_id) ? update.update_id : null
}

/** Largest PhotoSize: by pixel area, then by declared size; entries without a usable file_id are skipped. */
export function largestPhoto(sizes: unknown): { fileId: string; fileUniqueId: string | null } | null {
  if (!Array.isArray(sizes)) return null
  let best: { area: number; bytes: number; fileId: string; fileUniqueId: string | null } | null = null
  for (const size of sizes.slice(0, 20)) {
    if (!isRecord(size) || typeof size.file_id !== 'string' || size.file_id.length === 0 || size.file_id.length > 512) continue
    const area = (isCount(size.width) ? size.width : 0) * (isCount(size.height) ? size.height : 0)
    const bytes = isCount(size.file_size) ? size.file_size : 0
    if (!best || area > best.area || (area === best.area && bytes > best.bytes)) {
      best = { area, bytes, fileId: size.file_id, fileUniqueId: typeof size.file_unique_id === 'string' ? size.file_unique_id.slice(0, 128) : null }
    }
  }
  return best ? { fileId: best.fileId, fileUniqueId: best.fileUniqueId } : null
}

/** Authorises and maps ONE raw update. `allowed` holds the numeric user ids from TELEGRAM_ALLOWED_USER_IDS. */
export function classifyUpdate(update: unknown, allowed: ReadonlySet<bigint>): Classified {
  const updateId = updateIdOf(update)
  if (updateId === null) return { kind: 'drop', updateId: null, code: 'malformed' }
  let authorisedChat: bigint | undefined
  const drop = (code: DropCode): Classified => ({ kind: 'drop', updateId, code, ...(authorisedChat !== undefined ? { authorised: true, chatId: authorisedChat } : {}) })
  const raw = update as Record<string, unknown>
  const message = raw.message
  if (message === undefined) return drop('unsupported_update')
  if (!isRecord(message)) return drop('malformed')

  const chat = message.chat
  if (!isRecord(chat) || !isId(chat.id) || typeof chat.type !== 'string') return drop('malformed')
  if (chat.type !== 'private') return drop('not_private')
  const from = message.from
  if (!isRecord(from) || !isId(from.id)) return drop('no_sender')
  if (from.is_bot === true) return drop('bot_sender')
  // Both identities must be allowlisted, and in a private chat they are the same number.
  if (chat.id !== from.id || !allowed.has(BigInt(chat.id)) || !allowed.has(BigInt(from.id))) return drop('unauthorized')
  authorisedChat = BigInt(chat.id)
  if (isForwarded(message)) return drop('forwarded')
  if (!isId(message.message_id) || message.message_id < 0) return drop('malformed')

  const base = { updateId: BigInt(updateId), chatId: BigInt(chat.id), senderId: BigInt(from.id), messageId: BigInt(message.message_id) }
  const caption = typeof message.caption === 'string' ? message.caption.slice(0, MAX_CAPTION_CHARS) : null
  // An unusable group id is passed on as is: recordIncomingMessage answers `rejected` for it (a poison update that must not block the cursor).
  const group = typeof message.media_group_id === 'string' ? message.media_group_id.slice(0, MAX_MEDIA_GROUP_ID_CHARS + 1) : null

  if (message.photo !== undefined) {
    const photo = largestPhoto(message.photo)
    if (!photo) return drop('malformed')
    return { kind: 'accept', updateId, message: { ...base, mediaGroupId: group, caption, files: [photo] } }
  }
  // Round videos and GIF-like animations stay refused. An `animation` message ALSO carries a `document` (mp4), so check it first.
  if (message.video_note !== undefined || message.animation !== undefined) return drop('unsupported_content')
  if (message.video !== undefined) {
    const video = message.video
    if (!isRecord(video) || typeof video.file_id !== 'string' || video.file_id.length === 0 || video.file_id.length > 512) return drop('malformed')
    // Telegram usually names the type of a `video`; when it does it must be one we store. Absent is allowed: the bytes decide later.
    if (video.mime_type !== undefined && !(typeof video.mime_type === 'string' && VIDEO_MIME.has(video.mime_type.toLowerCase()))) return drop('unsupported_video')
    if (isCount(video.file_size) && video.file_size > TELEGRAM_VIDEO_MAX_BYTES) return drop('video_too_large')
    const file = { fileId: video.file_id, fileUniqueId: typeof video.file_unique_id === 'string' ? video.file_unique_id.slice(0, 128) : null, mediaKind: 'video' as const }
    return { kind: 'accept', updateId, message: { ...base, mediaGroupId: group, caption, files: [file] } }
  }
  if (message.document !== undefined) {
    const doc = message.document
    const mime = isRecord(doc) && typeof doc.mime_type === 'string' ? doc.mime_type.toLowerCase() : ''
    const isVideo = VIDEO_MIME.has(mime)
    if (!isRecord(doc) || !(IMAGE_MIME.has(mime) || isVideo)) return drop('unsupported_document')
    if (typeof doc.file_id !== 'string' || doc.file_id.length === 0 || doc.file_id.length > 512) return drop('malformed')
    if (isVideo && isCount(doc.file_size) && doc.file_size > TELEGRAM_VIDEO_MAX_BYTES) return drop('video_too_large')
    const file = { fileId: doc.file_id, fileUniqueId: typeof doc.file_unique_id === 'string' ? doc.file_unique_id.slice(0, 128) : null, ...(isVideo ? { mediaKind: 'video' as const } : {}) }
    return { kind: 'accept', updateId, message: { ...base, mediaGroupId: group, caption, files: [file] } }
  }
  if (typeof message.text === 'string' && message.text.length > 0) return { kind: 'accept', updateId, message: { ...base, text: message.text.slice(0, MAX_TEXT_CHARS) } }
  return drop('unsupported_content')
}
