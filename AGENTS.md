# AGENTS.md — Marketplace Manager (repo: agent-007)

Single-seller inventory, marketplace-listing, sales and reporting workspace for eBay and Etsy, with Telegram photo capture. Full scope is in the four specs under `docs/`.

## Sources of truth

`docs/requirements.md` is authoritative, then `docs/architecture.md`, `docs/product-design.md` and `docs/implementation-plan.md` (the four specs). Read all four and record any conflict before coding. Preserve all four and update them together when approved scope changes. Provider, runtime and ingress findings (documented, not tested) are in `docs/feasibility.md`. Tasks, milestones and decisions are **GitHub Issues/Milestones** in this repo (`jt-helsinki/agent-007`), not markdown files; the workflow is in `.claude/workflows/WORKFLOW_POLICY.md`.

## Current state

F01 (stack spike) replaced the Vite template with a pnpm workspace: `apps/web` is TanStack Start + Untitled UI + TanStack DB + Drizzle on PostgreSQL, with one throwaway `spike_draft` table that task I01 replaces. Everything else in the specs is still unbuilt. The target layout is `docs/architecture.md` §2 and §4; the plan is `docs/implementation-plan.md`. Verified on one machine only (arm64 macOS, Node 26 LTS, pnpm 12); Intel and Linux remain unverified until H01. Two dependencies are release candidates and are pinned exactly, accepted as exceptions in decision #71 (revisit at stable, at the latest before H01): `@tanstack/db` and `@tanstack/react-db` 1.0.0-rc.1.6, and `nitro` 3.0.261103-rc. The Node line to pin is 26 LTS. pnpm 12 blocks dependency install scripts; the denials (including the AI-agent `skills` that TanStack packages ship) are recorded in `pnpm-workspace.yaml`, and none are approved.

Known spike shortcuts, each owned by a task (details in that task's issue): the schema, db client and data functions live in `apps/web` and move to `packages/db` and `packages/domain` in I01; the server functions are unauthenticated and collections are module-level singletons (safe only because the data routes are `ssr: false`), both fixed in F04; the dev compose file is Postgres only (F03). Tests run in a separate `marketplace_test` database on the same Docker Postgres, never against the dev data.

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

## Working rules

- Work in thin vertical slices with executable tests; inspect files and group coherent work rather than speculative rewrites.
- Task IDs are the plan's (F01, I01, C01, M01, S01, E01, RPT01, OPS01, H01…). Milestones are the plan's phases P0–P7. Wherever the policy says `T-XXX` or `M<n>`, read these.
- The task inventory, status and evidence are GitHub Issues (label `task`) attached to GitHub Milestones (`P0`–`P7`); decisions are issues labelled `decision` (see `.claude/workflows/WORKFLOW_POLICY.md` for the exact labels and state machine). `gh issue list --label task --state open` and `gh issue list --label decision --state open` are the starting points each session; the Kanban board is https://github.com/users/jt-helsinki/projects/1. Evidence (commands run, results, commit hashes) goes in issue comments, not in a file.
- Package manager is pnpm 12.23.0, Node 26 LTS, and every dependency is pinned to an exact version (F02). Change a version deliberately, re-run `scripts/check.sh`, `pnpm smoke` and `pnpm licenses:inventory`, and commit the lockfile with it. There is no hosted CI yet (decision #76).
- Run checks with `bash scripts/check.sh` (one line per step). Use `scripts/board.sh` and `scripts/gitflow.sh` for tracker and git steps. Check the kit with `bash scripts/check-agentic-kit.sh`.
