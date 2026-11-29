// Replies to the sender for commands (task C01). Fixed templates only: no user text, caption, SKU or id is ever echoed, so a reply
// cannot become an injection or a leak. `null` means "say nothing" (a duplicate, an accepted photo, a title: the C06 notifications
// already announce a created product). Sent best effort by the poller after the intake committed; a failed reply never fails ingestion.
import type { IntakeResult } from '@marketplace/db'

export const HELP_TEXT = 'Send a photo, video or album with a caption (the first line is the title) to create a product. Commands: /new Title starts one product from several photos or videos (send them, then /done), /done or /end finish now, /cancel discard, /add SKU add photos or videos to an existing product.'

export function replyFor(result: IntakeResult): string | null {
  if (result.outcome !== 'command') return null
  switch (result.result.kind) {
    case 'cancelled':
      return 'Cancelled. Nothing was created.'
    case 'cancel_too_late':
      return 'Too late to cancel: the product was already created. Delete it in the app if you do not want it.'
    case 'already_done':
      return 'That one is already done.'
    case 'nothing_open':
      return 'Nothing is open right now.'
    case 'session_started':
      return 'Adding photos or videos to that product. Send them, then /done to finish (or /cancel). It also finishes by itself after a few quiet minutes.'
    case 'capture_started':
      return 'New product started. Send the photos or videos, then /done to finish (or /cancel to discard). It also finishes by itself after a few quiet minutes. If it has no title yet, send one as a text message.'
    case 'add_needs_sku':
      return 'Usage: /add followed by the SKU.'
    case 'unknown_sku':
      return 'I could not find that SKU.'
    case 'add_needs_confirmation':
      return 'That product is already approved or listed. Adding photos or videos to it needs your confirmation in the app.'
    case 'help':
      return HELP_TEXT
    case 'unknown_command':
      return 'Unknown command. Send /help for the list.'
    case 'finalisation_requested':
      return null // the "product received" notification follows
  }
}

/** Fixed notices for the OWNER's own messages that could not be ingested (never sent to strangers). */
export const NOTICES = {
  forwarded: 'Forwarded messages are not accepted. Please send the photo directly to me.',
  unsupported_document: 'I can only read documents that are JPEG, PNG or WebP images or MP4, MOV or WebM videos. Please send it as a photo or video, or as one of those file types.',
  unsupported_video: 'I can only read MP4, MOV or WebM videos. Please send a video in one of those formats.',
  video_too_large: 'That video is larger than 20 MB, which is the most Telegram lets me download. Please send a shorter or smaller video, or add it from the web app (up to the web upload limit).',
  unsupported_content: 'I can only read photos and videos (with a caption), image files and text commands. Round videos, GIF animations, stickers and other content are ignored.',
  rejected: 'That album could not be read. Please send the photos again.',
  skipped: 'One message could not be processed. Please resend it.',
} as const
export type NoticeCode = keyof typeof NOTICES
