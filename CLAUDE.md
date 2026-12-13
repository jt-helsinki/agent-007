# CLAUDE.md

Read `AGENTS.md` first; it holds the project summary, hard rules and sources of truth. The per-area rules are in `docs/agents/*.md` (index at the end of `AGENTS.md`): read the file for the area you touch.

## Workflow

Use the kit in `.claude/` (see `docs/agentic-kit.md`): `/x-supervised <task ID>`, `/x-milestone <phase>` or `/x-autonomous`. Task IDs and phases come from `docs/implementation-plan.md` (for example `/x-supervised F01`, `/x-milestone P0`). The policy is `.claude/workflows/WORKFLOW_POLICY.md`. Tasks, milestones and decisions are GitHub Issues and Milestones, shown on the Kanban board at https://github.com/users/jt-helsinki/projects/1; how to read and update it is in `docs/agentic-kit.md` (*Tracker and Kanban board*).

For substantial UI work use the `impeccable` skill from the main session, with Untitled UI React as the component foundation (`docs/product-design.md` §3).

## Tracker

Use the scripts, not hand-built `gh`/`git` sequences: `scripts/board.sh` (tracker), `scripts/gitflow.sh` (branch, commit, PR) and `scripts/check.sh` (checks). See `docs/agentic-kit.md` and the policy's *Toolbox*.

## Commands

pnpm workspace (`apps/web`, `apps/worker`, `packages/db`, `packages/domain`, `packages/integrations`, `packages/storage`). From the repo root: `pnpm install`, `pnpm db:up` (Postgres only, runs stack-init first, via `compose.yaml` + `compose.dev.yaml`, host port 5433), `pnpm db:migrate` (owner URL from `apps/web/.env`; applies `packages/db/drizzle`), `pnpm db:generate` (drizzle-kit generate after a schema change; never `push`), `pnpm db:ensure-app-role` (needs `APP_DB_PASSWORD`), `pnpm stack:up` / `pnpm stack:down` (full Docker stack on http://127.0.0.1:8088; `stack:init` creates `infrastructure/docker/stack.env`; `stack:down` refuses `-v`/`--volumes`/`--rmi` unless `CONFIRM_DELETE_DATA=yes`), `pnpm stack:prod-preflight <env file>`, `pnpm check:stack` and `pnpm test:stack-init` (in `scripts/check.sh`), `bash scripts/stack-smoke.sh` (manual, needs Docker), `pnpm backup:init` once, `pnpm backup:run` (pg_dump + manifest + Restic snapshot + check; `--prune` for retention), `bash scripts/restore.sh <run|latest> --target mm-restore-<name>` (throwaway project only), `pnpm stack:upgrade` (backup, migrate, start), `pnpm test:backup` (offline, in `scripts/check.sh`), `bash scripts/backup-smoke.sh` (manual, needs Docker); `pnpm backup:version` (needs `infrastructure/docker/backup.env`), `pnpm dev`, `pnpm test` (runs `packages/domain` first: pure, no database; then integrations (pure); then database, storage, worker and web, one workspace at a time, in that order; the worker tests are `pnpm --filter @marketplace/worker test`), `pnpm build` (also bundles the worker to `apps/worker/dist`), `pnpm smoke` (builds and runs the production server). Tooling is pinned: Node 26 LTS (`.node-version`, `engines`), pnpm 12.23.0 (`packageManager`), exact dependency versions. There is no hosted CI (decision #76): run all checks with `bash scripts/check.sh` and `pnpm smoke` locally; regenerate the licence inventory with `pnpm licenses:inventory` (fails on a denied licence); kit structure check: `bash scripts/check-agentic-kit.sh`. Mutation testing (task C10, manual and slow, not in `check.sh`): `pnpm mutate` or `pnpm mutate:<domain|db|storage|web|worker>` (StrykerJS, incremental; output in git-ignored `.stryker/<workspace>/`), `pnpm check:mutation-config` (offline, in `check.sh`); see `docs/mutation-testing.md`. Parallel checkouts/worktrees/agents each use their own guarded test database: `export MARKETPLACE_TEST_DB=marketplace_test_<id lowercased>` (pattern `marketplace_test` or `marketplace_test_[a-z0-9]{1,24}`; default `marketplace_test`; scratch copy `<name>_empty`), drop it afterwards with `scripts/drop-test-db.sh <name>` (`--default` for the shared one; offline test `pnpm test:drop-test-db`). Docker Compose must be given `--env-file infrastructure/docker/stack.env` (the `db:*`, `stack:*` and `backup:*` scripts do) because the repo-root `.env` is local tooling config that Compose must not read.

## Auth (task F04)

Better Auth (decision #74), single owner, email + password, database sessions in PostgreSQL. `apps/web/src/auth.ts` builds two instances: `auth` (HTTP route and sessions, sign-up refused) and `bootstrapAuth` (sign-up enabled, imported only by `setupOwner` in `src/server/auth.fns.ts`). Every server function lists `requireAuth` (`src/server/auth-middleware.ts`) except the allowlist in `test/server-fn-guard.test.ts`. The unique index `user_single_owner` (migration `0002_single_owner.sql`) makes the database enforce one owner. Needs `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` in `apps/web/.env` (placeholders in `.env.example`); tests use fixed fake values. Do not create `src/start.ts` casually: without it Start applies its server-function CSRF middleware automatically.

## Data model (task I01)

`packages/db` (`@marketplace/db`) holds the schema (`src/schema/`), append-only migrations (`drizzle/`), the migrate runner and `ensure-app-role` step, and the database tests (`pnpm --filter @marketplace/db test`, real PostgreSQL, `marketplace_test`). Table and invariant map: `docs/data-model.md`. Web and worker use the DML-only role `marketplace_app` in Docker (`APP_DB_PASSWORD`, generated by `stack:init`); host dev and tests use the owner URL.

## Worker (task I04)

Graphile Worker, one replica, at-least-once: handlers must be idempotent, jobs are enqueued only with `enqueueJob(tx, ...)` (same transaction as the business change, writes `job_records`). The worker never imports `apps/web/src/auth.ts` or `better-auth` and needs no `BETTER_AUTH_*`. It is bundled (`apps/worker/vite.config.ts`) and the image runs `node dist/index.js`. `graphile_worker` is installed by `packages/db/src/migrate.ts` with the owner (not a drizzle migration). Details: `AGENTS.md` (*Worker*) and `docs/worker.md`.

## Storage (task I03)

- `packages/storage` (`@marketplace/storage`): a small `Storage` interface and a private filesystem adapter rooted at `STORAGE_ROOT` (or, with `STORAGE_DRIVER=s3` and the `S3_*` variables, the S3-compatible adapter from `@marketplace/storage/s3`, task H08, decision #145: no shared volume, never overwrites by conditional write, multipart for large bodies, tested against a fake and by `bash scripts/storage-s3-smoke.sh`) (`/data/storage` in Docker, the `app_storage` volume mounted on web AND worker, read-write, owned by `node`). It imports neither `@marketplace/db` nor `better-auth`. Full detail: `docs/storage.md`.
- Keys are immutable and unguessable (`originals/<ws>/<product>/<randomUUID>.<ext>`, `derivatives/<ws>/<product>/<imageId>/<variant>.<ext>`), strictly validated, symlinks refused. `put` writes to `tmp/` on the same filesystem, fsyncs, hashes while streaming, enforces a size cap and links into place without ever overwriting. Never log file contents or full paths.
- Files are never served directly: only an authenticated route that looks up `product_images` by id and workspace and streams the stored key, with headers from `imageResponseHeaders` (route comes with I05); `?download=1` swaps `Content-Disposition` for `attachment` with a generated name `yyyy-MM-dd-HHmmss-<slug>[-n].<ext>` (UTC upload time, product title; `download-name.ts` in `@marketplace/domain`, task C08; keys never renamed). Originals are never deleted automatically; the tmp sweep and orphan deletion are explicit calls, and `deleteOrphans` requires `olderThanMs` (an upload writes its file before its row). `list()` returns `{key, bytes, mtimeMs}`. Duplicate images are allowed (no unique on `product_id, sha256`). Leaf files open with `O_NOFOLLOW`; a directory-swap race needs code execution in a container sharing the volume (accepted, `docs/storage.md`). The volume must support hard links (`assertHardLinkSupport`).
- `inspectImage` validates type by magic bytes, size and pixel limits; `deriveImage` (import from `@marketplace/storage/derive`, never the package root, which stays free of WebAssembly and globals; pure, buffer in, variants out, each with a `recipe`; write results with `putIfAbsentVerified`) makes `thumb-320` and `web-1600` with jSquash (WebAssembly, Apache-2.0; Sharp is out because its libvips binaries are LGPL, decision #85), re-encoding so EXIF/GPS/ICC are dropped after applying JPEG orientation. Memory is about 96 MB plus 16 to 19 bytes per input pixel, which did not fit the old worker limit of 256m; C03 raised it to 768m (`docs/storage.md`).

## Product data layer (task I05)

Server side of the Products UI; contract for the frontend in `docs/ui-data-contract.md`. Repository functions (`packages/db`: products, product-images, audit, workspace) -> cores (`apps/web/src/server/*.core.ts`, tested against real PostgreSQL) -> server functions (`src/server/products.ts`, each with `.middleware([requireAuth, requireWorkspace])`; the workspace comes from `context.workspace`, never input) and two raw routes (`/api/products/$productId/images` upload, `/api/images/$id/$variant` serve; `routeContext` + same-origin check). Every write records one audit event in its transaction; `updateProduct` is version-checked (conflict returns the latest row); stock only via the ledger (`initial_stock` at creation); SKUs `P-<n>` from a `settings` counter. Images: file first then row, derivation in the web process (mutex of 1, 12.5 MP and 20 MiB caps, upload route admits 3 in flight else 503 `busy` before reading the body; web `mem_limit` 768m), failure keeps the original (`upload_state 'failed'`). Needs `STORAGE_ROOT`. Collections are per-session (`createProductSession`), never module singletons. Migration `0008` dropped `spike_draft`. Memory note and the list of what is not built: docs/agents/products-and-ai.md *Product data layer*.

## Product UI (task I05, frontend phase)

- Fix pass: Overview counts use `useProductCount` (plain TanStack Query on the list function) instead of five TanStack DB live queries in one component (a render-phase update loop hung the page in a real browser, not caught by unit tests). Products columns are chosen per width (`useBreakpoint`); the scroll region is focusable and named; filters collapse below `sm`. Upload limits come from `src/lib/limits.ts` (web cap 20 MiB, matching `WEB_IMAGE_LIMITS`). Forms are read-only (not disabled) while saving. Unsaved work is tracked by `DirtyRegistry` and sign-out checks it before disposing. DOM tests (`test/ui/*.test.tsx`, jsdom + Testing Library + axe-core, dev only) run per screen in light and dark.

Screens, state and rules: docs/agents/products-and-ai.md *Product UI*. Look and tokens as built: `DESIGN.md`. Collections and forms are in `apps/web/src/collections.ts`, `src/lib/` and `src/hooks/`; the components are `src/components/app/`. Use `impeccable` for substantial UI changes, and keep Untitled UI copies unmodified unless `THIRD_PARTY_NOTICES.md` records the change.

## AI suggestion review (task C05)

See docs/agents/products-and-ai.md *AI suggestion review* and `docs/ui-data-contract.md`. Server functions in `src/server/suggestions.ts` (cores in `suggestions.core.ts`, tested on real PostgreSQL); UI `src/components/app/suggestion-panel.tsx`; domain rules `packages/domain/src/suggestions.ts`. Never call an AI provider from here; seed `ai_generations` only in tests (`test/ai-test-helpers.ts`).

## AI provider (task C04)

Fixtures only (owner decision on #15): no real adapter, no key, no network. See docs/agents/products-and-ai.md (*AI provider*) and `docs/worker.md` (*AI generation*). Job `ai.generate_suggestions` (`apps/worker/src/ai/`), enqueued by `requestRegeneration` in the same transaction; provider registry keyed by `AI_PROVIDER` (only `fixture`); worker-only `AI_PROVIDER`, `AI_MONTHLY_BUDGET_MICROS`, `AI_BUDGET_CURRENCY`. Tests: `apps/worker/test/ai-generate.test.ts`, `packages/db/test/ai-generation.test.ts`, `packages/domain/test/ai-generation.test.ts`.

## Backup (task I06)

Full detail, key custody and drill records: `docs/backup.md`. Local Restic repository (decision #80) plus an optional SFTP off-site copy (decision #81, H02: `backup.sh --offsite`, `offsite-init`, `offsite-pull`; custody bundle `scripts/custody.sh`; the `offsite` compose services are the only backup services with a network; never print the off-site URL, key, password or heartbeat URL). `scripts/backup.sh` dumps the database FIRST, then the `app_storage` volume (tmp/ excluded). The Restic password is a git-ignored FILE (`infrastructure/docker/backup.password`, mounted read-only), never in `stack.env` or an environment variable; never print it. Restores go only to a throwaway `mm-restore-*` project via `scripts/restore.sh`. `pnpm stack:upgrade` backs up, then migrates, then starts; rollback is a restore. Never `down -v` on the live project. Manual Docker check: `bash scripts/backup-smoke.sh`.

## Operations docs (task H06)

See docs/agents/operations.md (*Operations docs*) and `docs/operations/README.md`. `pnpm check:ops-docs` (offline, in `scripts/check.sh`) checks links, paths, `pnpm` scripts and variable names in `docs/operations/`. Names only: never a secret value. Mark anything not verified as unverified.

## Telegram grouping (task C02)

See `docs/agents/telegram-and-notifications.md` (*Telegram grouping*) and `docs/telegram-grouping.md`. Never an in-memory timer; never log captions or chat ids.

## Media pipeline (task C03)

Details and decisions: `docs/storage.md` (*Media pipeline*) and `docs/worker.md` (*Tasks and schedules*).

- Tasks `media.download_file` `{ workspaceId, fileRowId }` and `media.derive_image` `{ workspaceId, imageId }` (`apps/worker/src/tasks/media-*.ts`, DB side `packages/db/src/telegram-media.ts`). Telegram access is ONLY the `TelegramFileClient` interface (`apps/worker/src/telegram/file-client.ts`, fake in `fake-file-client.ts`); the real HTTP client is C01 (`real-file-client.ts`, see *Telegram ingress (task C01)*). Enqueueing the jobs is wired BY DEFAULT in C02's `onFilesPending` hook (`DEFAULT_TELEGRAM_HOOKS` in `telegram-submissions.ts`: `enqueueFileDownloads` at `created`, `session_closed`, `late_attached`; the `onSubmissionEvent` default writes the `product_received`, `needs_title` and `late_needs_confirmation` notifications, see `docs/notifications.md`); `setTelegramHooks` is for tests only (`resetTelegramHooks`). Notification hooks are best effort (a deterministic `NotificationStoreError`/`NotificationError` is swallowed in a savepoint), `onFilesPending` is fatal. Also in `telegram-media.ts`: `retryTelegramFile`, `reconcileStrandedMedia` (OPS01 calls it), `telegramPhotoCounts`. Downloads run on the serial queue `media:download` at `low` priority; without a bot token (unconfigured client) the job reschedules itself 1 h out without using attempts.
- FILE FIRST, ROW SECOND, deterministic id: `product_images.id` = `imageIdForTelegramFile(telegram_files.id)` (uuid v5), so retries and duplicates reuse the same keys (`putIfAbsentVerified`); one transaction (`attachTelegramImage`) inserts the `pending` image, links and marks the file `downloaded`, bumps the product version, audits (worker/telegram) and enqueues derivation. Never report a file as saved before that transaction (use `telegramPhotoCounts().downloaded`).
- Limits: 25 MiB checked from the declared size, again while streaming (one buffer; 90 s overall deadline and 30 s idle timeout), then `inspectImage` (type by bytes, pixels, completeness; progressive JPEG, interlaced PNG and lossless WebP are capped at 16 MP, `maxPixelsHeavy`). Permanent failures are `NonRetryableError` with fixed reason codes; transient ones retry with Graphile backoff; the last attempt marks the file `failed`. No file id, URL or token in any message, log or ledger line.
- Late arrival: auto-attach only to a draft product (UNLISTED, not archived, not approved) of a submission that is not `discarded`/`failed`; otherwise the file row fails with `late_needs_confirmation`, `product_closed` or `submission_cancelled` (ONE vocabulary, table in `docs/telegram-grouping.md`; the rule is `latePartPolicy` in `@marketplace/domain`, `attachRefusal` only maps it) and the seller is notified. Maximum 24 images.
- Readiness: `upload_state = 'uploaded'` AND non-empty variants (`ProductImageDto.state` `ready`; `pending` is `processing`, the gallery shows "Processing"). Deleting a Telegram photo in the web UI detaches its file row (`failed`/`image_deleted`). Derivation runs in a `worker_threads` Worker (`apps/worker/src/media/derive-pool.ts`), one at a time (promise chain + queue `media:derive`), terminated after each call; the build has a second entry `dist/derive-thread.js`. The worker `mem_limit` is 768m (`check-compose.sh` refuses less); measured peak RSS of one derivation 278 MB (12 MP) to 509 MB (24 MP progressive JPEG) on arm64 macOS, not on Linux; `WORKER_CONCURRENCY` is clamped to 4 (the budget assumes 2).
- Schedules: `storage.sweep_tmp` every 6 h (self-rescheduling, seeded at worker start when `STORAGE_ROOT` is set); `storage.report_orphans` `{ olderThanMs }` is report-only and unscheduled. `storage.delete_orphans` (H08, decision #145) deletes unreferenced originals and derivatives older than 24 h, daily, with a refusal when it would delete most of the store; a product DELETE (soft delete, `deleteProduct`) purges its image rows and files, archiving never does. Worker tests: `media-download`, `media-derive`, `media-queue` (real PostgreSQL, real filesystem storage, fake client). The system has ONE workspace (`workspaces_single`), so tests prove workspace scoping with a different workspace id.

## Notifications (task C06)

Details: `docs/notifications.md`.

- Pure templates, dedup keys and the review link are in `packages/domain/src/notifications.ts` (Telegram HTML parse mode; owner text escaped, titles bounded, token-like runs masked). `enqueueNotification(tx, ...)` (`packages/db/src/notifications.ts`) inserts a `notifications` row and the `notifications.send` job in the SAME transaction; the dedup key (kind + subject: product, submission for `needs_title`, submission for `late_needs_confirmation` too, plus revision for AI events) is unique per workspace and channel, so a repeat creates nothing.
- Rows hold ids and counts only (`params`), never a title, chat id, token or rendered text: the worker renders at send time. Delivery states pending / sent / failed / suppressed, every transition conditional on `pending` (the sent-state guard makes a redelivered job a no-op). Suppression comes from settings key `notifications.telegram` (`{enabled, chatId}`; absent means suppressed). The review link needs `APP_URL` (worker env only; `compose.yaml` passes `${APP_URL:-}`, `stack.env.example` documents it). Producers: C02's default hooks write `product_received`, `needs_title`, `late_needs_confirmation` in the intake/finalise transaction.
- The worker handler (`apps/worker/src/notifications/`) talks to a `NotificationSender`; the real Telegram sender is C01 (`real-sender.ts`; without a bot token `unconfiguredSender` defers: rows stay pending and a follow-up job is queued an hour out). Sends use an exclusive claim lease (`claimed_at`); once the sender returned a row is never marked failed. `resendNotification` (failed or suppressed) and `reconcilePendingNotifications` revive rows (callers: OPS01 and the C06 UI later). Never log chat ids or titles; errors are scrubbed before storage and rethrow.

## Telegram ingress (task C01)

Details: `docs/telegram-grouping.md` (contracts, variables), `docs/worker.md` (poller service).

- Long polling only (`TELEGRAM_MODE=polling`; `webhook` is NOT built and the worker refuses to start with it). Worker-only variables: `TELEGRAM_BOT_TOKEN` (secret, `\d{6,12}:[A-Za-z0-9_-]{30,}`), `TELEGRAM_ALLOWED_USER_IDS` (comma-separated numeric ids, required with a token), `TELEGRAM_MODE`, `TELEGRAM_API_BASE` (test aid: refused in production without `TELEGRAM_ALLOW_TEST_API_BASE=1`, a non-loopback override needs that flag everywhere). No token = no poller, unconfigured sender and file client (the old behaviour). The web service never gets them (compose and guard tests check it); only `apps/worker/src/config.ts` and `apps/worker/src/telegram/` may name the token.
- `apps/worker/src/telegram/`: `api.ts` (Bot API transport, errors are fixed codes: the token, URL, file path and body never travel in an error), `updates.ts` (pure authorisation + mapping), `poller.ts` (the in-process service loop), `real-file-client.ts`, `real-sender.ts`, `replies.ts`. Tests use a local fake Bot API (`apps/worker/test-support/fake-bot-api.ts`); NO test uses a real token or api.telegram.org.
- Policy: only `message` updates from PRIVATE chats whose `chat.id` AND `from.id` are allowlisted and equal, from a non-bot, DIRECT (not forwarded); photo (largest size), image documents (jpeg/png/webp) and text. Everything else is dropped WITHOUT any reply and counted/logged as a fixed code only.
- Persist before acknowledge: each update and the offset (`settings` key `telegram.offset` `{ next, botId }`) commit in ONE transaction (`persistTelegramUpdate`, advisory lock `ADVISORY_LOCKS.telegramPoller`). Dropped, ignored and rejected updates advance it too; a clearly deterministic failure (SQLSTATE 22/23) is skipped after 3 tries, anything else is transient with escalating backoff and skipped only after 1 h; skips and authorised-sender drops leave a ring row `telegram.skipped` and ONE fixed notice, `telegram.status` is published (keys `telegram.*` are internal: hide them from generic settings listings). One poller: the single-instance worker lock. 401 keeps polling with a 5 to 15 min pause and one alert; 409 backs off (10 s doubling); 429 honours `retry_after`; an oversized getUpdates answer halves the page size. The worker needs the `edge` network for egress (compose).
- `notifications.telegram` is seeded once (never overwritten) from the chat of the first ACCEPTED message, in that message's transaction (not from the first allowlist entry, which could differ from the chat that wrote); the owner has already started the bot by writing to it.

## Video input (task C09)

See docs/agents/worker-and-media.md (*Video input*) and `docs/storage.md` (*Video*). Originals only (no ffmpeg, poster or derive job, decision #98); `media_kind` on `product_images` and `telegram_files`; `inspectVideo` in `@marketplace/storage` (magic bytes: mp4, mov, webm); Telegram cap 20 MiB, web cap `MEDIA_VIDEO_MAX_MB` (default 200 MiB) with a STREAMED raw-body upload (`uploadProductVideoCore`, never buffered; own one-slot limiter, idle timeout 60 s, deadline 5 to 30 min, `src/server/video-stream.ts`; cap at most 1024 MiB, no quota); serve route supports one bounded `Range`. A video is never primary and never gets a `media.derive_image` job. Test fixtures are a few hundred synthetic bytes (`packages/storage/test/video-fixtures.ts`); `FakeBotApi.videoMessage` / `addVideo` in `apps/worker/test-support`.

## Mutation testing (task C10)

See `docs/agents/operations.md` (*Mutation testing*) and `docs/mutation-testing.md`. Stryker 10.1.1 pinned at the root; no TypeScript checker (TypeScript 7 has no JS API); sandboxes sit at `<repo>/.stryker-tmp-<ws>/` so relative `../../../docs` reads in tests still resolve. Database workspaces run one runner unless `MUTATE_CONCURRENCY=n` (one test database per runner, named `<MARKETPLACE_TEST_DB>w<n>`: drop them afterwards with `scripts/drop-test-db.sh`). Never lower `thresholds.break` to pass; ignore only proven equivalents, with a named mutator and a reason.

## Settings and operations (task OPS02)

See docs/agents/operations.md (*Settings and operations*) and `docs/ui-data-contract.md`. `/settings` is read-mostly; the only write is the Telegram notification setting (`saveNotificationSettings`: never log or return the chat id unmasked). Keep `telegram.*` and the allowlist ids out of any listing; show counts. `scripts/backup.sh` writes `settings['backup.status']` for the screen (`docs/backup.md`).

## Stock transaction (task S02)

See docs/agents/data-and-domain.md (*Stock transaction*) and `docs/data-model.md` (*Sale transaction*). `commitSale(tx, { workspaceId, orderLineId, ... })` / `runCommitSale(db, ...)` in `packages/db/src/sales.ts` is the only sale path (idempotent by line, conflicts kept with a critical `order_conflict` notification, delist jobs for other live listings in the same transaction, SOLD only at on_hand 0, no version bump); S01 calls it after storing an order, S03 syncs `listings.desired_quantity` and reconciles unknown writes. Tests: `packages/db/test/sales.test.ts`, `packages/domain/test/sales.test.ts`.

## Delisting and quantity sync (task S03)

See docs/agents/marketplace.md (*Delisting and quantity sync*) and `docs/worker.md`. Quantity writes only through `callOperation('listing.set_quantity')` from the intent machinery (`packages/db/src/listing-quantity.ts`, worker `apps/worker/src/listings/quantity.ts`); never write a quantity blind (open operation, unknown state, drift); never retry a create without native idempotency; the maintenance chains are seeded under the credential-key gate like the account maintenance; no titles, ids or provider text in logs.

## Marketplace adapter contract (task M01)

See docs/agents/marketplace.md (*Marketplace adapter contract*) and `docs/marketplace-adapters.md`. `packages/integrations` is pure (domain + zod only); call adapters only through `callOperation`; unsupported operations are refused through the manifest (`unsupported_capability`), never by throwing; never put a token, email or buyer detail in an `AdapterError` (use `adapterError()`, which redacts); The M02 mock (`@marketplace/integrations/mock`) and the reusable contract suite (`@marketplace/integrations/suite`, `runAdapterContractSuite`) are subpath exports, not part of the root; every new provider runs the suite (see `docs/marketplace-adapters.md`, *Mock provider and contract suite*); the second mock `mock_ledger` (M06) and the guide `docs/writing-an-adapter.md` show the recipe. `pnpm mutate:integrations` has a baseline (`docs/mutation-testing.md`).

## Listing commands (task M05)

See docs/agents/marketplace.md (*Listing commands*), `docs/worker.md` (*Listing commands*) and `docs/marketplace-adapters.md` (*Commands*). Adapter calls only through `callOperation` with an adapter from `WorkerServices.marketplace` (tests: the M02 mock); jobs are enqueued only by `requestListingCommands` (per target, same transaction as the intent and the listing state); never log a title or provider text; the web wrappers (M04) must authenticate, the db functions do not.

## Listing matrix (task M04)

See docs/agents/marketplace.md (*Listing matrix*) and `docs/ui-data-contract.md`. Server functions `apps/web/src/server/listings.ts` (cores in `listings.core.ts`, tested on real PostgreSQL), repository `packages/db/src/listing-matrix.ts` and `listing-channel.ts`, pure rules in `@marketplace/domain` (`listing-matrix.ts`, `listing-validation.ts`, `channel-fields.ts`, `account-capabilities.ts`). Columns come from the manifest copy in `marketplace_accounts.capabilities`, never a provider list; commands only through M05's preview/request after the manifest pre-check; an approval is a new immutable revision (hash from `readMaterialContent` + overrides) with its validation snapshot (migrations `0014`, `0015`); never put provider text in a DTO (codes only).

## Account management (task M03)

See docs/agents/marketplace.md (*Account management*), `docs/credential-vault.md` (vault, OAuth flow, threat model) and `docs/ui-data-contract.md` (*Marketplace accounts*). Never read, print or copy `MARKETPLACE_CREDENTIAL_KEYS` (decision #114: an env variable generated by `stack:init` into `stack.env`, given to web AND worker only, not in the backup); tests use made-up keys. Secrets only through `CredentialVault`/`AccountVault`; never log or return a token, key, ciphertext, credential reference, authorisation code, state or verifier. Provider calls only through `callOperation`; web calls only `auth.begin`/`auth.complete`(+`auth.health`), refresh and health run in the worker. `/api/oauth/callback` is the one raw route without an `Origin` check (cross-site redirect): do not weaken its state, session and Fetch Metadata checks. The vault key rotates by putting a new `kN:` first in `MARKETPLACE_CREDENTIAL_KEYS`.

## Order ingestion (task S01)

See docs/agents/marketplace.md (*Order ingestion*), `docs/worker.md` and `docs/data-model.md` (*Order ingestion*). Poll through `callOperation` only (`apps/worker/src/orders/poll.ts`); the cursor moves only after the page is stored; ingest through `ingestVerifiedOrder` / `ingestOrder` (`packages/db/src/order-ingestion.ts`), never write orders or stock by hand; status rules are pure in `packages/domain/src/orders.ts`. Never restock or republish from ingestion. Never put a title or buyer reference in an event payload, audit, job or log line. Tests: `packages/db/test/order-ingestion.test.ts`, `apps/worker/test/orders.test.ts`.

## Reconciliation (task S04)

See docs/agents/marketplace.md (*Reconciliation*), `docs/worker.md` (*Reconciliation (task S04)*) and `docs/ui-data-contract.md` (*Reconciliation*). Worker `apps/worker/src/reconcile/run.ts` (read only; provider through `callOperation` only, never the command queue), DB `packages/db/src/reconciliation*.ts`, server functions `apps/web/src/server/reconciliation.ts`. Never make a run change listing content, observed state or stock, and never turn an unreadable remote into missing or inactive. The screen is a follow-up; the adopted-baseline column and migration `0017_s04_reconciliation` are documented in `docs/data-model.md`.

## Reliability (task S06)

See docs/agents/marketplace.md (*Reliability*), `docs/worker.md` (*Reliability*: priorities and queues, the rate-limit policy, stale sync, retry ledger, locks, crash matrix) and `docs/notifications.md` (*Stale sync alert*). Rate waits only through `rateLimitDelayMs` (`apps/worker/src/reliability/rate-limit.ts`) or `pollAccountOrders`; the retry ledger takes fixed codes only (`recordJobRetry`, `retryReasonCode`); migration `0018` adds `job_retry_events`. Tests: `reliability-*.test.ts` in `apps/worker/test` and `packages/db/test`.

## Automation centre (task OPS01)

See docs/agents/operations.md (*Automation centre*), `docs/ui-data-contract.md` and `docs/worker.md`. Server functions `apps/web/src/server/automation.ts` (cores in `automation.core.ts`, tested on real PostgreSQL), repository `packages/db/src/automation.ts`, pure rules `packages/domain/src/automation.ts`, UI `components/screens/automation-view.tsx`. Show codes only (map them in `lib/automation-messages.ts`; a test fails when a code list grows without a sentence); a retry never enqueues, it reschedules the failed Graphile job under `jobRetryDecision`; never retry an `uncertain` or closed intent; every write is audited and idempotent; keep `telegram.*` out of everything shown.

## Local environment

`.env` is git-ignored and holds local tooling configuration. Never commit it, print its values or copy it into worktrees.

## Sales (task S05)

See docs/agents/marketplace.md (*Sales*), `docs/ui-data-contract.md` (*Sales*) and `docs/data-model.md` (*Sales screen*). Server functions `apps/web/src/server/sales.ts` (cores tested on real PostgreSQL in `apps/web/test/sales.core.test.ts`, repository tests `packages/db/test/sales-ui.test.ts`); manual sale -> pseudo account `manual` + `commitSale(manual: true)`; never a provider call, never an automatic cancel, refund or republish; the owner's reason notes live in the audit event and are never logged.

## Reporting (task RPT01)

See docs/agents/reporting.md (*Reporting*) and `docs/reporting.md`. Catalog `packages/domain/src/metrics.ts`, SQL `packages/db/src/reporting.ts` (`runReport`; tests `packages/db/test/reporting.test.ts`, `packages/domain/test/metrics.test.ts`). Never sum across currencies, never read a missing figure as zero, bump the metric version in the catalog and `REPORT_IMPLEMENTATIONS` together, and call it from the web only behind `requireAuth` + `requireWorkspace`.

## Report exports (task RPT03)

See docs/agents/reporting.md (*Report exports*) and `docs/reporting.md` (*Exports*). Files go through `@marketplace/storage` under `exports/<workspace>/<exportId>.<ext>` (never served directly; only `GET /api/exports/$id` after a lookup by id AND workspace). Generation is the worker job `reports.generate_export` (enqueued with `enqueueJob` in the request transaction); retention default 7 days, settings key `reports.exports` `{ retentionDays }` (1 to 90). No new environment variable. Tests: `packages/db/test/report-exports.test.ts`, `apps/worker/test/report-export.test.ts`, `apps/web/test/report-export.core.test.ts`, `apps/web/test/ui/export-report-button.test.tsx`.

## Report UI (task RPT02)

See docs/agents/reporting.md (*Report UI*) and `docs/ui-data-contract.md` (*Reports*). `getReport` is the only server function; call `runReport` only through it (it does not authenticate). Never add a cross-currency total, never show a missing figure as 0, never hide an ignored URL filter, never swallow a failure. Tests: `apps/web/test/reports.core.test.ts` (real PostgreSQL), `test/ui/reports-lib.test.ts`, `test/ui/reports-screen.test.tsx` (axe light and dark).

## Saved and scheduled reports (task RPT04)

See docs/agents/reporting.md (*Saved and scheduled reports*) and `docs/reporting.md`. Add a saved-report server function only with `requireAuth` + `requireWorkspace` and list it in `test/server-fn-guard.test.ts`; a new task needs a label in `apps/web/src/lib/automation-messages.ts` and the worker guard list. Runs go only through `createReportExportTx` (never a second export path); the scheduler never swallows a failure (`runDueSavedReports` collects them, the job fails). Tests: `packages/domain/test/saved-report.test.ts` (DST, month end), `packages/db/test/saved-reports.test.ts`, `apps/worker/test/saved-report-schedule.test.ts`, `apps/web/test/saved-reports.core.test.ts`, `apps/web/test/ui/saved-reports-*.test.ts(x)`. The old `report_definitions` and `report_runs` tables from I01 stay unused (superseded by `saved_reports` and `saved_report_runs`).

## Security and privacy (task H04)

See docs/agents/security.md (*Security and privacy*), `docs/security-review.md` and `docs/privacy.md`. A new raw route, webhook, listener or personal-data column fails a guard test until it is reviewed and listed; log failures with `toPublicError` / `causeOf` (class and code only); retention is decision #127 (open).

## Etsy adapter (task E04)

`packages/etsy` (`@marketplace/etsy`, decision #131): the Etsy adapter and an in-process fake of the Etsy API (`@marketplace/etsy/fake`). NOT wired into web, worker or compose and never tested against Etsy. Rules: scopes exactly `shops_r listings_r listings_w transactions_r`, never delete a listing (#132); `who_made`, `when_made`, `is_supply` per listing in `providerFields`, no defaults (#133); `expired` inactive, `removed` unknown (#134); create recovery by marker in `materials` plus SKU, draft adopted, active or inactive SKU match is `duplicate` (#135). No secret, key or buyer detail in an error or log. Bounds marked `[adapter]`, unverified claims and the wiring follow-up: `docs/etsy-adapter.md`. Tests: `pnpm --filter @marketplace/etsy test` (shared contract suite plus `etsy.test.ts`). `packages/integrations` stays free of marketplace names.
