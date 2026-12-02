# Notifications (task C06)

Telegram notifications are templated, deduplicated, persisted and sent by the worker. C06 builds the domain, the persistence and the worker task; the real Telegram HTTP client is C01 (delivered: `apps/worker/src/telegram/real-sender.ts`).

## Where things live

| Part | Location |
|---|---|
| Kinds, params validation, dedup key, review link, templates, escaping (pure) | `packages/domain/src/notifications.ts` |
| `enqueueNotification`, delivery state functions, settings read | `packages/db/src/notifications.ts` |
| Table `notifications` (reused; migration `0009_notifications` adds `params`, `external_message_id`, `last_error`, `claimed_at` (send lease) and the unique dedup index) | `packages/db/src/schema/operations.ts` |
| Task `notifications.send` (catalogue entry) | `packages/db/src/jobs/catalogue.ts` |
| Handler and `NotificationSender` interface | `apps/worker/src/notifications/` |

## Kinds and messages

`product_received`, `ai_ready`, `ai_failed`, `needs_title`, `late_needs_confirmation`, `order_conflict` (task S02; `listing_withdrawn`, task S03; English only; the template table is `locale -> kind -> function`, ready for i18n). Messages use Telegram HTML parse mode: only `&`, `<`, `>` are escaped, and the templates add only `<b>` around the title. MarkdownV2 was rejected: it needs about 18 characters escaped and one miss makes Telegram refuse the message. Titles and SKUs are one line, at most 80 characters, control and bidi characters removed, token-like runs (bot-token shape including `bot<token>` and `/bot<token>/method` forms, 32+ opaque characters) replaced by an ellipsis, and URL-looking text defanged (`://` dropped, a zero-width space after `word.` before a letter and after `@`) so a pasted `evil.example/login` cannot autolink. The "Status:" part of `product_received` shows the product's CURRENT status at send time. Text is far below Telegram's 4096 limit (`TELEGRAM_MAX_TEXT` = 4000 as a backstop).

The review link is `<APP_URL>/products/<productId>`. It carries no token: opening it needs the owner's browser session. `APP_URL` must be http(s) without credentials, query or fragment. `APP_URL` is validated ONCE at worker start (max 200 characters, a scrubbed warning that never quotes the value, treated as unset when bad); at send time an invalid value renders the message WITHOUT the link instead of failing. Without it the message is sent without the link. It is passed to the WORKER only: `APP_URL: ${APP_URL:-${BETTER_AUTH_URL:-}}` in `compose.yaml` (the value falls back to `BETTER_AUTH_URL`; only the value, the worker still gets no auth variable names) (also used by `compose.prod.yaml`, which does not override it), set in `infrastructure/docker/stack.env` (`stack.env.example` has `APP_URL=http://127.0.0.1:8088`; production: the public https origin). `scripts/prod-preflight.sh` refuses a set `APP_URL` that is not https and warns when it is empty. It is not an auth variable (`scripts/check-compose.sh` requires it on the worker and still refuses auth variables there).

Privacy: a notification row holds ids and counts only. The product title and SKU are read at send time; no buyer data, no chat id, no rendered text is stored. Only validated params fields are ever rendered, so an unexpected param (for example a token) cannot reach a message.

## Deduplication

One logical event has one key, unique per workspace and channel (`notifications_dedup_unique`):

| Kind | Dedup key |
|---|---|
| `product_received` | `product_received:<productId>` (the media counts are not part of the key: a late photo or video does not send a second "received") |
| `ai_ready` | `ai_ready:<productId>:<revision>` |
| `ai_failed` | `ai_failed:<productId>:<revision>` |
| `needs_title` | `needs_title:<submissionId>` (the title-less timer can fire repeatedly; ONE notification per submission) |
| `late_needs_confirmation` | `late_needs_confirmation:<submissionId>` (ONE per submission for all late parts and held-back files, `late_needs_confirmation` and `product_closed` alike) |

`order_conflict` (S02) is `order_conflict:<orderLineId>`, params `{ productId, orderLineId }`: one per conflicting order line (R19), severity `critical` so its send job has `critical` priority; the message shows the product title and SKU read at send time and says every order is kept and nothing was cancelled or refunded automatically (no claim of prevention). Producer: `commitSale` (`docs/data-model.md`, *Sale transaction*).

`needs_title` params are `{ submissionId }` and the message names nothing from the submission (no caption text, no title; the seller knows what they sent): "Your photos or videos arrived but there is no title yet. Reply with a text message that is the title, or send /cancel to discard them." `late_needs_confirmation` params are `{ productId, submissionId }`; the message shows the product title and SKU read at send time and says the photo or video was not added automatically because the product is already approved, listed or closed, and that it can be added from the product page in the app (no resolver in Telegram exists, so none is promised). Only ids are stored.

`revision` is an opaque label from the producer (C04: the analysis or input-hash id), so a regeneration notifies again and a redelivery does not. `enqueueNotification(tx, ...)` inserts the row with `ON CONFLICT DO NOTHING`; on conflict it returns the existing row (`created: false`) and queues nothing. Otherwise it calls `enqueueJob` in the same transaction with `jobKey` = dedup key (stored as `notifications.send:<dedup key>`). A rollback leaves no row, no job and no ledger row. The product must belong to the workspace.

## Delivery states

```
pending -> sent         message id recorded (the sent-state guard)
pending -> suppressed   owner setting off, or no recipient; reason in last_error
pending -> failed       non-retryable error, or the last retry failed; scrubbed reason in last_error
pending -> pending      transient error: attempts + 1, last_error set, queue retries with backoff
```

All transitions are conditional on `delivery_state = 'pending'`, so a terminal row never changes. `notifications.send` has up to 6 attempts (Graphile backoff `exp(attempts)` seconds). A redelivered job after a successful send finds `sent` and does nothing.

Exclusive claim: an attempt stamps `claimed_at` (a 2 minute lease, `CLAIM_LEASE_MS`); a second concurrent claim is refused (the handler then retries later, never sends). A transient failure clears the lease. Once the sender has returned, the row is NEVER marked `failed`: only the write of the message id is retried (3 tries); if it still fails the job is retried and the lease keeps a redelivery from sending again. Residual window (at-least-once): a crash after Telegram accepted the message and before the `sent` write sends it again once the lease expires (Telegram has no idempotency key). Permanent problems (invalid params, unknown kind, product missing) are `NonRetryableError`: failed in one attempt, no send. No send happens after the worker's abort signal.

Revivable states: `pending` is repaired by `reconcilePendingNotifications(db)` (pending rows with no queued/running job and no live lease get a new job under a `:rec<millis>` key suffix); `failed` and `suppressed` are revived ONLY by `resendNotification(tx, workspaceId, id)` (pending again, attempts and error cleared, new job under a `:resend<millis>` suffix; `sent` and `pending` rows are left alone). A repeat `enqueueNotification` of the same event after `failed` or `suppressed` still returns `created: false` and does not revive. The Automation centre (OPS01, tab Alerts) calls `resendNotification` per row (audited, owner triggered) and `reconcilePendingNotifications` as the repair "Restart stuck alerts"; a scheduled repair is not built.

## Settings

Settings key `notifications.telegram`, value `{ "enabled": true, "chatId": "<numeric chat id>" }`. Missing, disabled or malformed means suppressed (never a guess). Evaluated at send time, so a change applies to queued notifications. No quiet hours (no document requires them). The setting is written by the Settings screen (OPS02, `saveNotificationSettings`: validated, audited without the id, shown masked as `•••123`; the verification message through the bot is NOT built) or seeded by the C01 poller from the chat of the first accepted message when the key does not exist (not from the first allowlist entry). Trust note (L5): whoever writes `notifications.telegram` chooses where owner data is sent, so the writer must be a `requireAuth` server function applying the same chat-id validation (`^-?\d{1,20}$`), ideally verified through the bot (a confirmation message the owner answers) before it is enabled.

## Sender contract (implemented by C01 in `real-sender.ts`)

`NotificationSender.send(chatId, text, { parseMode }) -> { messageId }`. Throw `NonRetryableError` for final failures (bot blocked, chat not found, message rejected); any other error retries. The bot token (decision #14) belongs to the sender only. Throw `NotificationDeferredError` when nothing can be sent for now. Until C01, the registry uses `unconfiguredSender`, which defers: the row stays `pending` (attempt not counted, `last_error` = `deferred: ...`) and a follow-up job is queued one hour out under the same jobKey, so events before C01 are not lost. The message id may be a number or a string; it is stored as text, truncated to 64 characters. A leaked token in an error message is scrubbed (a bot-token pattern was added to `scrubText`) and the chat id is removed literally before anything is stored, thrown or logged. Chat ids and titles are never logged.

## Not done

- Delivered by C01: the real sender (sendMessage, HTML, link preview disabled, 4096-character limit; 400 and 403 are `NonRetryableError`, 429 is `NotificationDeferredError` with `retry_after`, 401 retries and alerts once, 5xx/network retry) is wired by `buildHandlers(sender)` when a bot token is configured. `notifications.telegram` is seeded by the poller from the first accepted message's chat (`docs/telegram-grouping.md`).
- Producers: `product_received`, `needs_title` and `late_needs_confirmation` are written by the default hooks of C02 (`DEFAULT_TELEGRAM_HOOKS`, same transaction as the change; the download job also writes it, through the same `notifyHeldBack`, when a product stops being a draft before the file attaches). C04 produces `ai_ready` (in the transaction that stores a succeeded generation) and `ai_failed` (after a FINAL failure only), `revision` = the generation row id, best effort in a savepoint (`apps/worker/src/ai/generate.ts`). When notifications are not configured the row is still written and suppressed at send time.
- Other R29 kinds (publish result, sale/delist, critical failure, backup failures): their tasks. Add a kind to `NOTIFICATION_KINDS`, a template per locale and a dedup rule. Critical alerting and the external heartbeat are OPS/H.
- The notification bell (in-app channel, `read_at`) and a settings UI.

## Photos and videos in the wording (task C09)

`product_received` params are `{ productId, photoCount, videoCount? }` (`videoCount` is omitted when zero, so older rows and photo-only products are unchanged; both are integers 0 to 1000, counted from the submission's file rows by `media_kind` when the product is created). The text names what arrived: "3 photos", "2 videos", "2 photos and 1 video" (a zero part is left out; photo-only text is unchanged). `needs_title` and `late_needs_confirmation` do not know the kind (ids only), so they say "photos or videos" and "A photo or video". Tests: `packages/domain/test/notifications.test.ts`, `apps/worker/test/telegram-video-e2e.test.ts`.

`listing_withdrawn` (S03) is `listing_withdrawn:<productId>:<batchId>`, params `{ productId, batchId }` (the batch is the order line id for a sale), severity `warning`: one per product and delist batch, written in the settlement transaction of a CONFIRMED withdrawal caused by a shortage (never for an owner's own delist, never on the request). It names no marketplace, buyer or order.

## Stale sync alert (task S06, requirement N12)

`sync_stale` (severity `critical`, so its send job is `critical`): params `{ accountId, syncScope: 'orders' | 'reconcile', revision }` where `revision` is the stale EPISODE label `<scope>-<epoch seconds of the last success>`; dedup key `sync_stale:<accountId>:<episode>`: ONE per account and episode (a repeat creates nothing, a new outage after a success is a new episode). The subject is a marketplace account, not a product: `enqueueNotification` checks the account belongs to the workspace and stores `entity_type = marketplace_account`; the row holds ids and the label only. The account's display name is read at send time (like a title), sanitised and escaped; the text says the order sync (or the listing check) has not succeeded for a while, that new sales may not be seen and the stock shown may be out of date, and to check the connection in the app. No order, buyer, product or link. Producer: `alertStaleSync` (`apps/worker/src/reliability/stale-sync.ts`), called by `orders.schedule`; a provider rate limit or outage is never alerted. Recovery sends nothing (the banner reason clears by itself). Details: `docs/worker.md`, *Reliability*.


## `report_ready` (task RPT04)

Severity `info`; params `{ exportId }` only; dedup key `report_ready:<exportId>` (ONE per generated scheduled export). The subject is a report export: `enqueueNotification` checks it belongs to the workspace and stores `entity_type = report_export`. Queued in the same transaction that marks a SCHEDULED run's export `ready` (`markReportExportReady`); a manual run or a plain export sends nothing, and a failed generation sends no ready message (the failure stays in the saved report's history and in the automation centre). The text says a scheduled report is ready and gives `Open: <APP_URL>/reports`; it never carries the report name, a figure, a title or the file. The worker checks the export exists in the workspace at send time (`export not found` is permanent). Producer: `apps/worker/src/tasks/exports.ts` via `packages/db/src/report-exports.ts`.
