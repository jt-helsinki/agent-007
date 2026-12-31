# Troubleshooting

Each table is symptom, likely cause, what to check, and the fix. The wording of banners and reasons is the app's own (`apps/web/src/server/operations.core.ts`, `apps/web/src/lib/automation-messages.ts`, `apps/web/src/lib/accounts.ts`). The app shows fixed **codes** and sentences only: never a payload, a title, a token or provider text, so a code is what you search for here. Where a cause is a likely explanation rather than something reproduced, it says so.

## Where to look, in order

1. The banner at the top of every screen (it links to Settings).
2. **Settings > Status**: worker, Telegram, backup, recovery.
3. **Automation > Status** (attention items, rate limits, sync per account), **Tasks** (history with reasons and retry) and **Alerts** (delivery of notifications, failed photos).
4. `GET http://127.0.0.1:8088/api/health` (ok or 503), then the service logs:

```bash
docker compose --env-file infrastructure/docker/stack.env -f compose.yaml -f compose.dev.yaml ps
docker compose --env-file infrastructure/docker/stack.env -f compose.yaml -f compose.dev.yaml logs --tail 100 worker
```

## What you can do from the Automation screen

Everything is audited and idempotent; nothing contacts a marketplace or Telegram.

| Where | Action | When it is offered |
|---|---|---|
| Tasks > a task | **Retry** | Only a task that is `failed` because it ran out of attempts (Graphile still holds its input). The attempt counter starts again. |
| Alerts > an alert | **Send again** | A notification that is "Not sent" (failed) or "Held back" (suppressed). A sent or pending one is left alone. |
| Alerts > a photo or video | **Try again** | A failed Telegram file whose reason is a transient class: `network`, `timeout`, `rate_limited`, `server_error`, `internal`, `retries_exhausted:*`, `storage_*`. Decisions and facts are not retryable. |
| Status > repairs | **Check the job record** | Compares the task record with the queue and fixes differences. Never starts a task again. |
| Status > repairs | **Restart stuck photo work** | Gives a new task to photos and files waiting with no task behind them. Safe to repeat. |
| Status > repairs | **Restart stuck alerts** | Gives a new send task to alerts that are waiting with no task behind them. Safe to repeat. |

Not available: cancelling a task, changing priority or schedule, re-queuing a task that is gone from the queue (start it again from the screen that created it), triggering a backup or restore, editing the Telegram token or allowlist (environment only).

### Why a retry is refused

| Reason shown | Meaning | What to do |
|---|---|---|
| This task is no longer recorded (`not_found`) | Another workspace or a deleted record. | Refresh. |
| It is not failed (`not_failed`) | It is already retrying or done. | Wait. |
| This kind of task cannot be retried from here (`unknown_task`) | The worker does not register it. | See the worker log. |
| The task is gone from the queue and its input was not kept (`no_queue_job`) | A permanently failed task is deleted from the queue. | Start it again from the feature that made it, or run "Check the job record". |
| A worker is running it right now (`job_busy`) | | Wait. |
| The change it carried is already closed (`intent_not_open`) | The marketplace change was settled. | Start a new change from the listing if you still want it. |
| The marketplace change it carried has an outcome that is not confirmed (`intent_uncertain`) | Read the remote first; never repeat blindly. | Wait for the check; verify the listing on the marketplace. |

## Start-up and stack

| Symptom | Likely cause | Check | Fix |
|---|---|---|---|
| `pnpm stack:up` stops with "refusing: ... is not git-ignored" | `stack.env` path is not ignored | `git check-ignore infrastructure/docker/stack.env` | Run from the repository root of a normal checkout; the file must stay git-ignored. |
| `openssl is required...` | `openssl` missing on the host | `command -v openssl` | Install it. |
| Stack does not start; `migrate` exited | A migration or the role step failed; or `APP_DB_PASSWORD` is empty ("migrate refuses to run without it") | `docker compose ... logs migrate` | Fix the cause. Run `pnpm stack:init` so the empty secret is generated. Do not edit applied migrations. |
| Browser shows 421 | You opened `localhost` or an IP other than `127.0.0.1` | The address bar | Use exactly `http://127.0.0.1:8088` (or your `PROXY_PORT`). |
| State-changing requests refused (403) | `APP_URL` is not the origin you opened | `APP_URL` in `stack.env` | Make it `http://127.0.0.1:<PROXY_PORT>`, then `pnpm stack:up`. |
| Every web request fails or the sign-in page is blank | `CLERK_SECRET_KEY` or `VITE_CLERK_PUBLISHABLE_KEY` missing; the publishable key is read at BUILD time, so it must be set before the image is built | `docker compose ... logs web`; the keys in `stack.env` (names only) | Set both from the Clerk dashboard, then `pnpm stack:up` (rebuilds the image). |
| Web: "APP_URL must be https in production" | `NODE_ENV=production` with an http, non-loopback origin | | Use https, or loopback only. |
| Worker exits at start with a `ConfigError` | A variable is malformed: `TELEGRAM_BOT_TOKEN` shape, `TELEGRAM_ALLOWED_USER_IDS` missing with a token, `TELEGRAM_MODE=webhook` (not built), `TELEGRAM_API_BASE` set in production, `MARKETPLACE_CREDENTIAL_KEYS` malformed, an integer variable out of range | `docker compose ... logs worker` (the message names the variable, never the value) | Fix it in `stack.env`, `pnpm stack:up`. |
| Worker exits 1 and restarts repeatedly | A second worker holds the single-instance database lock (waits 45 s), or its lock connection dropped | `docker compose ... ps`; look for a stray second stack or a worker run by hand against the same database | Run exactly one worker. A dropped connection is recovered by the restart. |
| Worker container unhealthy | Heartbeat file older than 90 s | `docker compose ... ps`, worker log | Restart the worker service. |
| Photos cannot be uploaded: storage permission errors | An `app_storage` volume created before the ownership fix is root-owned (README) | | Use a fresh volume; do not delete the live one. |
| Uploads answer 503 `busy` | Three image uploads already in flight (admission cap), or a video upload slot is taken | | Retry after a moment. |
| Uploads fail with a storage `io_error` (hard links) | The web app checks hard-link support on first use of storage; the storage directory is on a filesystem without them | [linux-and-cloud.md](linux-and-cloud.md) | Use a named Docker volume. |

## Banner reasons (Settings shows details)

| Banner text | Code | Cause | Check | Fix |
|---|---|---|---|---|
| The background worker is not responding | `worker_stale` | No heartbeat for 3 minutes (database clock): worker down, stuck, or the host slept | `docker compose ... ps` and worker log; [mac-host.md](mac-host.md) | Restart the worker. If it is up and still stale, look for database connection errors in its log. |
| Telegram rejected the bot token | `telegram_unauthorized` | Token revoked, wrong or typed badly (401) | Settings > Status; worker log (one ALERT line per period) | Put the correct token in `stack.env`, `pnpm stack:up`. It recovers by itself. |
| Another program is reading the Telegram bot | `telegram_conflict` | A webhook is set on the bot, or a second instance polls it (409) | Is the stack running twice? Was a webhook ever set? | Stop the other consumer. For a webhook, call Telegram's `deleteWebhook` once **by hand** (the worker never does). A restart can show a 409 for about 25 s: wait. |
| Sales monitoring is behind | `sync_stale` | An account's order poll (older than 2 poll intervals, 240 s default) or listing comparison (2 h) has not succeeded | Automation > Status sync rows; Settings > Marketplace accounts (health) | Check the worker is running and the account is connected and healthy; reconnect if it says sign-in needed. |
| A marketplace is slowing down sync | `sync_provider_delay` | The marketplace rate limited or was unavailable | Automation > Status rate limits | Nothing to do; resumes. Never alerted. |
| The last backup failed | `backup_failed` | The last run failed at a stage | Settings > Status (stage), `temp/backup-state/backups.jsonl`, the script output | Fix and run `pnpm backup:run` again. |
| The last backup is more than 48 hours old | `backup_old` | No successful run | | `pnpm backup:run`; set up a schedule ([backup-and-restore.md](backup-and-restore.md)). |
| Recovery mode is on | `recovery_mode` | A restore put the app in recovery mode, or someone ran `recovery.sh on`: nothing is sent to a marketplace | `bash scripts/recovery.sh status` | `recovery.sh fetch`, review, then `recovery.sh resume --confirm` ([backup-and-restore.md](backup-and-restore.md)). |

A never-reported backup, a worker that has never beaten and a stale Telegram status show in Settings but do **not** raise the banner.

## Automation attention items

| Item | Code | Cause | Fix |
|---|---|---|---|
| N tasks have failed | `jobs_failed` | Tasks used all attempts or cannot succeed (failures in the last 7 days) | Open Tasks, read the reason (tables below), retry what is safe. |
| N marketplace changes have an outcome that is not confirmed | `intents_uncertain` | A marketplace write may or may not have been applied (`timeout_after_write`) | Check the listing on the marketplace. It is read and settled by the worker before anything repeats; it is never repeated blindly. |
| N tasks are waiting longer than expected | `queue_lag` | The oldest due task has waited 5 minutes: worker busy or stopped | Check the worker status; restart it; run "Check the job record". |
| N tasks have been running for over an hour | `jobs_stuck` | Likely stuck | "Check the job record"; restart the worker if needed (a restart releases locks and the job runs again). |
| N alerts were not delivered | `alerts_failed` | Sending failed or was suppressed | Alerts tab: fix the cause, then Send again. |
| N photos or videos could not be saved | `photos_failed` | See the photo reasons below | Alerts tab. |
| N marketplaces are asking us to slow down | `rate_limited` | Provider limits | Nothing to fix. |

## Task failure reasons (Tasks tab)

| Sentence / code | Meaning | Fix |
|---|---|---|
| The marketplace sign-in expired (`auth_expired`) | The account must be refreshed or reconnected | Settings > Marketplace accounts > Reconnect |
| The marketplace asked us to slow down (`rate_limited`) | Provider limit; the wait is honoured | None |
| The marketplace rejected the data it was sent (`validation_rejected`) | The listing content failed the provider's rules | Fix the listing content and send a new change |
| The marketplace could not find the item (`not_found`) | Deleted remotely | Run a listing comparison; adopt or relist |
| The marketplace reported a conflict (`conflict`) / already exists (`duplicate`) | | Compare with the marketplace |
| The listing changed on the marketplace after it was last read (`stale_revision`) | Nothing was overwritten | Re-read and apply the change again |
| The marketplace did not answer after a write (`timeout_after_write`) | Outcome unknown; checked before repeating | Wait for the check |
| The marketplace was not available (`unavailable`) / answered with an error (`provider_error`) | | Wait; retried with backoff |
| This marketplace does not support that action (`unsupported_capability`) | Refused through the manifest | None |
| An internal error stopped it (`internal`); The task failed (`handler_error`) | The screen cannot classify it | Worker log around that time |
| It took too long (`timeout`); stopped before it finished (`aborted`) | | Retry |
| The database was busy (`db_deadlock`, `db_serialization`); A database error (`db_error`) | The first two retry by themselves | Check Postgres health if repeated |
| The stored marketplace credentials could not be used (`vault_unavailable`) | **Operator problem**: key ring missing, malformed or different between web and worker | Check `MARKETPLACE_CREDENTIAL_KEYS` ([credentials-and-keys.md](credentials-and-keys.md)); the same value must reach both services |
| The system was busy (`busy`) | | Retry |
| The worker does not know this kind of task (`unknown_task`) | Version mismatch between web and worker | Rebuild and restart both |
| The task input was not valid (`invalid_payload`); It cannot succeed as it is (`non_retryable`) | Permanent | Start it again from the feature |
| A check against the marketplace could not be applied / failed (`reconcile_not_applied`, `reconcile_failed`) | | Run the comparison again |
| It is waiting for an earlier sync (`sync_waiting`) | | Wait |
| The task disappeared from the queue (`queue_lost`); held an unrecorded task (`queue_adopted`); used all its attempts (`queue_exhausted`) | Found by the job-record check | Start it again from the feature, or retry if offered |

Unknown codes read as "not confirmed" on screen; treat them as unexplained and use the worker log.

## Alerts (notification kinds)

| Alert | Severity | What it means | What to do |
|---|---|---|---|
| `product_received` "A product was received" | info | Photos became a draft product | Review it |
| `ai_ready` / `ai_failed` | info | AI suggestions are ready or failed (fixture provider only; codes `provider_timeout`, `timeout`, `rate_limited`, `provider_error`, `invalid_output`, `budget_exceeded`, `images_unavailable`, `superseded`) | `budget_exceeded`: AI budget variables are empty or spent |
| `needs_title` | | Photos arrived with no title | Reply to the bot with a text message that is the title, or send `/cancel` |
| `late_needs_confirmation` | | A photo arrived after the product was approved, listed or closed | Add it from the product page if wanted |
| `order_conflict` "Two sales for one unit" | critical | Orders exceed stock; every order is kept, stock is never negative, nothing is cancelled or refunded automatically | Resolve with the buyers at the marketplace |
| `listing_withdrawn` | warning | A listing was withdrawn because of a shortage | None, or review |
| `sync_stale` | critical | Sales monitoring is behind | See the banner table |
| `report_ready` | info | A scheduled report is ready (link to `/reports`) | |

Delivery states (Alerts tab): **Waiting to send** (pending), **Sent**, **Not sent** (failed), **Held back** (suppressed).

| Symptom | Cause | Fix |
|---|---|---|
| No Telegram messages at all | `TELEGRAM_BOT_TOKEN` empty: the worker's sender is "unconfigured" and defers; rows stay pending and are retried an hour later | Configure the token (credentials page) |
| Rows are "Held back" | Settings > Telegram notifications is off, or no chat id is stored | Turn it on, enter the chat id, then Send again |
| Rows are "Not sent" | Bot blocked, chat not found (403/400, permanent), or all 6 attempts failed | Press Start on the bot from that chat; Send again |
| Message has no review link | `APP_URL` empty or invalid | Set it (an https origin in production) |
| A message arrived twice | Rare: a crash after Telegram accepted the message and before the sent mark; Telegram has no idempotency key | Accept it |

## Photos and Telegram files (reasons on failed files)

| Reason | Meaning | Retry? |
|---|---|---|
| `network`, `timeout`, `rate_limited`, `server_error`, `internal`, `retries_exhausted:*`, `storage_*` | Transient or storage trouble | Yes ("Try again") |
| `late_needs_confirmation` | Product already approved/listed | No: a decision; add it from the product page |
| `product_closed` | Product archived or sold | No |
| `submission_cancelled` | `/cancel` was used | No |
| `image_deleted` | You deleted the photo | No |
| `too_large` (an image over 25 MiB), `video_too_large` (a video over its cap; 20 MiB from Telegram), `too_many_images` (24 maximum) | | No |
| `unsupported_type`, `video_unsupported_type`, `video_empty` | The bytes are not a supported image or video | No. Send a JPEG, PNG or WebP (as a file for full size); HEIC is not accepted |

No messages appear in the app: with no bot token configured the download job reschedules itself an hour later without using attempts. Photos sent while the poller was off for over 24 hours are lost at Telegram.

## Marketplace accounts and the vault

| Symptom | Cause | Fix |
|---|---|---|
| "Connections are unavailable: the credential key is not set" (`vault_unconfigured`) | `MARKETPLACE_CREDENTIAL_KEYS` empty | Run `pnpm stack:init` on a fresh `stack.env` or set one; `pnpm stack:up` |
| "...the credential key ... is not valid" (`vault_key_invalid`) | Malformed ring | Correct it; the worker also refuses to start with it |
| `vault_key_missing` / `credential_unreadable` | A key id used by stored credentials is missing from the ring, or the key is wrong | Restore the old key into the ring (behind the new one); if lost, reconnect the account |
| Connection result `state_expired`, `state_invalid`, `state_used` | Took over 10 minutes, a different browser session, or reused link | Start again |
| `account_exists` | Already connected | Use Reconnect |
| `account_mismatch` | Reconnecting a different provider account | Sign in to the original account |
| `redirect_mismatch` | The return address differs from `<APP_URL>/api/oauth/callback` | Start again from this page; check `APP_URL` |
| `provider_not_connectable` | API-key provider such as `mock_ledger` | Not connectable from the UI |
| Account health "Sign-in needed" with reason `token_expired`, `refresh_refused`, `refresh_unsupported`, `refresh_not_stored`, `credential_missing` | The sign-in expired and could not be renewed | Reconnect |
| `scope_missing` | The marketplace did not grant every permission | Reconnect and grant them |
| `provider_unavailable`, `provider_error`, `rate_limited` | The marketplace | Wait |

## Database, backup and restore

| Symptom | Cause | Fix |
|---|---|---|
| `backup.sh init`: "the backup repository is not initialised" at upgrade | `init` never ran | `pnpm backup:init` |
| Init refuses: a non-empty directory that is not a Restic repository / password file missing | Safety checks | Use an empty directory; restore the password file from custody |
| Another backup is running | The single-run lock | Wait for it |
| Restore comparison fails on row counts | The backup ran without `--quiesce` while the app wrote | Re-run with `bash scripts/backup.sh --quiesce` |
| Restore stops: a local image is missing | It never builds or pulls | Build the stack on this host first (`pnpm stack:up`) |
| Backup "Permission denied" on the repository or password file (Linux) | Not owned by uid 1000 | `sudo chown 1000:1000` the paths |
| Cannot sign in | Not invited in Clerk, or the Clerk account is lost | Clerk dashboard (users, invitations) | Invite or recover the account in Clerk; the app has no password or recovery page. A person Clerk lets in but whose primary e-mail is unverified is refused by the app. |

## Still stuck

Collect, without secrets: the banner text and codes, the Automation attention items, the failing task type and reason code, and the last 100 worker log lines. Do not paste `stack.env`, tokens or chat ids anywhere.
