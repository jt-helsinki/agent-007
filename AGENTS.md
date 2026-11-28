# AGENTS.md — Marketplace Manager (repo: agent-007)

Single-seller inventory, marketplace-listing, sales and reporting workspace for eBay and Etsy, with Telegram photo capture. Full scope is in the four specs under `docs/`.

## Sources of truth

`docs/requirements.md` is authoritative, then `docs/architecture.md`, `docs/product-design.md` and `docs/implementation-plan.md` (the four specs). Read all four and record any conflict before coding. Preserve all four and update them together when approved scope changes. Provider, runtime and ingress findings (documented, not tested) are in `docs/feasibility.md`. Tasks, milestones and decisions are **GitHub Issues/Milestones** in this repo (`jt-helsinki/agent-007`), not markdown files; the workflow is in `.claude/workflows/WORKFLOW_POLICY.md`.

## Current state

F01 (stack spike) replaced the Vite template with a pnpm workspace: `apps/web` is TanStack Start + Untitled UI + TanStack DB + Drizzle on PostgreSQL, with one throwaway `spike_draft` table that task I01 replaces. F03 added the Docker stack (`compose.yaml` plus dev/prod/backup overrides, `infrastructure/`) and the `apps/worker` skeleton (heartbeat only; jobs come in I04). Everything else in the specs is still unbuilt. The target layout is `docs/architecture.md` §2 and §4; the plan is `docs/implementation-plan.md`. Verified on one machine only (arm64 macOS, Node 26 LTS, pnpm 12); Intel and Linux remain unverified until H01. Two dependencies are release candidates and are pinned exactly, accepted as exceptions in decision #71 (revisit at stable, at the latest before H01): `@tanstack/db` and `@tanstack/react-db` 1.0.0-rc.1.6, and `nitro` 3.0.261103-rc. The Node line to pin is 26 LTS. pnpm 12 blocks dependency install scripts; the denials (including the AI-agent `skills` that TanStack packages ship) are recorded in `pnpm-workspace.yaml`, and none are approved.

Known spike shortcuts, each owned by a task (details in that task's issue): the schema, db client and data functions live in `apps/web` and move to `packages/db` and `packages/domain` in I01; collections are module-level singletons (safe only because the data routes are `ssr: false` and sign-in/out end in a full page load); the server functions now require a session (F04) but the spike table has no owner column, so per-owner checks arrive with the real schema in I01; the Docker stack (compose.yaml: web, worker skeleton, Postgres, Caddy) is verified only on Docker Desktop for arm64 macOS (F03). Tests run in a separate `marketplace_test` database on the same Docker Postgres, never against the dev data.

## Target stack (from `docs/architecture.md`, not yet installed)

TypeScript modular monolith with separate web and worker processes. React, TanStack Start, TanStack DB (Query collections), Untitled UI React, Tailwind. PostgreSQL, Drizzle, Graphile Worker. Zod validation, Better Auth (or equivalent, verified in F01), Telegram bot, Sharp, Vitest, Playwright. pnpm workspace. Docker Compose, Caddy, Restic.

Excluded: FastAPI, mandatory Supabase, Redis, Kubernetes, native mobile app, AI agents.

## Hard rules

- No live marketplace write (publish, update, delist, purchase) without explicit owner authorisation. Use mock adapters and sandbox by default; production write gate stays off.
- Never fabricate API support, test results or verification. Provider-dependent features must say mocked, sandbox-tested or live-tested.
- AI only suggests text and attributes, one structured call per unchanged input. Pricing, stock, eligibility, publishing, reporting and recovery are deterministic code. The app must work with AI disabled.
- Money is exact decimal or integer minor units with an ISO currency. Never floating point. No silent currency conversion.
- Stock changes only through the inventory ledger with a reason and idempotency key; never a plain product PATCH. Stock is never negative; excess orders are kept as conflicts.
- Secrets stay server-only and out of client payloads, logs and fixtures. Marketplace tokens are stored encrypted. Use placeholders for secrets and record blockers; do not stop unrelated work for missing credentials.
- No destructive migration, production data access, deployment or credential change without approval (see the policy's gates).

## Security baseline (task F04)

- Auth: Better Auth 1.7.28 (exact pin, with its adapter), single owner, email + password, scrypt hashes (defaults kept; a stronger hash such as argon2id is a recorded follow-up), HttpOnly + SameSite=Lax cookies (Secure and `__Secure-` over https), no cookie cache, Better Auth telemetry explicitly disabled. Sessions slide for 7 days but have an ABSOLUTE lifetime of 30 days from creation (`getSessionUser` in `src/server/session-user.ts` refuses and deletes older ones; `requireAuth` is a thin wrapper exposing `context.user` = `{ id, email, sessionId }`).
- Password policy (`src/password-policy.ts`): 15 to 128 characters, not equal to the email, not one repeated character, not in a small offline common-password blocklist.
- The owner is created at `/setup`, which works only while no owner exists (decision #75). `user_single_owner` (unique index on a constant, migration `0002_single_owner.sql`) makes the database refuse a second user even in a race. No public sign-up anywhere. The sign-up-enabled Better Auth instance is built lazily inside `setupOwner` after `ownerExists()` returned false; no module-level instance exists and a test fails on any other use. Accepted first-run risk: whoever reaches `/setup` first becomes the owner, so first runs bind to loopback (`HOST=127.0.0.1` in `.env.example`) until the owner exists.
- HTTP surface: only `POST /api/auth/sign-in/email`, `POST /api/auth/sign-out` and `GET /api/auth/get-session` are served. Every other Better Auth endpoint is in `disabledPaths` (404) and the route `src/routes/api/auth/$.ts` allowlists the three (this covers parameterized paths such as `/callback/:id`). `user.deleteUser` stays disabled.
- Authorization is server-side: every server function lists `requireAuth` (401 `unauthenticated`) unless it is in the allowlist of `apps/web/test/server-fn-guard.test.ts` (which also allowlists the only server-route files and fails the build otherwise). Public server functions map any unexpected error to HTTP 500 `internal_error` with no detail and log a redacted line (error name and short code only). Route guards (`beforeLoad`) are UX only. Ownership checks use `context.user.id`, never an id from the client (I01 adds the owner column).
- CSRF: Better Auth origin check (`trustedOrigins` = `BETTER_AUTH_URL`; a cookie-bearing request with a foreign, missing or `null` Origin is 403) and Start's automatic server-function CSRF middleware (active only while `src/start.ts` does not exist; the guard test enforces it).
- Rate limiting is enabled in every environment, in memory and per process (database storage is a recorded follow-up). `/sign-in/email` allows 10 attempts per 5 minutes per client IP (a custom rule replaces the built-in 3 per 10 s for that path; Better Auth keeps one counter per IP and path). The client IP is the single `X-Forwarded-For` value, so: the app port must never be reachable directly, Caddy must overwrite (not append) `X-Forwarded-For`, and `TRUSTED_PROXY_CIDRS` (comma-separated, validated, default empty) should list Caddy's network so a multi-hop chain resolves. With it unset, a multi-hop or missing header collapses every client into one shared bucket per path (tested under production semantics in the smoke test).
- Secrets: `BETTER_AUTH_SECRET` (min 32 characters; empty in `.env.example`; placeholders containing `replace-with` are refused) and `BETTER_AUTH_URL` (https required in production except loopback) are required in every environment (`src/config.ts`), server-only, never `VITE_`-prefixed, never logged. `BETTER_AUTH_SECRETS` (plural) must not be set: it overrides the checked secret and the app refuses to start. Do not reuse the auth secret for marketplace token encryption (a separate key, later task). The worker never imports `src/auth.ts` or `better-auth`.
- Migrations: never `drizzle-kit push`, never squash or regenerate committed migrations (`0002` is hand-written and not representable in the schema files).
- Upgrading Better Auth: pin deliberately, regenerate the schema to a temp file with `pnpm exec auth generate` and diff against `src/db/auth-schema.ts`, re-run checks and `pnpm smoke`.

## Docker stack (task F03)

Env layers: `infrastructure/docker/stack.env` (git-ignored, from `stack.env.example`, passed with `--env-file`; never the repo-root `.env`) feeds `compose.yaml`; `compose.dev.yaml` adds the host Postgres port; `compose.prod.yaml` adds required secrets and `POSTGRES_DB`; `compose.backup.yaml` adds restic. Containers run with `cap_drop: ALL`, no-new-privileges, read-only root filesystems, memory and pid limits and log rotation; Caddy is non-root on :8080 with a Host check (421). The stack does NOT have: an egress-restricted network (the `edge` network gives Caddy outbound access), real backups (restic skeleton only), production-grade limits (they are modest), or a deployable prod override (open decisions #68, #69). Never `down -v` the dev project: use `pnpm stack:down` (it refuses). `bash scripts/check.sh` includes `check:stack` and `test:stack-init`; `scripts/stack-smoke.sh` is manual.

## Working rules

- Work in thin vertical slices with executable tests; inspect files and group coherent work rather than speculative rewrites.
- Task IDs are the plan's (F01, I01, C01, M01, S01, E01, RPT01, OPS01, H01…). Milestones are the plan's phases P0–P7. Wherever the policy says `T-XXX` or `M<n>`, read these.
- The task inventory, status and evidence are GitHub Issues (label `task`) attached to GitHub Milestones (`P0`–`P7`); decisions are issues labelled `decision` (see `.claude/workflows/WORKFLOW_POLICY.md` for the exact labels and state machine). `gh issue list --label task --state open` and `gh issue list --label decision --state open` are the starting points each session; the Kanban board is https://github.com/users/jt-helsinki/projects/1. Evidence (commands run, results, commit hashes) goes in issue comments, not in a file.
- Package manager is pnpm 12.23.0, Node 26 LTS, and every dependency is pinned to an exact version (F02). Change a version deliberately, re-run `scripts/check.sh`, `pnpm smoke` and `pnpm licenses:inventory`, and commit the lockfile with it. There is no hosted CI yet (decision #76).
- Run checks with `bash scripts/check.sh` (one line per step). Use `scripts/board.sh` and `scripts/gitflow.sh` for tracker and git steps. Check the kit with `bash scripts/check-agentic-kit.sh`.
