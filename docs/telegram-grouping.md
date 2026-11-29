# Telegram submission grouping (task C02)

Turns authorised incoming Telegram messages into ONE UNLISTED draft product per submission, without losing, duplicating or merging anything. Code: pure rules in `packages/domain/src/telegram-*.ts`; persistence in `packages/db/src/telegram-submissions.ts`; the timer job handler in `apps/worker/src/tasks/telegram-finalise-submission.ts`. Requirements R01 to R04; flow in `docs/architecture.md` section 8 and `docs/product-design.md` section 5.

## Contracts with the other tasks (not wired yet; the coordinator wires them at integration)

Two no-op hooks in `telegram-submissions.ts` are the ONLY call sites, invoked inside the transaction that changed the data (`setTelegramHooks` wires or spies on them; tests assert the calls):

- `onFilesPending(tx, { workspaceId, submissionId, fileIds, reason })` with `reason` `created` (all file ids of the submission), `session_closed` (all of the session) or `late_attached` (only the newly inserted file ids). **TODO C03:** call `enqueueFileDownloads(tx, workspaceId, submissionId, { onlyFileIds: fileIds })` (C03 owns that function; C02 calls it in the same transaction).
- `onSubmissionEvent(tx, event)` with `created` (+ product id), `needs_title`, `late_needs_confirmation`. **TODO C06:** write the notifications there (dedupe by submission id; `needs_title` can repeat).
- C03 must import `latePartPolicy` from `@marketplace/domain`, not re-implement it. The resolver for files held back as `late_needs_confirmation` is C06 (asks the seller) plus C03 (resets them to `pending` and enqueues the download).
- **C01** must authorise BOTH the chat and `from.id` (private chats only) before calling `recordIncomingMessage`, and persist the raw update and advance the cursor in the same transaction as it.

## PII retention

Captions (`telegram_messages.caption`, `telegram_submissions.caption`), sender ids and chat ids are stored indefinitely; there is no purge or anonymisation job yet (a later task, together with the retention rules of H04). They are never logged and never put in job payloads. Command texts are not stored.

## What is NOT here

- **Ingress and the Telegram API client (C01, blocked on decision #14):** polling or webhook, the allowlist, persisting the raw update before advancing the offset, picking the photo size. `recordIncomingMessage` assumes the caller already authorised the sender and chat and passes plain values (ids, caption, text, file ids).
- **Media (C03):** nothing is downloaded. `telegram_files` rows are placeholders (`download_state = pending`, `product_image_id` null). C03 downloads the files of submissions in `product_created` and creates the product images; it has to enqueue its own download jobs (`finaliseSubmission` returns `fileCount`, `recordIncomingMessage` returns `late_attached`; both are the hook points).
- **Notifications and bot replies (C06):** the functions return outcomes (`needs_title`, `late_needs_confirmation`, `command` results) for C06 to turn into messages. Nothing is sent. No stale-submission cleanup either: a submission that waits for a title waits until the seller answers, `/done` or `/cancel`.
- AI analysis (P2 later tasks), `/search`, `/stats`, editing of already received messages, a reply-to-photo title flow.

## Intake rules

| Message | Result |
| --- | --- |
| Photo(s) with a `media_group_id` | The album's submission, found by (workspace, chat, group); created by the first part to arrive, in any order. Unique index `telegram_submissions_media_group_unique`. |
| Photo without a group | Its own submission (single). Separate photos are never merged silently. |
| Photo while an `/add` session is open in the chat | Joins the session (albums too, unless that album's submission already exists). |
| Text command (`/done`, `/cancel`, `/new`, `/add <SKU>`, `/help`, with or without `@botname`; `/x@otherbot` is ignored) | `/done` and `/cancel` act on the chat's newest `collecting` submission (else the newest `failed` one, for an explicit retry). With nothing open they answer about the chat's newest `product_created` submission if its last message is at most `lateCommandMs` old (default 10 minutes): `already_done` / `cancel_too_late` with the product id (the product is never touched); otherwise `nothing_open`. `/new` ends an open `/add` session. `/add <SKU>`: see below. |
| Plain text | It IS the title of the chat's NEWEST `collecting`, non-session submission, only if that one has no title yet and its last message is at most `titleReplyMs` old (default 30 minutes; one candidate, no search, so an unrelated text can never revive an older submission). Otherwise `ignored`. |
| Malformed update (bad media group id) | `rejected`, nothing written, no exception (a poison update must not block the C01 cursor). |

**Commands are idempotent.** A command that acts on a submission first stores a `telegram_messages` row (caption null; the command text is not kept) bound to that submission, in the same transaction and before the effect, under the same unique keys. A replay of the update, or of the same chat and message id under a new update id, answers `duplicate` and cannot cancel, finalise or open anything again. A command with no target (`nothing_open`, `/help`, unknown SKU) stores nothing and is harmless to repeat.

**`/add <SKU>`** applies the late-image rule at `/add` time: only an UNLISTED, unarchived, unapproved product is accepted; LISTED, SOLD, approved or archived answers `add_needs_confirmation` and opens no session. Session model: the session is a `collecting` submission that already names its product and has no media group; window `sessionMs` (default 5 minutes, refreshed by every photo); it ends at `/done`, `/new` or its window; while open it takes every photo of the chat, albums included. Note `kindOf` (album / single / session) is DERIVED from `media_group_id` and `product_id`, not stored: a future submission kind needs a column, not a new combination of these two.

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
| `product_created`, product UNLISTED, not archived, review not `approved` | recorded, file `pending` under the existing submission (`late_attached`); no second product, no timer; C03 attaches the image |
| `product_created`, product approved, LISTED, SOLD or archived | recorded, file held back (`failed`, `last_error = late_needs_confirmation`), outcome `late_needs_confirmation` for C06 to ask the seller |
| `discarded` | recorded for deduplication only, no file (`ignored_discarded`) |

## Tests

`packages/domain/test/telegram-*.test.ts` (table-driven rules), `packages/db/test/telegram-submissions.test.ts` (real PostgreSQL: duplicates, out-of-order, late, restart, cancel, `/done`, isolation, races, rollback), `apps/worker/test/telegram.test.ts` (the real worker, as the app role).
