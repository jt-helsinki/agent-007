// Notification domain: kinds, dedup keys, the review deep link and message rendering. PURE: no I/O, no clock, no randomness, no
// dependencies. Persistence and sending live in packages/db and apps/worker.
//
// Message format: Telegram HTML parse mode. Only `&`, `<` and `>` need escaping there (MarkdownV2 would need ~18 characters escaped,
// and one missed character makes Telegram reject the whole message). Every owner-written value is escaped by `escapeTelegramHtml`
// and the templates add only `<b>` around the title. The link is printed as plain (escaped) text; Telegram autolinks it.
//
// PRIVACY: a stored notification holds ids and counts only. The product title (owner-written text) and SKU are read at send time and
// rendered here; nothing else from the params is ever printed, so an unexpected param (for example a token) cannot reach a message.

import { PRODUCT_STATUSES } from './values.ts'

export const NOTIFICATION_KINDS = ['product_received', 'ai_ready', 'ai_failed', 'needs_title', 'late_needs_confirmation', 'order_conflict', 'listing_withdrawn', 'sync_stale', 'report_ready'] as const
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]

export const NOTIFICATION_LOCALES = ['en'] as const
export type NotificationLocale = (typeof NOTIFICATION_LOCALES)[number]

/** Telegram's hard limit for one text message is 4096 characters; stay below it. */
export const TELEGRAM_MAX_TEXT = 4000
export const MAX_TITLE_CHARS = 80
export const MAX_BASE_URL_CHARS = 200
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** A revision is an opaque short label from the producer (an analysis run id or input hash prefix), never free text. */
const REVISION = /^[A-Za-z0-9._-]{1,64}$/

export type NotificationParams = {
  /** Every kind except `needs_title` (the submission has no product yet). */
  productId?: string
  /** product_received: number of photos. */
  photoCount?: number
  /** product_received: number of videos (task C09; absent means none). */
  videoCount?: number
  /** ai_ready / ai_failed: which analysis (so a regeneration notifies again, a redelivery does not). */
  revision?: string
  /** needs_title and late_needs_confirmation: the Telegram submission (id only: the caption text is never stored in the notification). */
  submissionId?: string
  /** order_conflict (task S02): the order line that could not be fully honoured (id only: no buyer, no order reference). */
  orderLineId?: string
  /** listing_withdrawn (task S03): the batch of delists one sale (or one manual end) caused; its id is the order line id for a sale. One notification per product and batch. */
  batchId?: string
  /** sync_stale (task S06): the marketplace account whose sync is behind (id only: the name is read at send time). */
  accountId?: string
  /** sync_stale: which sync is behind. */
  syncScope?: 'orders' | 'reconcile'
  /** report_ready (task RPT04): the export a SCHEDULED saved report produced (id only: no report name, no file content). One notification per export. */
  exportId?: string
}

/** Kinds whose subject is a product that must exist (and be read at send time for the title and SKU). */
export const PRODUCT_NOTIFICATION_KINDS: readonly NotificationKind[] = ['product_received', 'ai_ready', 'ai_failed', 'late_needs_confirmation', 'order_conflict', 'listing_withdrawn']

export class NotificationError extends Error {
  readonly code: 'invalid_params' | 'invalid_base_url'
  constructor(code: NotificationError['code'], message: string) {
    super(message)
    this.name = 'NotificationError'
    this.code = code
  }
}

/** Validates and NORMALISES params for a kind: only the known fields survive; anything else is dropped (never stored or rendered). */
export function parseNotificationParams(kind: NotificationKind, input: unknown): NotificationParams {
  const bad = (why: string): never => {
    throw new NotificationError('invalid_params', `${kind}: ${why}`)
  }
  if (!(NOTIFICATION_KINDS as readonly string[]).includes(kind)) bad('unknown kind')
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return bad('params must be an object')
  const raw = input as Record<string, unknown>
  const uuid = (key: string): string => {
    const value = raw[key]
    if (typeof value !== 'string' || !UUID.test(value)) bad(`${key} must be a uuid`)
    return (value as string).toLowerCase()
  }
  const params: NotificationParams = {}
  if (kind === 'sync_stale') {
    // The subject is an account, not a product: the stale EPISODE label (`revision`, `<scope>-<epoch>`) makes one notification per account and episode.
    params.accountId = uuid('accountId')
    const scope = raw.syncScope
    if (scope !== 'orders' && scope !== 'reconcile') bad('syncScope must be orders or reconcile')
    params.syncScope = scope as 'orders' | 'reconcile'
    const revision = raw.revision
    if (typeof revision !== 'string' || !REVISION.test(revision)) bad('revision must be 1 to 64 characters of A-Z a-z 0-9 . _ -')
    params.revision = revision as string
    return params
  }
  if (kind === 'needs_title') {
    params.submissionId = uuid('submissionId')
    return params
  }
  if (kind === 'report_ready') {
    params.exportId = uuid('exportId')
    return params
  }
  params.productId = uuid('productId')
  if (kind === 'product_received') {
    const count = raw.photoCount
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > 1000) bad('photoCount must be an integer from 0 to 1000')
    params.photoCount = count as number
    if (raw.videoCount !== undefined) {
      const videos = raw.videoCount
      if (typeof videos !== 'number' || !Number.isInteger(videos) || videos < 0 || videos > 1000) bad('videoCount must be an integer from 0 to 1000')
      if ((videos as number) > 0) params.videoCount = videos as number
    }
  } else if (kind === 'late_needs_confirmation') {
    params.submissionId = uuid('submissionId')
  } else if (kind === 'order_conflict') {
    params.orderLineId = uuid('orderLineId')
  } else if (kind === 'listing_withdrawn') {
    params.batchId = uuid('batchId')
  } else {
    const revision = raw.revision
    if (typeof revision !== 'string' || !REVISION.test(revision)) bad('revision must be 1 to 64 characters of A-Z a-z 0-9 . _ -')
    params.revision = revision as string
  }
  return params
}

/**
 * The deterministic deduplication key of one LOGICAL event: kind + subject id (+ revision for AI events). The same event always gives
 * the same key; a different product or analysis revision gives a different one. product_received is once per product; its photo count
 * is deliberately NOT part of the key (a late photo must not send a second "received"). needs_title is once per submission,
 * late_needs_confirmation once per submission.
 */
export function notificationDedupKey(kind: NotificationKind, params: NotificationParams): string {
  const parsed = parseNotificationParams(kind, params)
  switch (kind) {
    case 'product_received':
      return `${kind}:${parsed.productId}`
    // Stryker disable next-line ConditionalExpression: the next case has the same body, so removing this label falls through to it
    case 'needs_title':
      return `${kind}:${parsed.submissionId}` // may fire many times for one submission: ONE notification
    case 'late_needs_confirmation':
      return `${kind}:${parsed.submissionId}` // ONE per submission, however many late parts or held-back files
    case 'order_conflict':
      return `${kind}:${parsed.orderLineId}` // ONE per order line, however often the sale is redelivered
    case 'listing_withdrawn':
      return `${kind}:${parsed.productId}:${parsed.batchId}` // ONE per product and delist batch, however many listings of the batch are confirmed
    case 'report_ready':
      return `${kind}:${parsed.exportId}` // ONE per generated scheduled export, however often the job is redelivered
    case 'sync_stale':
      return `${kind}:${parsed.accountId}:${parsed.revision}` // ONE per account and stale episode (the episode label names the sync scope and the last success)
    default:
      return `${kind}:${parsed.productId}:${parsed.revision}`
  }
}

/**
 * The review link: `<base>/products/<productId>`. The base is the configured public URL (origin plus an optional path prefix); it must be
 * http(s) with no credentials, query or fragment. The link carries no token: opening it requires the owner's browser session.
 * Returns null when there is no base (the message is then sent without a link).
 */
export function buildReviewLink(baseUrl: string | undefined | null, productId: string): string | null {
  if (!baseUrl) return null
  if (!UUID.test(productId)) throw new NotificationError('invalid_params', 'productId must be a uuid')
  if (baseUrl.length > MAX_BASE_URL_CHARS) throw new NotificationError('invalid_base_url', `the public base URL is longer than ${MAX_BASE_URL_CHARS} characters`)
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    throw new NotificationError('invalid_base_url', 'the public base URL is not a valid URL')
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new NotificationError('invalid_base_url', 'the public base URL must be http(s) without credentials, query or fragment')
  }
  const prefix = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${prefix}/products/${productId.toLowerCase()}`
}

/** The reports page link of a scheduled report notification: `<base>/reports` (same base rules as `buildReviewLink`; no token, the owner's session is required). Null without a base. */
export function buildReportsLink(baseUrl: string | undefined | null): string | null {
  if (!baseUrl) return null
  // The product link builder validates the base; its path is replaced here.
  const probe = buildReviewLink(baseUrl, '00000000-0000-4000-8000-000000000000')
  return probe === null ? null : probe.replace(/\/products\/[0-9a-f-]{36}$/, '/reports')
}

/** Escapes text for Telegram HTML parse mode (the only three characters that need it). */
export const escapeTelegramHtml = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

// Token-like runs inside an owner-written title (a pasted key or bot token) are masked rather than echoed into a chat.
// No leading \b: in `/bot123456789:AAEh...` the `t` and the digit are both word characters, so there is no boundary there.
const BOT_TOKEN_LIKE = /(?:bot)?\d{6,}:[A-Za-z0-9_-]{30,}/g
const OPAQUE_RUN = /[A-Za-z0-9+/_=-]{32,}/g

/** One-line, bounded, escaped-ready display text for an owner-written title: control characters removed, whitespace collapsed, secrets masked. */
export function sanitiseTitle(title: string): string {
  const cleaned = title
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(BOT_TOKEN_LIKE, '…')
    .replace(OPAQUE_RUN, '…')
    .replace(/\s+/g, ' ')
    .trim()
    .replaceAll('://', ' ')
    .replace(/(?<=\w)\.(?=[A-Za-z])/g, '.\u200B') // a domain-like `evil.example` no longer autolinks
    .replace(/@(?=\w)/g, '@\u200B') // nor does an @mention
  const chars = [...cleaned]
  return chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS - 1).join('')}…` : cleaned
}

export type RenderContext = {
  /** Owner-written product title, read from the database at send time. */
  title: string
  sku: string
  /** Configured public base URL (see `buildReviewLink`). */
  baseUrl?: string | null
  /** The product's CURRENT status at send time (one of PRODUCT_STATUSES); omitted or unknown means the status is not mentioned. */
  status?: string
}
export type RenderedNotification = { text: string; parseMode: 'HTML' }

type TemplateInput = { params: NotificationParams; title: string; sku: string; link: string | null; status: string | null }
type Template = (input: TemplateInput) => string

const reviewLine = (link: string | null): string => (link ? `\nReview: ${escapeTelegramHtml(link)}` : '')
const photos = (n: number): string => `${n} ${n === 1 ? 'photo' : 'photos'}`
const videos = (n: number): string => `${n} ${n === 1 ? 'video' : 'videos'}`
/** "3 photos", "2 videos" or "3 photos and 1 video": a zero part is left out, but photo-only keeps "0 photos". */
const media = (photoCount: number, videoCount: number): string => (videoCount <= 0 ? photos(photoCount) : photoCount <= 0 ? videos(videoCount) : `${photos(photoCount)} and ${videos(videoCount)}`)

/** Template table: locale -> kind -> function. A new locale is a new entry here (English only for now). Values arrive RAW and are escaped here. */
export const NOTIFICATION_TEMPLATES: Record<NotificationLocale, Record<NotificationKind, Template>> = {
  en: {
    product_received: ({ params, title, sku, link, status }) =>
      `Product received: <b>${escapeTelegramHtml(title)}</b> (${escapeTelegramHtml(sku)}), ${media(params.photoCount ?? 0, params.videoCount ?? 0)}.${status ? ` Status: ${status}.` : ''}${reviewLine(link)}`,
    ai_ready: ({ title, sku, link }) => `AI suggestions are ready for <b>${escapeTelegramHtml(title)}</b> (${escapeTelegramHtml(sku)}).${reviewLine(link)}`,
    ai_failed: ({ title, sku, link }) =>
      `AI analysis failed for <b>${escapeTelegramHtml(title)}</b> (${escapeTelegramHtml(sku)}). Please review it manually.${reviewLine(link)}`,
    // No caption text is ever echoed: the seller knows what they sent.
    needs_title: () => 'Your photos or videos arrived but there is no title yet. Reply with a text message that is the title, or send /cancel to discard them.',
    late_needs_confirmation: ({ title, sku, link }) =>
      `A photo or video arrived for <b>${escapeTelegramHtml(title)}</b> (${escapeTelegramHtml(sku)}) but was not added automatically, because the product is already approved, listed or closed. You can add it from the product page in the app.${reviewLine(link)}`,
    // R19: no claim of prevention and no automatic cancellation: both orders are kept and the owner decides.
    order_conflict: ({ title, sku, link }) =>
      `More orders arrived for <b>${escapeTelegramHtml(title)}</b> (${escapeTelegramHtml(sku)}) than there were units. Every order is kept and nothing was cancelled or refunded automatically. Please check and handle the extra order yourself.${reviewLine(link)}`,
    // S03: sent when the marketplace CONFIRMED a withdrawal (never on the request). No buyer, no order reference, no marketplace name.
    // S06 (N12): `title` carries the ACCOUNT name here (read at send time), `sku` is unused. No order, buyer or product detail.
    sync_stale: ({ params, title }) =>
      params.syncScope === 'reconcile'
        ? `The listing check for <b>${escapeTelegramHtml(title)}</b> has not succeeded for a while, so differences between this app and the marketplace may go unnoticed. Check the connection in the app.`
        : `Order sync for <b>${escapeTelegramHtml(title)}</b> has not succeeded for a while, so new sales may not be seen and the stock shown may be out of date. Check the connection in the app.`,
    // RPT04: a scheduled report finished. Nothing about its content is sent: the report name, figures and file stay in the app behind the owner's session.
    report_ready: ({ link }) => `A scheduled report is ready. Open the Reports page in the app to download it.${link ? `\nOpen: ${escapeTelegramHtml(link)}` : ''}`,
    listing_withdrawn: ({ title, sku, link }) =>
      `<b>${escapeTelegramHtml(title)}</b> (${escapeTelegramHtml(sku)}) has no stock left to offer, so a listing was withdrawn from a marketplace to avoid a double sale. Other listings are withdrawn the same way; check the product page for each one.${reviewLine(link)}`,
  },
}

/** Renders one notification. Only the validated params fields are used (unknown fields are dropped); the text is bounded to `TELEGRAM_MAX_TEXT`. */
export function renderNotification(kind: NotificationKind, params: NotificationParams, context: RenderContext, locale: NotificationLocale = 'en'): RenderedNotification {
  const parsed = parseNotificationParams(kind, params) // drops every unknown field
  const template = NOTIFICATION_TEMPLATES[locale][kind]
  // An invalid public base URL must not stop the notification: render without the link.
  let link: string | null = null
  // Stryker disable BlockStatement,ConditionalExpression,LogicalOperator: the only other error buildReviewLink can throw is invalid_params for the product id, which parseNotificationParams already validated, so the rethrow is defensive
  try {
    link = parsed.productId ? buildReviewLink(context.baseUrl, parsed.productId) : parsed.exportId ? buildReportsLink(context.baseUrl) : null
  } catch (error) {
    if (!(error instanceof NotificationError) || error.code !== 'invalid_base_url') throw error
  }
  // Stryker restore BlockStatement,ConditionalExpression,LogicalOperator
  // Stryker disable next-line StringLiteral: any non-status placeholder behaves like the empty string
  const status = (PRODUCT_STATUSES as readonly string[]).includes(context.status ?? '') ? (context.status as string) : null
  const text = template({ params: parsed, title: sanitiseTitle(context.title) || '(untitled)', sku: sanitiseTitle(context.sku) || '-', link, status })
  // Titles are capped at 80 characters so templates stay far below the limit; this is a backstop that never cuts inside an HTML tag pair.
  if (text.length > TELEGRAM_MAX_TEXT) throw new NotificationError('invalid_params', 'rendered message exceeds the Telegram text limit')
  return { text, parseMode: 'HTML' }
}
