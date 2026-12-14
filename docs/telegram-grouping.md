# Telegram submission grouping (task C02)

Turns authorised incoming Telegram messages into ONE UNLISTED draft product per submission, without losing, duplicating or merging anything. Code: pure rules in `packages/domain/src/telegram-*.ts`; persistence in `packages/db/src/telegram-submissions.ts`; the timer job handler in `apps/worker/src/tasks/telegram-finalise-submission.ts`. Requirements R01 to R04; flow in `docs/architecture.md` section 8 and `docs/product-design.md` section 5.

## Contracts with the other tasks (wired by default)

Two hooks in `telegram-submissions.ts` are the ONLY call sites, invoked inside the transaction that changed the data. Their behaviour is the default (`DEFAULT_TELEGRAM_HOOKS`): there is no registration step production could forget. `setTelegramHooks` exists only for tests (spies, failure injection).

- `onFilesPending(tx, { workspaceId, submissionId, fileIds, reason })` with `reason` `created` (all file ids of the submission), `session_closed` (all of the session) or `late_attached` (only the newly inserted file ids). Default: `enqueueFileDownloads(tx, workspaceId, submissionId, { onlyFileIds: fileIds })` (C03): one `media.download_file` job per still-`pending` file, jobKey = the file row id, so a repeat adds none.
- `onSubmissionEvent(tx, event)`, default `enqueueNotification` (C06), deduplicated: `created` writes `product_received` (productId, `photoCount` = the submission's file rows; key `product_received:<productId>`); `needs_title` writes `needs_title` (key `needs_title:<submissionId>`, so it fires once however often the timer runs); `late_needs_confirmation` writes `late_needs_confirmation` keyed by the SUBMISSION (`late_needs_confirmation:<submissionId>`: ONE message per submission however many late parts or held-back files follow, for `late_needs_confirmation` and `product_closed` alike; a later wave after the first message is not announced again). Params are `{ productId, submissionId }`, ids only, never caption or title text. Whether a message is actually sent is decided at send time by the notification settings (suppressed when not configured).
- **Hook failure (decision, owner-confirmable): notifications are best effort, file downloads are fatal.** `onSubmissionEvent` runs in its own savepoint and only a deterministic notification failure (`NotificationStoreError`, `NotificationError`: missing subject, bad params) is swallowed with a fixed logged code, so it can never block product creation or poison an update's intake. Any other error (database outage, bug) rolls the whole transaction back and the job or the Telegram redelivery retries. `onFilesPending` is never wrapped: if the downloads cannot be queued, the product and the intake roll back with them. Tests: `packages/db/test/telegram-wiring.test.ts`.
- Late-arrival rule: ONE source, `latePartPolicy` in `@marketplace/domain`. C03's `attachRefusal` only maps its answer to a code (below); a table-driven test (`packages/db/test/telegram-wiring.test.ts`) pins agreement over status x review x archived x submission state, and that the intake and the attach step write the same code.
- The resolver for files held back as `late_needs_confirmation` (the seller confirms; the file goes back to `pending` and a download is enqueued) is NOT built and is NOT part of C01 (the bot only ingests): it belongs to a later web UI / OPS task (gallery action).
- **C01 (delivered)** authorises BOTH the chat and `from.id` (private chats only, `apps/worker/src/telegram/updates.ts`) before calling `recordIncomingMessage`, and advances the cursor in the same transaction as it (`persistTelegramUpdate`, `packages/db/src/telegram-offset.ts`). The RAW update is never stored: only the mapped values `recordIncomingMessage` already keeps (ids, caption, file ids). See *Telegram ingress (C01)* below.

### File error codes (`telegram_files.last_error`, ONE vocabulary)

Constants: `packages/db/src/telegram-file-errors.ts`. The row is `download_state = failed`; none of these is retryable (`retryTelegramFile` refuses them).

| Code | Meaning | Written by |
| --- | --- | --- |
| `late_needs_confirmation` | The product is approved or LISTED (no longer a draft): the photo is held back and the seller is notified. | intake (late part), or the download job if the product changed while the job waited |
| `product_closed` | The product is archived or sold. | intake or download job, via `heldBackCode` |

Both held-back codes notify through the same function (`notifyHeldBack`, one `late_needs_confirmation` notification per submission). In the download job the failed state and the notification are written in ONE transaction, and a redelivery of an already-failed held-back file writes the notification again if it is missing (the dedup key makes it a no-op otherwise), so the notification cannot be lost. `submission_cancelled` never notifies.
| `submission_cancelled` | The submission was discarded (`/cancel`); a `failed` submission is refused with `product_closed`. | `/cancel`; download job |
| `image_deleted` | The seller deleted the image in the web app; the row is detached and never downloaded again. | `deleteProductImage` |

The download job adds fact codes of its own (`too_large`, `unsupported_type`, `video_unsupported_type`, `video_too_large`, `video_empty`, `retries_exhausted:*`, ...; `docs/storage.md`). `/add <SKU>` refuses a non-draft product at `/add` time (`add_needs_confirmation`). For an allowed session the product can still change before the session closes: its files are then held back with a code above plus a notification, never silently dropped (tested in `apps/worker/test/telegram-e2e.test.ts`).

## PII retention

Captions (`telegram_messages.caption`, `telegram_submissions.caption`), sender ids and chat ids are stored indefinitely; there is no purge or anonymisation job yet (a later task, together with the retention rules of H04). They are never logged and never put in job payloads. Command texts are not stored.

## What is NOT here

- **Webhook mode:** NOT built (`TELEGRAM_MODE=webhook` is refused at start). Long polling is the only ingress. `recordIncomingMessage` still assumes the caller authorised the sender and chat (the C01 poller does).
- **Media (C03):** downloads are enqueued by the default `onFilesPending` hook and run by the worker (`docs/storage.md`, *Media pipeline*); `telegram_files` rows start as `download_state = pending`.
- **Bot replies:** notifications are written by the default hook (above) and sent by the worker (`docs/notifications.md`); replies to commands (`command` results) are sent by the C01 poller as fixed templates (`replies.ts`), best effort. No stale-submission cleanup either: a submission that waits for a title waits until the seller answers, `/done` or `/cancel`.
- AI analysis (P2 later tasks), `/search`, `/stats`, editing of already received messages, a reply-to-photo title flow.

## Telegram ingress (C01)

Code: `apps/worker/src/telegram/` (`api.ts`, `updates.ts`, `poller.ts`, `real-file-client.ts`, `real-sender.ts`, `replies.ts`), persistence `packages/db/src/telegram-offset.ts`. Long polling only.

**Variables (worker only; the web service never receives them).** `TELEGRAM_BOT_TOKEN` (empty = Telegram off), `TELEGRAM_ALLOWED_USER_IDS` (comma-separated numeric user ids up to 16 digits, required with a token), `TELEGRAM_MODE` (`polling`, the default; `webhook` is refused), `TELEGRAM_API_BASE` (default `https://api.telegram.org`; a TEST AID: honoured only when `NODE_ENV` is not `production` or `TELEGRAM_ALLOW_TEST_API_BASE=1`, and a non-loopback override needs that flag in every environment because it would receive the token; the worker refuses to start otherwise, `prod-preflight` refuses it, compose does not pass the flag). Config errors name the variable and never echo a value.

**Authorisation (`classifyUpdate`, pure, table-tested).** Only `message` updates (`allowed_updates: ["message"]`); chat type `private`; `from` present and not a bot; `chat.id` equals `from.id` and is in the allowlist; DIRECT messages only (any `forward_*` field is refused: documented decision, relax it later if the owner forwards product photos). Content: the LARGEST photo size, a document with mime `image/jpeg|png|webp` (other documents dropped as `unsupported_document`), a VIDEO (task C09: a `video` message, or a document with mime `video/mp4|quicktime|webm`; see *Video* below), or text (`/done /end /cancel /new /add /help` and plain text). edited_message, channel_post and every other update type are ignored. A dropped update gets NO reply (no oracle) and is counted and logged as a fixed code (`unauthorized`, `not_private`, `bot_sender`, `forwarded`, ...; at most one line per code per minute), never ids, names or text.

**Persist before acknowledge.** Each update runs in one transaction: advisory lock (`ADVISORY_LOCKS.telegramPoller`), read the offset (settings key `telegram.offset` `{ next, botId, lastAcceptedAt }`; a row of another bot id is ignored), skip a stale update (counted, fixed log code `stale_update`), `recordIncomingMessage` (or nothing for a drop), append to the skipped ring when due, write `next = update_id + 1`. Any error rolls everything back and Telegram redelivers (intake is idempotent: replays are `duplicate`). The offset sent to Telegram is always read from the database. Replies are sent only after the commit, after the batch. Policy drops, `ignored` and `rejected` advance the offset like any other, so a poison update cannot block the queue. An update that fails with a clearly deterministic error (SQLSTATE 22 or 23) is skipped after 3 tries; ANY other failure (including no SQLSTATE) is transient: backoff escalates 1 s to 60 s (the counter survives successful getUpdates calls) and the update is skipped only after 1 hour of failing. **Update-id restart:** if the stored offset is older than 5 days, getUpdates is called WITHOUT an offset; if every returned id is below the stored `next`, the offset is reset to the first returned id (`telegram_offset_reset`).

**Visibility, no silent loss.** (1) Ring row `telegram.skipped`: the last 20 `{ updateId, code, at }` (no personal data), written in the same transaction, for an AUTHORISED sender's update that was skipped after errors, `rejected` by the intake, or dropped as forwarded / unsupported_document / unsupported_content, and for an oversized single answer (`response_too_large`). (2) Status row `telegram.status` (`state` running | backoff | stopped | unauthorized, `lastPollAt`, `lastErrorCode`, counters and `allowlist`, the COUNT of allowed sender ids (OPS02 shows it); no ids, tokens or text), published on a state change and at most once a minute. (3) The owner (never a stranger) gets ONE fixed best-effort notice per chat per minute for those cases (for a HEIC document: send it as a photo, or as a JPEG/PNG/WebP file). Keys `telegram.offset`, `telegram.skipped`, `telegram.status` are INTERNAL: OPS01/OPS02 must hide `telegram.*` from generic settings listings.

**Failure handling.** 401: polling continues with a 5 to 15 minute jittered pause, one `ALERT` line per unauthorized period, state `unauthorized` published, it recovers by itself once the token is fixed. 409 (another getUpdates consumer or a webhook): fixed log code, first delay about 10 s doubling to 2 min; after 5 consecutive conflicts the log hints at `deleteWebhook`. Runbook: call `https://api.telegram.org/bot<token>/deleteWebhook` once (by hand, never from the worker) or stop the other consumer; a worker restart can show a 409 for about 25 s (the old long poll). 429: waits `retry_after`. 5xx, network, timeout, bad envelope: exponential backoff with equal jitter, 1 s to 60 s. An oversized getUpdates answer (over 4 MiB, e.g. a batch of long non-ASCII texts) halves the page size (default 20, down to 1) and retries the same offset, restoring it after successes; a single update still over the cap is skipped (the stored offset stands in for its unreadable id) with a ring record. No workspace yet: nothing is fetched (Telegram keeps unacknowledged updates only 24 hours, so an owner who sets the app up later loses earlier messages). A non-empty batch that makes no progress, or an instant empty answer, is followed by a pause. Shutdown aborts the in-flight request and any sleep.

**Replies.** Command results get fixed templates (`replies.ts`; no user text echoed), sent after the commit and after the batch, at most 5 per batch, about 1 per second per chat, honouring a 429's `retry_after` (one retry, at most 30 s); best effort (a failed reply is one fixed log line and never fails ingestion). Duplicates, accepted photos, titles and `finalisation_requested` are silent (the C06 `product_received` notification follows). A crash between the commit and the reply loses that reply (the replayed update is a duplicate and silent).

**Files and sends.** `real-file-client.ts` implements the whole MUST list of `file-client.ts` (`docs/storage.md`); `real-sender.ts` implements the sender contract of `docs/notifications.md`. A 401/403 from a file call is the permanent, alert-worthy `unauthorized` (one log line per process).

**`notifications.telegram` seeding.** When the poller accepts its first message, the key is created as `{ "enabled": true, "chatId": "<chat id>" }` only if it does not exist (never overwritten, including an owner's `enabled: false`). The chat id is that of the first ACCEPTED message (a private chat id equals the sender id), written in the same transaction as that message so it exists before any job the message enqueues (fix from the first live run: seeding from the first allowlist entry could differ from the chat that actually wrote to the bot and gave `forbidden`). Nothing is seeded by polling alone or by a dropped update. Notifications go ONLY to that chat. The owner who writes to the bot has already started it, so Start is only needed if `notifications.telegram` targets a chat that never wrote to the bot; otherwise Telegram answers `403`/`chat not found` and the notification fails permanently (it can be resent).

**Photo quality.** Telegram compresses photos sent as photos; HEIC is not accepted as a document. Full resolution only through a document that is JPEG, PNG or WebP.

**Owner acceptance run (live; not part of the automated tests).** Set the three variables in `infrastructure/docker/stack.env`, `pnpm stack:up`, sign in at `/sign-in` (the first person Clerk lets in becomes the owner), press Start on the bot, send a captioned photo: expect a draft product, a derived image and a "product received" message.

## Intake rules

| Message | Result |
| --- | --- |
| Photo(s) with a `media_group_id` | The album's submission, found by (workspace, chat, group); created by the first part to arrive, in any order. Unique index `telegram_submissions_media_group_unique`. |
| Photo without a group | Its own submission (single). Separate photos are never merged silently. |
| Photo while an `/add` or `/new` session is open in the chat | Joins the session (albums too, unless that album's submission already exists). |
| Text command (`/done`, `/end`, `/cancel`, `/new`, `/add <SKU>`, `/help`, with or without `@botname`; `/x@otherbot` is ignored) | `/done` (alias `/end`) and `/cancel` act on the chat's newest `collecting` submission (else the newest `failed` one, for an explicit retry). With nothing open they answer about the chat's newest `product_created` submission if its last message is at most `lateCommandMs` old (default 10 minutes): `already_done` / `cancel_too_late` with the product id (the product is never touched); otherwise `nothing_open`. `/new [title]` opens a capture session (see *Capture sessions*) after finalising what is open. `/add <SKU>`: see below. |
| Plain text | It IS the title of the chat's NEWEST `collecting`, non-session submission, only if that one has no title yet and its last message is at most `titleReplyMs` old (default 30 minutes; one candidate, no search, so an unrelated text can never revive an older submission). Otherwise `ignored`. |
| Malformed update (bad media group id) | `rejected`, nothing written, no exception (a poison update must not block the C01 cursor). |

**Commands are idempotent.** A command that acts on a submission first stores a `telegram_messages` row (caption null; the command text is not kept) bound to that submission, in the same transaction and before the effect, under the same unique keys. A replay of the update, or of the same chat and message id under a new update id, answers `duplicate` and cannot cancel, finalise or open anything again. A command with no target (`nothing_open`, `/help`, unknown SKU) stores nothing and is harmless to repeat.

**`/add <SKU>`** applies the late-image rule at `/add` time: only an UNLISTED, unarchived, unapproved product is accepted; LISTED, SOLD, approved or archived answers `add_needs_confirmation` and opens no session. Session model: the session is a `collecting` submission that already names its product and has no media group; window `sessionMs` (default 5 minutes, refreshed by every photo); it ends at `/done`, `/end` or its window (`/new` finalises it and opens a capture session); while open it takes every photo of the chat, albums included. Note `kindOf` (album / single / session) is DERIVED from `media_group_id` and `product_id`, not stored: a future submission kind needs a column, not a new combination of these two.

Caption of a submission = the first non-blank caption by Telegram message id (not arrival order). Parser (`parseCaption`): first non-empty line is the title unless it is a recognised `Key: value` line; keys Price, Cost, Condition, Location, Notes and (our addition) Quantity/Qty; unknown lines, repeated keys and unusable values are kept as notes; control and bidi characters removed, NFC, lengths capped (title 200, notes 2000, condition and location 100) on user-perceived characters. Amounts and currency codes are handed over as text; the repository turns them into money in the sender's currency (if supported) or the workspace default (else EUR). An unusable amount is kept in the notes, never dropped and never a failure.

## Idempotency keys

- **Messages:** unique `(workspace, update_id)` AND `(workspace, chat_id, message_id)` (`telegram_messages`). An explicit lookup first (the guard), the unique keys as backstop. One chat's intake is serialised by a transaction advisory lock (`ADVISORY_LOCKS.telegramChat`), so concurrent redeliveries cannot interleave. A duplicate changes no row, moves no timer and enqueues nothing.
- **Files:** unique `(message_id, file_id)`.
- **Finalisation:** `telegram_submissions.finalisation_key` unique per workspace: `tg:album:<chat>:<group>` for an album (derived from its identity), `tg:submission:<id>` otherwise. The product is created in the same transaction that moves the submission to `product_created`, under `SELECT ... FOR UPDATE` on the submission row and a re-check of its state; all updates are also guarded by `version`.
- **Timer job:** task `telegram.finalise_submission`, payload `{ workspaceId, submissionId }` (ids only, never caption or chat id), `jobKey` = the submission id (`replace`), `queueName` = `tg:` + 16 hex of a hash of workspace and chat (one chat's jobs run one at a time). The hash only keeps the raw chat id out of Graphile's tables; a chat id is a small number, so the hash is pseudonymous, NOT private.

## State machine (`SUBMISSION_STATES`, `transitionSubmission`)

```
collecting --finalise_requested--> finalised --product_created--> product_created   (terminal)
collecting --cancel--> discarded                                                    (terminal)
finalised  --finalise_failed--> failed --finalise_requested--> finalised            (only an explicit /done retries)
failed     --cancel--> discarded
```

`finalised` is entered and left inside the one finalising transaction and is never stored alone (recovered like `collecting` if it ever is). `failed` is a deterministic product-creation error (`ProductError`): the create runs in its own savepoint (nothing it wrote survives, not even the SKU counter), the state goes `finalise_requested` then `finalise_failed`, `quiet_until` is cleared, and the job SUCCEEDS with outcome `failed` (the handler does not throw; C06 reports it). `/done` retries it, `/cancel` discards it, a late photo on it is recorded without a timer. A database outage throws instead and the job retries.

## Timer rules

- `quiet_until` (persisted) = `max(existing, received_at + window)`; our receive time, not Telegram's message date. An older or out-of-order part can extend the wait, never shorten it. Window: setting `telegram.capture` `{ "quietMs": 4000, "sessionMs": 300000, "titleReplyMs": 1800000, "lateCommandMs": 600000 }` (defaults shown; limits 1 s to 10 min, 5 s to 30 min, 10 s to 24 h, 10 s to 24 h; malformed values fall back). Albums and singles use `quietMs`, `/add` sessions `sessionMs`.
- Every part of a `collecting` submission enqueues the job in the same transaction with `run_at = quiet_until` and the same key, so the pending job is replaced (debounce). A job that is already running is not stopped (Graphile): the handler re-checks, and an early or stale run re-arms the timer instead of finalising (`rescheduled`).
- `/done` sets `quiet_until = now` and replaces the job with one due now (same code path). `/cancel` discards the submission, removes the pending job (`cancelJobByKey`, ledger `cancelled`) and marks its pending files `failed` with `last_error = submission_cancelled`.
- No title: the product is NOT created (`needs_title`, no timer, stays `collecting`); a plain text reply or a later captioned part supplies it and re-arms the timer; `/done` retries.
- Title TTL: a plain text is a title only within `titleReplyMs` of the submission's last message (default 30 minutes).
- Restart: nothing is held in memory. The job and `quiet_until` are in PostgreSQL; an overdue job simply runs when the worker starts.

## Finalisation result

Product: `createProduct` with actor `worker`, source `telegram`, status UNLISTED, review `draft`; `original_title` = parsed title (`title` stays null, the UI falls back to it); stock 1 unless `Quantity:` says otherwise (through the inventory ledger, `initial_stock`); notes and unusable amounts in `attributes.notes`. An `/add` session creates no product: it closes (`product_created`, `product_id` = the target) or, with no photo, is discarded.

## Late arrival (conservative policy, `latePartPolicy`)

| Submission state | Part is |
| --- | --- |
| `collecting`, `failed`, `finalised` | recorded; timer re-armed only when `collecting` |
| `product_created`, product UNLISTED, not archived, review not `approved` | recorded, file `pending` under the existing submission (`late_attached`); no second product, no timer; the download job attaches the image |
| `product_created`, product approved, LISTED, SOLD or archived | recorded, file held back (`failed`, `last_error = late_needs_confirmation`), outcome `late_needs_confirmation`, notification enqueued; code `product_closed` instead when the product is archived or sold |
| `discarded` | recorded for deduplication only, no file (`ignored_discarded`) |

## Tests

`packages/domain/test/telegram-*.test.ts` (table-driven rules), `packages/db/test/telegram-submissions.test.ts` (real PostgreSQL: duplicates, out-of-order, late, restart, cancel, `/done`, isolation, races, rollback), `apps/worker/test/telegram.test.ts` (the real worker, as the app role).

## Capture sessions (C07, built)

Owner request from the first live run: photos taken one by one must go to ONE new product. Today a lone photo finalises after the quiet window, so each shot becomes its own product; only an album or `/add <SKU>` groups photos.

**`/new [title]`** opens a capture session for a NEW product (built in C07: `recordIncomingMessage`, `finaliseSubmission` in `packages/db/src/telegram-submissions.ts`, tests `packages/db/test/telegram-capture-session.test.ts` and the e2e in `apps/worker/test/telegram-ingress-e2e.test.ts`). It reuses the `/add` session machinery: a `collecting` submission with no product yet and no media group, which takes every photo and album of the chat while open.

| Event | Effect |
|---|---|
| `/new Brass candle holder` | Opens the session with that title (the parsed title rules apply: first line title, `Key: value` lines). Reply: session open, how to finish. Every `collecting` submission of the chat (session, album or lone photo) is finalised first, as `/done` would; the new session is a fresh submission, also when `/new` is sent twice. Only the title lines of the text are kept (stored as the caption of the command's own message row, so it is the lowest message id and wins over later photo captions); text with no usable title is dropped. |
| `/new` without text | Opens the session; the title comes from the first captioned photo or a plain-text reply. |
| Photo or album | Joins the session, refreshes `sessionMs` (default 5 minutes; no per-photo product, no 4 s timer). No per-photo reply (one fixed template at open and one at close). |
| `/done` or `/end` | Creates the product now with every photo so far (needs a title, else `needs_title`; `/done` retries after a title reply). `/end` is an alias, for both session kinds. A session with no photo is discarded (never an empty product). |
| `/cancel` | Discards the session and marks its pending files `failed` (`submission_cancelled`). |
| Window lapses | Finalises like `/done` (a plain-text title reply re-arms the SESSION window). Never discards a session that has photos: a draft product is recoverable, lost photos are not. With no title it stays `needs_title`. |
| Photo after close | Existing late-photo rules (`latePartPolicy`); `/add <SKU>` reopens a session on the product. |

Rules that changed from C02: `/new` starts a session (it used to end an `/add` session; it now finalises it first); ending an `/add` session is `/done` or `/end` (`/cancel` discards). `kindOf` stays derived (`submissionKindOf`, `@marketplace/domain`, table-tested): a media group is an album, a `product_id` an `/add` session, and, because a `/new` session has neither, a `finalisation_key` set at open (`tg:submission:<id>`, the same value finalisation writes anyway) marks a capture session as distinct from a lone photo, which only gets its key at finalisation. No column, no migration; the persisted completion timer is unchanged. Fixed replies: open (how to finish; no echo of the title) and the `/help` text; the close reply is the existing `product_received` notification. A lone photo with no open session keeps today's behaviour (4 s quiet window, one product). Web uploads already take many images per product (I05).

Acceptance: several single photos after `/new <title>` then `/done` give one UNLISTED product with every image; the same without `/done` finalises when the window lapses; `/new` twice gives two products; restart mid-session keeps the session; duplicate and out-of-order updates are idempotent; no caption, title or chat id is logged.

## Video (task C09, decision #98)

Photos and videos are the same kind of "part" everywhere: albums (`media_group_id`), `/new` and `/add` sessions, lone messages with the 4 s window, late arrival, the 24-per-product cap and retries behave identically; `telegram_files.media_kind` records which one a row is. Details of storage, caps and serving: `docs/storage.md`, *Video*.

- Accepted by `classifyUpdate`: a `video` message (when Telegram names a type it must be `video/mp4`, `video/quicktime` or `video/webm`, else the owner gets the fixed `unsupported_video` notice; an absent type is allowed, the bytes decide later) and a document with one of those mime types. Refused (fixed `unsupported_content` notice): `video_note` (round videos) and `animation` (GIF-like clips; Telegram sends them with an mp4 `document` too, so `animation` is checked first and is never accepted through the document). Other video documents (`video/x-msvideo`, mkv) are `unsupported_document`.
- Cap: Telegram lets a bot download at most 20 MB, so a declared size over 20 MiB is refused AT INTAKE (`video_too_large`): the owner gets the fixed reply "That video is larger than 20 MB ... send a shorter or smaller video, or add it from the web app", the update is acknowledged and ring-logged with the fixed code, and nothing is stored (so a caption on that message is not used; resend with a smaller video). A video whose size is not declared, or lies, is cut off by the download at the cap and the file row fails `too_large` (no reply is sent for that case: file failures never produce one yet; the file is visible as failed). A file whose bytes are not an mp4, mov or webm fails `video_unsupported_type`.
- Photo counts: `telegramPhotoCounts` counts media files (the name is historical); a downloaded video is `downloaded` and `imagesReady`, never `imagesPending`. `product_received` carries `photoCount` and `videoCount` (counts of file rows by kind at finalisation, the zero part omitted); the key is unchanged (see `docs/notifications.md`).
- Tests: `apps/worker/test/telegram-updates.test.ts`, `media-video.test.ts`, `telegram-video-e2e.test.ts` (real worker, fake Bot API with `FakeBotApi.videoMessage` / `addVideo`, made-up token, synthetic videos of a few hundred bytes with valid signatures).
