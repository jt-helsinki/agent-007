// Telegram submission grouping rules (task C02, docs/telegram-grouping.md). Pure: time is passed in as epoch milliseconds, ids as
// strings or bigints; nothing here reads a clock, a database or a setting.
import { SUBMISSION_STATES } from './values.ts'

export type SubmissionState = (typeof SUBMISSION_STATES)[number]

// ------------------------------------------------------------------------------------------------------------ state machine
//
//   collecting --finalise_requested--> finalised --product_created--> product_created   (terminal)
//   collecting --cancel--> discarded                                                    (terminal)
//   finalised  --finalise_failed--> failed --finalise_requested--> finalised            (explicit /done retries)
//   failed     --cancel--> discarded
//
// `finalised` is entered and left inside the one transaction that creates the product, so it is not observable outside it; it is
// kept (and recovered like `collecting`) because the schema has it and a crash between two future steps must not strand a row.
export type SubmissionEvent = 'finalise_requested' | 'product_created' | 'finalise_failed' | 'cancel'

const TRANSITIONS: Readonly<Record<SubmissionState, Partial<Record<SubmissionEvent, SubmissionState>>>> = {
  collecting: { finalise_requested: 'finalised', cancel: 'discarded' },
  finalised: { product_created: 'product_created', finalise_failed: 'failed' },
  product_created: {},
  failed: { finalise_requested: 'finalised', cancel: 'discarded' },
  discarded: {},
}

export type SubmissionTransition =
  | { readonly ok: true; readonly state: SubmissionState }
  | { readonly ok: false; readonly code: 'illegal_transition'; readonly from: SubmissionState; readonly event: SubmissionEvent }

/** Total: every (state, event) pair answers, an unlisted pair is a typed error, never a silent success. */
export function transitionSubmission(from: SubmissionState, event: SubmissionEvent): SubmissionTransition {
  const to = TRANSITIONS[from][event]
  return to ? { ok: true, state: to } : { ok: false, code: 'illegal_transition', from, event }
}

// ---------------------------------------------------------------------------------------------------------------------- keys
const MEDIA_GROUP_ID = /^[A-Za-z0-9_-]{1,64}$/
const INT_ID = /^-?\d{1,20}$/

/** The album identity: Telegram's `media_group_id` is only unique within a chat, so the key carries both. Null when not an album. */
export function albumKey(input: { readonly chatId: bigint | string; readonly mediaGroupId: string | null | undefined }): string | null {
  if (input.mediaGroupId === null || input.mediaGroupId === undefined || input.mediaGroupId === '') return null
  const chat = String(input.chatId)
  if (!INT_ID.test(chat)) throw new RangeError('chatId must be an integer')
  if (!MEDIA_GROUP_ID.test(input.mediaGroupId)) throw new RangeError('mediaGroupId has an unexpected format')
  return `album:${chat}:${input.mediaGroupId}`
}

/**
 * The submission's finalisation key (unique per workspace in the database): derived from the album identity when there is one, so
 * the same album can never produce two products even if its submission row were lost; otherwise from the submission id.
 */
export function finalisationKey(input: { readonly submissionId: string; readonly chatId: bigint | string; readonly mediaGroupId?: string | null }): string {
  const album = albumKey({ chatId: input.chatId, mediaGroupId: input.mediaGroupId })
  if (album) return `tg:${album}`
  if (!/^[0-9a-f-]{36}$/i.test(input.submissionId)) throw new RangeError('submissionId must be a uuid')
  return `tg:submission:${input.submissionId.toLowerCase()}`
}

// ------------------------------------------------------------------------------------------------------------------- timer
/** `album`: parts of one media group; `single`: one photo message; `session`: an `/add <SKU>` session (names a product) or a `/new` capture session (C07). */
export type SubmissionKind = 'album' | 'single' | 'session'

/**
 * The kind is DERIVED, never stored. A media group makes an album; a named product makes an `/add` session. A `/new` capture session
 * has neither, so it is told apart from a lone photo by its `finalisation_key`, which `/new` sets when it opens the session (a lone
 * photo gets its key only at finalisation, when the kind no longer matters). Only meaningful while the submission is `collecting`.
 */
export function submissionKindOf(row: { readonly mediaGroupId: string | null; readonly productId: string | null; readonly finalisationKey: string | null }): SubmissionKind {
  if (row.mediaGroupId) return 'album'
  return row.productId || row.finalisationKey ? 'session' : 'single'
}

/**
 * `quietMs`: album/single quiet window. `sessionMs`: `/add` session window. `titleReplyMs`: how long after a title-less submission's
 * last message a plain text message still counts as its title. `lateCommandMs`: how long after a product was created `/cancel` and
 * `/done` still answer "too late" / "already done" about it.
 */
export type CaptureTimings = { readonly quietMs: number; readonly sessionMs: number; readonly titleReplyMs: number; readonly lateCommandMs: number }
export const DEFAULT_CAPTURE_TIMINGS: CaptureTimings = { quietMs: 4_000, sessionMs: 300_000, titleReplyMs: 1_800_000, lateCommandMs: 600_000 }
export const CAPTURE_LIMITS = {
  quietMs: { min: 1_000, max: 600_000 },
  sessionMs: { min: 5_000, max: 1_800_000 },
  titleReplyMs: { min: 10_000, max: 86_400_000 },
  lateCommandMs: { min: 10_000, max: 86_400_000 },
} as const

const clamp = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback

/** Lenient: a missing, malformed or out-of-range stored value falls back to the default or the nearest limit. */
export function normaliseCaptureTimings(value: unknown): CaptureTimings {
  const v = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  return {
    quietMs: clamp(v.quietMs, DEFAULT_CAPTURE_TIMINGS.quietMs, CAPTURE_LIMITS.quietMs.min, CAPTURE_LIMITS.quietMs.max),
    sessionMs: clamp(v.sessionMs, DEFAULT_CAPTURE_TIMINGS.sessionMs, CAPTURE_LIMITS.sessionMs.min, CAPTURE_LIMITS.sessionMs.max),
    titleReplyMs: clamp(v.titleReplyMs, DEFAULT_CAPTURE_TIMINGS.titleReplyMs, CAPTURE_LIMITS.titleReplyMs.min, CAPTURE_LIMITS.titleReplyMs.max),
    lateCommandMs: clamp(v.lateCommandMs, DEFAULT_CAPTURE_TIMINGS.lateCommandMs, CAPTURE_LIMITS.lateCommandMs.min, CAPTURE_LIMITS.lateCommandMs.max),
  }
}

export const windowFor = (kind: SubmissionKind, timings: CaptureTimings): number => (kind === 'session' ? timings.sessionMs : timings.quietMs)

/**
 * The persisted timer after a new part: `received + window`, never earlier than the existing one. Out-of-order or late parts
 * therefore can only extend the wait, never shorten it; Telegram's own message dates are not used (they can be skewed).
 */
export const nextQuietUntil = (currentMs: number | null, receivedAtMs: number, windowMs: number): number =>
  Math.max(currentMs ?? Number.NEGATIVE_INFINITY, receivedAtMs + windowMs)

export type CompletionDecision =
  | { readonly action: 'finalise_now' }
  | { readonly action: 'wait'; readonly runAtMs: number }

/** `quietUntilMs` null means "no timer" (e.g. waiting for a title): only an explicit `/done` finalises. */
export function decideCompletion(input: { readonly quietUntilMs: number | null; readonly nowMs: number; readonly done?: boolean }): CompletionDecision {
  if (input.done) return { action: 'finalise_now' }
  if (input.quietUntilMs === null) return { action: 'wait', runAtMs: Number.POSITIVE_INFINITY }
  return input.nowMs >= input.quietUntilMs ? { action: 'finalise_now' } : { action: 'wait', runAtMs: input.quietUntilMs }
}

// ------------------------------------------------------------------------------------------------------------- late arrival
export type LatePartPolicy =
  | 'accept'              // the submission still gathers parts: record and (re)arm the timer when collecting
  | 'attach_pending'      // product exists and is still in review: attach the file as a PENDING image of that product
  | 'needs_confirmation'  // product exists but is approved, listed, sold or archived: record the part, do not attach, ask the seller
  | 'ignore'              // cancelled submission: record for deduplication only

/**
 * What to do with a photo that arrives for a submission in `state`. Conservative: only a product that is UNLISTED, not archived and
 * not yet approved takes late images by itself (docs/product-design.md: late images "reopen review or prompt attachment").
 */
export function latePartPolicy(state: SubmissionState, product: { readonly status: string; readonly reviewStatus: string; readonly archived: boolean } | null): LatePartPolicy {
  switch (state) {
    case 'collecting':
    case 'finalised':
    case 'failed':
      return 'accept'
    case 'discarded':
      return 'ignore'
    case 'product_created':
      if (product && product.status === 'UNLISTED' && !product.archived && product.reviewStatus !== 'approved') return 'attach_pending'
      return 'needs_confirmation'
  }
}
