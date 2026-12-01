# Marketplace Manager — Implementation plan

**Version 1.0 · 28 November 2026 · Proposed build roadmap**

Companions: [requirements](requirements.md), [architecture](architecture.md), [product design](product-design.md). This plan is intended for Claude Code or a conventional engineering team. No implementation, deployment or test results are implied by this document.

## 1. Execution rules

- Implement the latest TypeScript architecture only. No FastAPI, mandatory Supabase, Redis, AI agents or native mobile app.
- Read all four documents and record any conflict before coding. Requirements are authoritative; keep changes and architectural decisions in Git.
- Work in vertical slices with executable tests. Minimise AI development iterations by inspecting files, grouping coherent work, using typecheck/lint/tests and avoiding speculative rewrites.
- Runtime AI is limited to one structured product analysis/classification/content generation call per unchanged input as target; all workflows and reporting are conventional code.
- Never publish, withdraw, purchase, or otherwise mutate live marketplace accounts without explicit owner authorisation. Use mock adapters and sandbox where supported. Never fabricate API support or test results.
- Use placeholders for secrets and document blockers. Do not stop unrelated work for missing external credentials.

## 2. Repository and delivery conventions

```text
marketplace-manager/
  apps/web/                  # TanStack Start + React + Untitled UI
    src/routes/              # typed routes, server functions and endpoints
    src/features/            # products, listings, reports, operations
    src/components/          # UI components and domain patterns
    src/collections/         # TanStack DB Query collections
  apps/worker/               # Graphile Worker tasks, scheduling, Telegram polling
  packages/domain/           # state machine, contracts, deterministic rules
  packages/db/               # Drizzle schema, migrations, repositories
  packages/integrations/     # marketplace, Telegram and AI adapters
  packages/storage/          # file storage interface, filesystem adapter, image checks (not in integrations)
  packages/reporting/        # metric queries, formats, export helpers
  packages/config/           # validated config, logging, shared types
  infrastructure/
    docker/                  # multi-stage Dockerfiles, compose config
    proxy/                   # Caddyfile
    backup/                  # backup, verify, restore, retention scripts
  tests/fixtures/            # sanitised API responses, image fixtures
  tests/integration/         # real PostgreSQL, contract and recovery tests
  tests/e2e/                 # Playwright browser journeys
  docs/                      # these four specs, ADRs, runbooks
  compose.yml
  compose.dev.yml
  compose.prod.yml
  compose.backup.yml
  .env.example
  README.md
  package.json
  pnpm-workspace.yaml
  pnpm-lock.yaml
```

Use pinned Node LTS and package manager versions, strict TypeScript, shared lint/format rules, reproducible builds and dependency lockfile. Prefer pnpm workspace; no monorepo orchestration tool unless needed. Use same source/packages in web and worker images. CI jobs: install frozen lockfile, lint, typecheck, unit tests, PG integration, build, browser smoke; separate ARM64/AMD64 build/test evidence. No real credentials in CI fixtures.

## 3. Dependency and configuration gates

Verify current official API documentation and licenses during implementation, including [Untitled UI](https://github.com/untitleduico/react), [TanStack Start](https://tanstack.com/start/latest), [TanStack DB](https://tanstack.com/db/latest), Graphile Worker, Drizzle, Better Auth, Docker, Telegram, eBay, Etsy. Pin compatible versions only after working spike. Confirm TanStack DB query collection mutation/reconciliation APIs; verify SSR isolation, server route callbacks and production Node build. Test UI component license and accessibility. Verify Sharp, PostgreSQL, Caddy, Restic and optional browser runtime on ARM64 and AMD64; document actual test environment and any emulation. Prefer CSV/XLSX plus printable PDF via supported renderer if headless browser support complicates cross-platform builds.

Required config groups: APP_URL, deployment environment, database connection, storage paths, session secret, token encryption key, Telegram token/allowlist/mode, AI provider/key/model/budget, marketplace OAuth app credentials/redirects/environment, sync intervals, reporting timezone/currency, Restic repository/password/backup targets, heartbeat endpoint. Actual variable names chosen in config schema, documented in `.env.example` without secrets. Fail fast for missing required core config; disabled optional integrations must not prevent local startup. Store account tokens encrypted and outside client payloads. Separate sandbox and production credentials and databases.

## 4. Phased delivery backlog

Each phase has exit criteria. Do not progress to live exposure until reliability and recovery gates are met. Phases are sequenced by dependencies, not fixed time estimates.

### P0 — Foundation and compatibility spike

| Task | Deliverable / acceptance |
|---|---|
| F01 Stack spike | TanStack Start production build with Untitled UI component, TanStack DB Query collection and typed server function connected to PostgreSQL; optimistic draft mutation and rollback demonstrated. |
| F02 Repository and CI | Workspace, scripts, lockfile, lint/typecheck/test/build CI; version pinning and license inventory. |
| F03 Containers | Web, worker, PG, Caddy, backup service skeleton; persistent volumes, private networking, health checks; start locally with one documented command. |
| F04 Security baseline | Owner bootstrap, auth/session, route guards, ownership checks, secrets config, CSRF strategy; unauthorised requests fail. |
| F05 ADR and external feasibility | Confirm target Mac runtimes, provider registration/scope/eligibility, callback needs, backup location and AI privacy; document blockers and mock fallback. |

Exit: build and real PG round trip on at least one declared local environment; target architecture gaps explicitly tracked. No assumption that an image build alone proves macOS support. (N01–N10)

### P1 — Core inventory and persistent jobs

| Task | Deliverable / acceptance |
|---|---|
| I01 Database | Executable migrations for workspace, products, images, revisions, listings, accounts, sales, stock movements, events, jobs, AI, reports, audit; indexes and constraints. |
| I02 Domain rules | Product/listing states, inventory invariants, revision approval, idempotency keys, monetary decimals, transaction tests. |
| I03 Storage | Private originals and derivatives, atomic file write/finalise, checksums, authorisation, cleanup policy, fixture image processing. |
| I04 Worker | Graphile Worker task registry, transaction-safe job enqueue or outbox, retry/backoff/priority, application job ledger and restart tests. |
| I05 Product UI | Overview shell, Products table, filters, TanStack DB collections, detail editor, image gallery, manual create/edit, audit history. |
| I06 Backup baseline | Restic local/off-site config, pg_dump/restore scripts, data manifest, first restore drill before valuable product data. |

Exit: manual UNLISTED creation, editing, approval revision and restart persistence without AI or marketplaces; backup/restore tested in isolated environment. (R04–R10, R23, R28, R30)

### P2 — Telegram capture and AI suggestions

| Task | Deliverable / acceptance |
|---|---|
| C01 Telegram ingress | Allowlist, default long polling local, persist update before cursor acknowledgement; optional verified webhook mode. |
| C02 Submission grouping | Album IDs, persisted completion timer, `/done`, `/cancel`, title parser, add images, duplicate/out-of-order/restart tests. |
| C03 Media pipeline | Download, validate limits, private original/derivatives, retry, photo count, late-arrival handling; acknowledge only persisted state. |
| C04 AI provider | Configurable multimodal provider interface, strict output schema, hash/cache, durable claim, bounded retries, usage tracking, no tools or operational permissions. Built with the FIXTURE provider only (owner decision on #15, 2026-11-30): registry keyed by `AI_PROVIDER`, no real adapter, no key, no network; a real adapter is a later task (decision #107). |
| C05 Review UI | Suggested vs manual data, per-field apply, verification warnings, regenerate rules, AI disabled/manual fallback. |
| C06 Notifications | Templated product received, AI ready/failed, review link; deduplicated and no secrets. |
| C07 Capture sessions | `/new [title]` session for a new product: several single photos and albums join one product until `/done`, `/cancel`, `/new` or the window lapses (finalises); `/end` ends an `/add` session; tests on real PostgreSQL and the fake Bot API. Added after the first live run. |

Exit: J1 passes, including duplicate album events, restart mid-upload, disabled AI, unchanged-cache and manual edit preservation. First end-to-end usable milestone. (R01–R08, R29, N04)

### P3 — Marketplace framework and management UI

| Task | Deliverable / acceptance |
|---|---|
| M01 Adapter contract | Capability manifest, account scope, auth, validation, taxonomy, listing operations, orders, reconcile; normalized result/error types. Built as the pure package `packages/integrations` (`@marketplace/integrations`: manifest and registry, capability-gated `callOperation`, closed error vocabulary with redaction, zod schemas, `assertAdapterContract` skeleton); the contract is in `docs/marketplace-adapters.md`. The behavioural contract suite is M02. |
| M02 Mock provider | Simulated success, timeout after write, rejected fields, pagination, rate limits, duplicate orders; reusable contract test suite. Built in `packages/integrations`: `@marketplace/integrations/mock` (deterministic in-memory provider `mock`, injected clock and seeded ids, scenario script for faults, inspectable and resettable remote state) and `@marketplace/integrations/suite` (`runAdapterContractSuite({ describe, it }, harness)`, which every later provider runs; proven to fail on broken adapters). Mutation baseline recorded (`docs/mutation-testing.md`). See `docs/marketplace-adapters.md` (*Mock provider and contract suite*). |
| M03 Account management | Dynamic provider catalog, OAuth flow/state, encrypted credentials, token refresh locks, policies, connection health, sandbox/live distinction. |
| M04 Listing matrix | Dynamic account columns, flat view, inherited/overridden fields, desired vs observed state, validation and approval snapshots. |
| M05 Commands | Per-account publish/update/delist jobs, per-target bulk preview/results, idempotency, stale revision and zero-stock guards. |
| M06 Extensibility | Second mock provider with different capabilities; no changes to core inventory; adapter author guide and sample. |

Exit: J7 passes using mock providers; partial publication success and ambiguous timeout tests pass; matrix reflects confirmed state only. (R09–R16, R21–R23)

### P4 — Sales engine and remote reconciliation (mock first)

| Task | Deliverable / acceptance |
|---|---|
| S01 Order ingestion | Persist verified events, cursor with overlap, unique account/order/line identity, normalized finance/order statuses and unmatched orders. |
| S02 Stock transaction | Lock product, insert unique stock movement, preserve both conflicting orders, set SOLD at exhaustion, atomic high-priority jobs. |
| S03 Delisting/quantity sync | Withdraw all other active or pending listings; reconcile unknown writes; prevent delayed publish from reactivating sold item; partial-stock quantity updates. |
| S04 Reconciliation | Compare observed vs desired, detect orphan/external edits, explicit resolve/adopt, no blind import or writes. |
| S05 Sales UI | Orders, fees/refunds, manual sales, adjustments, conflicts, cancellation/restock safeguards, audit trail. |
| S06 Reliability | Critical priority, rate limit handling, stale sync alerts, retry ledger, lock/concurrency tests, crash/replay tests. |

Exit: J2–J4 pass with mocks in both directions; no duplicate decrement or negative stock; race between publication and sale tested; no false confirmation. (R13–R24, N05/N12)

### P5 — eBay and Etsy integration

| Task | Deliverable / acceptance |
|---|---|
| E01 eBay prerequisites | Confirm developer access, seller OAuth scopes, site, location, business policies, categories/required item specifics, sandbox setup. |
| E02 eBay adapter | Inventory/offer lifecycle, image association, publish/update/withdraw, orders and reconciliation using verified official API. |
| E03 Etsy prerequisites | Confirm app access, shop identity, OAuth/PKCE requirements, taxonomy, shipping profiles, listing eligibility and supported events. |
| E04 Etsy adapter | Draft/image upload/activation, update/deactivate, receipts, inventory sync, reconciliation with verified APIs. |
| E05 Contract tests | Sanitised fixtures, rate limits, token expiry, invalid scopes, page cursors, ambiguous create recovery, webhook replay/auth tests. |
| E06 Provider verification | Execute sandbox tests where possible; for unavailable sandbox document mock coverage and plan explicitly approved controlled live test. |

Exit: adapter capabilities mapped to actual official API and test evidence; both providers pass supported contract tests. Do not declare live readiness if approvals/credentials missing. No unapproved live mutations. (R11–R22)

### P6 — Reporting and operations

| Task | Deliverable / acceptance |
|---|---|
| RPT01 Metric catalog | Versioned SQL definitions for revenue, contribution, inventory valuation/age, sell-through, listing coverage, fees/refunds and operations; exact decimals, missing data. |
| RPT02 Report UI | Filters, charts, drilldown tables, currency/date basis, as-of timestamp, TanStack DB status collection, authorised report queries. |
| RPT03 Exports | CSV, XLSX, PDF summary with metadata, formula injection protection, private files, expiry, background generation. |
| RPT04 Saved/scheduled reports | SHOULD: saved filters, recurrence/timezone, job history, notification and authorised download. |
| OPS01 Automation centre | Job history, errors, safe retry, sync lag, alerts, correlation IDs, status dashboard. |
| OPS02 Settings and backup UI | AI usage, account settings, storage/backup status, heartbeat, recovery mode banner. Built: `/settings` (worker heartbeat, Telegram status, backup status from `settings['backup.status']` written by `scripts/backup.sh`, notification chat id editor, AI usage, storage, account) and an app-wide attention banner (worker stale, Telegram 401/409, backup failed or over 48 h, `recovery.mode` reserved for H03). Left out: password change, AI provider setup, real recovery mode (H03). |

Exit: J5 passes using known financial fixtures including refunds, mixed currencies, missing cost/fees; exported amounts match server queries; no AI calls. (R24–R34, N14)

### P7 — Hardening, cross-platform and controlled pilot

| Task | Deliverable / acceptance |
|---|---|
| H01 Cross-platform | Test macOS Apple Silicon, Intel macOS and Linux where available; report exact environment, native/emulated images and unsupported combinations; cloud deployment smoke. |
| H02 Backup recovery | Local and encrypted off-site backup, retention, integrity checks, restore to different architecture/host, verify credential and image recovery. |
| H03 Recovery mode | External writes disabled, overlap order fetch, reconciliation and explicit resume; J6; record measured RPO/RTO. |
| H04 Security and privacy | Threat model review, ownership, CSRF, webhook verification, secret rotation, upload limits, export authorization, buyer PII retention. |
| H05 Quality and load | Accessibility and responsive tests, 10k product/30k listing fixture performance, queue and sync latency, failure injection. |
| H06 Operations docs | Setup, credential registration, Mac boot/sleep/network, Linux/cloud, upgrades, backup/restore, troubleshooting, adapter guide. |
| H07 Pilot | Owner-approved minimal real listings and monitored sale/delist workflow, rollback plan, manual marketplace fallback. |

Exit: production readiness checklist signed by owner; unresolved critical gaps block automated live publication. External permissions, actual remote delisting latency, Mac restart/login behaviour and recovery targets must be measured rather than assumed. (N06–N16)

## 5. Testing and quality matrix

| Test layer | Required scenarios |
|---|---|
| Unit | Caption parser, status machine, eligibility/validation rules, price/decimal calculations, AI hash and schema, retry decisions, metric formulas |
| Database integration | Constraints, transactions, row locks, atomic job enqueue, stale revision, unique order lines, duplicate events, concurrent orders, crash replay |
| Adapter contract | Auth refresh, capabilities, required fields, pagination, rate limits, timeout after effect, reconciliation, unsupported operations, sandbox/live boundary |
| Worker integration | Restart, lease/claim recovery, priorities, bounded retries, late publication after sale, unknown remote state, schedule overlap |
| Browser E2E | Capture review, product edit, account matrix, partial failure, sold/delist, reports/export, jobs/retry, recovery banner, access denial |
| Backup/restore | DB and files consistent, secrets recoverable, isolated restore, cross-platform migration, no writes on restore, order overlap |
| Security | Unauthorised Telegram ID, webhook spoof/replay, CSRF, XSS, SQL injection, malicious captions/images, unsafe downloads, secret redaction |
| Performance | Paginated 10k/30k fixture, report jobs, media upload, worker latency and provider-throttle simulation |

Tests must not depend on AI outputs being byte-identical. Mock model responses for deterministic tests; optional manually authorised live quality evaluation uses limited calls and tracks cost. Use test data only. CI must fail on type errors, failed mandatory tests or build failure. Record flaky/external tests separately. Trace every requirement ID to one or more tests or documented manual verification.

## 6. Deployment and operational plan

Local development: Docker Desktop or Colima on macOS, Docker Engine on Linux; compose development override, seed fictional data, mock providers, AI disabled by default. Production: same source and image contracts, pinned versions, persistent volumes, no published database ports, Caddy HTTPS where needed, LAN/VPN dashboard preferred. Telegram long polling and order polling avoid public ingress where supported; callback/webhook endpoints may still require provider-approved reachable URLs. Document DNS/TLS/tunnel configuration only when necessary. Use separate staging DB and accounts. Mac host must not sleep; test auto-start after reboot including login/FileVault constraints and external disk mount availability. Optional cloud VPS uses same configuration approach.

Document operator commands, with final actual scripts in repo: compose build/up, migration, owner bootstrap, seed development, run worker, backup now, verify backup, restore in recovery mode, reconcile, explicit resume, upgrade and rollback. Backups hourly/daily, integrity weekly, isolated restore monthly, pre-upgrade snapshot. Use Restic separate disk and encrypted off-site; maintain independent recovery keys and provider deletion protection. Run backup without Docker socket. External heartbeat recommended because stopped local host cannot notify. Do not present backup as continuous availability.

## 7. External prerequisites and blockers

| Dependency | Needed before | Fallback while blocked |
|---|---|---|
| Telegram bot token and authorised IDs | Real capture test | Mock update fixtures, manual creation |
| AI API key/model/privacy decision | Real analysis test | Structured fixture, manual editing |
| eBay developer and seller account permissions | eBay integration pilot | Mock adapter/sandbox where accessible |
| Etsy developer and shop permissions, product eligibility | Etsy integration pilot | Mock adapter, no live publication |
| Seller site, currency, policies, tax/fee basis | Production listing/report configuration | Configurable EUR/timezone defaults and fixture reports |
| Reachable callback/webhook URL if provider requires | Relevant OAuth/events | Polling where supported; document actual limits. eBay's account-deletion endpoint has no polling fallback (`docs/feasibility.md` §3) |
| Separate backup disk/NAS, off-site storage and keys | Production readiness | Local test repositories; no claim of off-site protection |
| Target Mac Intel/ARM hardware or CI runners | Full compatibility sign-off | Build representative images, label unverified platform |

No exact hosting or AI costs promised. Estimate after measuring product photo volume, usage, backup retention and chosen provider pricing. No calendar estimate without staffing, access and implementation evidence.

## 8. Definition of done and progress reporting

A feature is done when implemented, version-controlled, tested, documented, secure, operationally observable and consistent with requirements. Provider-dependent features must distinguish mocked, sandbox-tested and live-tested. Document known limitations, unsupported capabilities and manual remediation. Record phase/task ID, requirement IDs, status, test command/result, commit, external blockers and next action as comments on that task's GitHub issue (tracker: see `.claude/workflows/WORKFLOW_POLICY.md`). No invented results.

Production gate: J1–J7 verified at appropriate levels; owner authentication and access control; no mandatory AI dependency; marketplace API authorisation verified; cross-market stock and sale race tests; report fixture parity; encrypted off-site restore evidence; actual platform test matrix; safe upgrade/rollback; owner approved live pilot. If a platform or external service is unavailable, report that limitation explicitly rather than silently marking done.

## 9. Instructions for the implementing coding agent

Start with P0, read all specifications, write concise ADRs for deviations, create repository skeleton and run compatibility spike. Then complete P1 and P2 in coherent tested increments. Keep task issues and their comments current and never regenerate working modules unnecessarily. Prefer official docs, executable source/configuration and tests over extensive speculative prose. Do not request input on routine reversible defaults; ask only for consequential business decisions or necessary credentials. Keep all runtime operations deterministic; isolate one AI analysis service; make new marketplaces capability-driven adapters. Preserve all four specs and update them together when approved scope changes.
