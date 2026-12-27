# AGENTS.md — Marketplace Manager (repo: agent-007)

Single-seller inventory, marketplace-listing, sales and reporting workspace for eBay and Etsy, with Telegram photo capture. Full scope is in the four specs under `docs/`.

## Sources of truth

`docs/requirements.md` is authoritative, then `docs/architecture.md`, `docs/product-design.md` and `docs/implementation-plan.md` (the four specs). Read all four and record any conflict before coding. Preserve all four and update them together when approved scope changes. Provider, runtime and ingress findings (documented, not tested) are in `docs/feasibility.md`. Tasks, milestones and decisions are **GitHub Issues/Milestones** in this repo (`jt-helsinki/agent-007`), not markdown files; the workflow is in `.claude/workflows/WORKFLOW_POLICY.md`.

## Current state

A pnpm workspace: `apps/web` (TanStack Start + Untitled UI + TanStack DB + Drizzle on PostgreSQL), `apps/worker` (Graphile Worker), `packages/db`, `packages/domain`, `packages/integrations`, `packages/storage`, and the Docker stack (`compose.yaml` plus dev/prod/backup overrides, `infrastructure/`). Built and described in `docs/agents/`: auth, data model, product data layer and UI, media pipeline, Telegram intake, notifications, AI fixtures, marketplace accounts, listing commands and matrix, sales, reconciliation, reliability, automation, reporting, backup and operations docs, all against MOCK providers. Built but not verified against the real providers: the Etsy (E04, E04a) and eBay (E02) adapters, offered only when their app keys are set. Not built, by owner decision #170: the eBay account-deletion endpoint, so the eBay production keyset is refused in code. Not built: a real AI provider; each area lists its own gaps. Target layout: `docs/architecture.md` §2 and §4; plan: `docs/implementation-plan.md`.

Verified on one machine (arm64 macOS, Node 26 LTS, pnpm 12, Docker Desktop), with linux/amd64 run under emulation and the live Railway site smoked (H01, `docs/operations/platform-verification.md`); a real Linux host and Intel remain unverified. Two release candidates are pinned exactly, accepted in decision #71 (revisit at stable, at the latest before H01): `@tanstack/db` and `@tanstack/react-db` 1.0.0-rc.1.6, and `nitro` 3.0.261103-rc. pnpm 12 blocks dependency install scripts; the denials (including the AI-agent `skills` that TanStack packages ship) are recorded in `pnpm-workspace.yaml`, and none are approved. Tests run in a separate `marketplace_test` database on the same Docker Postgres, never against dev data.

## Target stack (from `docs/architecture.md`)

TypeScript modular monolith with separate web and worker processes. React, TanStack Start, TanStack DB (Query collections), Untitled UI React, Tailwind. PostgreSQL, Drizzle, Graphile Worker. Zod validation, Clerk (sign-in), Telegram bot, jSquash (WebAssembly image codecs; Sharp is excluded, LGPL binaries, decision #85), Vitest, Playwright. pnpm workspace. Docker Compose, Caddy, Restic.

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
- The task inventory, status and evidence are GitHub Issues (label `task`) attached to GitHub Milestones (`P0`–`P7`); decisions are issues labelled `decision` (see `.claude/workflows/WORKFLOW_POLICY.md` for the exact labels and state machine). Evidence (commands run, results, commit hashes) goes in issue comments, not in a file. Tooling pins, checks and tracker scripts: see `CLAUDE.md` (*Commands*, *Tracker*). There is no hosted CI yet (decision #76).

## Topic notes (read the file before working in that area)

These hold the per-area rules and gotchas; they are not auto-loaded. Headings inside them are the ones `CLAUDE.md` cites.

| Read | When you touch |
|---|---|
| `docs/agents/security.md` | Authentication, sessions, CSRF, rate limiting, secrets, security review and privacy. Sections: Security baseline, Security and privacy |
| `docs/agents/data-and-domain.md` | Schema, migrations, database roles, money, stock ledger, pure domain rules, sale transaction. Sections: Data model, Domain rules, Stock transaction |
| `docs/agents/worker-and-media.md` | Graphile worker, file storage, image and video pipeline. Sections: Worker, Storage, Media pipeline, Video input |
| `docs/agents/products-and-ai.md` | Product server layer and UI, AI suggestion review, AI provider fixtures. Sections: Product data layer, Product UI, AI suggestion review, AI provider |
| `docs/agents/telegram-and-notifications.md` | Telegram intake, grouping, polling, and notifications. Sections: Telegram grouping, Telegram ingress, Notifications |
| `docs/agents/marketplace.md` | Adapters, accounts and vault, listings, orders, sales, reconciliation, reliability. Sections: Marketplace adapter contract, Account management, Listing commands, Listing matrix, Delisting and quantity sync, Order ingestion, Reconciliation, Sales, Reliability, Etsy adapter |
| `docs/agents/operations.md` | Docker stack, backup, operations docs, settings, automation centre, mutation testing. Sections: Docker stack, Backup, Operations docs, Settings and operations, Automation centre, Mutation testing |
| `docs/agents/reporting.md` | Metrics, exports, report UI, saved and scheduled reports. Sections: Reporting, Report exports, Report UI, Saved and scheduled reports |
