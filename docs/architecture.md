# Marketplace Manager — Architecture

**Version:** 1.0 · **Status:** Proposed implementation baseline · **Date:** 28 November 2026

Companion documents: [requirements](requirements.md), [product design](product-design.md), [implementation plan](implementation-plan.md). Requirements take precedence over implementation suggestions. All four documents supersede the earlier Python architecture. No software has yet been built or tested.

## 1. Architectural decisions

| ADR | Decision | Rationale / trade-off |
|---|---|---|
| A01 | TypeScript modular monolith with separate web and worker processes | One language, shared contracts; separate long-running jobs from HTTP requests without microservices. |
| A02 | React + TanStack Start, Untitled UI React | Required UI stack; Start runs a Node server, not just static hosting. |
| A03 | TanStack DB with TanStack Query collections | Reactive local views; PostgreSQL is authoritative; no mandatory sync platform. |
| A04 | PostgreSQL + Drizzle ORM, SQL for transactional invariants | Durable state, monetary accuracy, concurrency and migrations. |
| A05 | Graphile Worker + PostgreSQL | Durable scheduled jobs without Redis or an external broker; explicit task code and tests. |
| A06 | Private filesystem storage initially, optional S3 adapter | Simple local deployment; storage interface enables migration. |
| A07 | Telegram bot, long polling by default locally | No public ingress needed for capture; webhook mode optional. |
| A08 | Marketplace adapters and capability registry | Extensible channels/accounts, no marketplace-specific logic in core inventory. |
| A09 | Single bounded multimodal request per new product by default | AI suggests content; deterministic application controls every operational decision. |
| A10 | Docker Compose, macOS ARM64/AMD64 and Linux | Portable runtime; off-site backups; cloud optional. |
| A11 | Single seller/workspace initially; account-scoped records | Avoid premature multi-tenant complexity; retain ownership boundaries. |
| A12 | Server-generated reports and exports | Reproducible financial metrics, independent of loaded UI rows and AI. |

FastAPI, mandatory Supabase, Redis, Kubernetes, native mobile app and AI agents are excluded. Use additional services only with a documented need.

## 2. Technology selection

| Layer | Selection |
|---|---|
| UI | React, Untitled UI React (MIT open-source components), Tailwind CSS, React Aria as used by component library |
| Full stack | TanStack Start, Router, Vite, Node.js LTS |
| Data layer | TanStack DB, React Query, Query DB collections; Table, Form, Virtual; Pacer when useful; Devtools development only |
| Validation | Zod or compatible Standard Schema; shared domain contracts |
| Authentication | Clerk (`@clerk/tanstack-react-start`, decision #158, task H12; supersedes the Better Auth choice of decision #74 made in the foundation spike) |
| Data | PostgreSQL, Drizzle, SQL migrations |
| Jobs | Graphile Worker; job ledger owned by application |
| Telegram | Telegraf or official Bot API client, adapter boundary |
| Images | jSquash (WebAssembly codecs, Apache-2.0; not Sharp, whose libvips binaries are LGPL, decision #85); private originals, processed variants, thumbnails |
| Reports | SQL views/queries, Recharts, CSV writer, ExcelJS; PDF print template / Playwright if compatible |
| Deployment | Docker Compose, Caddy, Restic, pg_dump/pg_restore |
| Testing | Vitest, PostgreSQL integration tests, Playwright, adapter contract tests |

Pin compatible versions and lockfile after a real build on target architectures. Do not assume all libraries or images work natively on Apple Silicon. Untitled UI components are copied into the codebase as appropriate; retain license notices, avoid paid assets unless licensed. TanStack DB API maturity and compatibility must be proven with a small vertical slice before committing to specific package versions.

## 3. System context

```mermaid
flowchart LR
  Phone[Telegram on phone] <-->|Bot API| TG[Telegram service]
  Browser[Browser] --> Proxy[Caddy]
  subgraph Host[Local macOS or Linux / optional cloud host]
    Proxy --> Web[TanStack Start web server]
    Web --> Core[Domain services and repositories]
    Core --> PG[(PostgreSQL)]
    Core --> Files[(Private file storage)]
    PG --> Worker[Graphile Worker process]
    Worker --> PG
    Worker --> Files
    Backup[Restic and database export] --> PG
    Backup --> Files
  end
  TG <--> Worker
  Worker <--> AI[Multimodal AI provider]
  Worker <--> EBay[eBay API]
  Worker <--> Etsy[Etsy API]
  Worker <--> Future[Future marketplace adapters]
  EBay -. supported webhooks .-> Proxy
  Etsy -. supported webhooks .-> Proxy
  Backup --> Local[Separate drive / NAS]
  Backup --> Offsite[Encrypted off-site repository]
```

The web process owns sessions, server functions, server routes and the UI. The worker owns ingestion, scheduled polling, image processing, AI, publishing, delisting, reconciliation, report jobs and notifications. Both import the same domain modules. Incoming events are durably stored before acknowledgement; jobs reference database IDs rather than large payloads or credentials.

## 4. Repository and boundaries

```text
marketplace-manager/
  apps/web/                 # Start routes, server functions, server routes, UI
  apps/worker/              # task registry, schedules, Telegram polling
  packages/domain/          # pure rules, state machine, money, contracts
  packages/db/              # Drizzle schema, repositories, migrations, SQL
  packages/integrations/    # marketplace, messaging and AI adapters
  packages/storage/         # file storage interface, filesystem adapter, image checks (storage adapters live here, not in integrations)
  packages/reporting/       # metric definitions and exports
  packages/ui/              # Untitled UI components, tokens, shared patterns
  packages/config/          # validated environment and settings
  infrastructure/          # Dockerfiles, Caddy, backup scripts
  tests/                    # integration, contract, E2E, fixtures
  docs/                     # architecture, requirements, design, plan, runbooks
  compose.yaml
  compose.dev.yaml
  compose.prod.yaml
  compose.backup.yaml
  .env.example
  pnpm-workspace.yaml
  pnpm-lock.yaml
```

Domain modules: catalog, media, inventory, listing, marketplace accounts, orders, finance, reporting, jobs, identity, audit. Domain has no React or provider dependencies. Integration code translates external formats into domain contracts. Repositories control database access. Avoid circular imports. Use one shared image for web/worker where practical, with separate entry commands; PDF/browser dependencies may be isolated into an optional report image if needed.

## 5. Data model

All business records are workspace-scoped, UUID keyed, with UTC timestamps. Monetary values use exact decimal or integer minor units with explicit ISO currency; quantities are integers. Use optimistic version numbers on editable records. Never use floating point for financial calculations.

```mermaid
erDiagram
 WORKSPACE ||--o{ PRODUCT : owns
 WORKSPACE ||--o{ MARKETPLACE_ACCOUNT : connects
 PRODUCT ||--o{ PRODUCT_IMAGE : contains
 PRODUCT ||--o{ AI_GENERATION : receives
 PRODUCT ||--o{ LISTING : offered_as
 MARKETPLACE_ACCOUNT ||--o{ LISTING : hosts
 LISTING ||--o{ LISTING_REVISION : versions
 MARKETPLACE_ACCOUNT ||--o{ CUSTOMER_ORDER : receives
 CUSTOMER_ORDER ||--|{ ORDER_LINE : contains
 PRODUCT ||--o{ ORDER_LINE : allocated_to
 LISTING o|--o{ ORDER_LINE : references
 PRODUCT ||--o{ INVENTORY_MOVEMENT : records
 CUSTOMER_ORDER ||--o{ FINANCIAL_ENTRY : incurs
 MARKETPLACE_ACCOUNT ||--o{ INCOMING_EVENT : receives
 WORKSPACE ||--o{ REPORT_RUN : requests
 WORKSPACE ||--o{ JOB_RECORD : monitors
```

| Table | Important fields and rules |
|---|---|
| workspaces, users, memberships, sessions | owner role, optional future operator/viewer; unique membership |
| products | sku unique/workspace, original_title, approved title/description/keywords, category, condition, attributes JSONB, cost/default price/currency, location, on_hand, reserved, status, review_status, version, timestamps |
| product_images | product_id, immutable storage key, sha256, mime, bytes, order, primary, upload_state, variants; one primary per product |
| ai_generations | product_id, input_hash, provider/model, prompt_version, schema_version, raw/validated suggestions, usage/cost, status, timestamps; unique successful result per scoped input key |
| marketplace_accounts | provider_key, external account/shop ID, region/site, environment, credential reference, capabilities, enabled, last_sync, health; unique provider/account/environment |
| listings | product_id, account_id, external listing/offer IDs, category, desired state, observed state, operation state, desired qty, observed qty, price/currency, overrides, last_error, last_seen, version; one managed listing per product/account in MVP |
| listing_revisions | listing_id, product version, immutable approved payload, schema version, approved_by/at, payload hash |
| listing_external_refs | historical external IDs and offer IDs; unique account/type/reference; resolves delayed orders after relisting |
| customer_orders, order_lines | account/external order ID; external line ID unique per account/order; quantity, price, payment/cancellation/fulfilment states, product match nullable until resolved; preserve unmatched orders |
| inventory_movements | product, signed on_hand/reserved deltas, reason, source line/event, idempotency key, timestamp; immutable ledger |
| financial_entries | order/line, account, type (revenue, fee, refund, shipping, tax, adjustment), currency, exact amount, effective date, source and completeness |
| category_mappings, shipping_profiles | account-specific taxonomy IDs, rules, versions, required fields, refresh timestamp |
| telegram_submissions, telegram_messages | sender/chat/media_group, submission state, message/update unique keys, caption, file IDs, timestamps, finalisation key |
| incoming_events, sync_cursors | source/account/event key, verified payload or redacted subset, processing status; cursor and overlap window |
| operation_intents, job_records, outbox | operation key, target, revision, attempts, status, errors, timestamps, queue reference; outbox durable transaction handoff if needed (I04: not used; `job_records` is written with Graphile's `add_job` in the same transaction) |
| report_definitions, report_runs | filters, metric version, schedule, result key, checksum, status, owner, data_as_of |
| audit_logs, notifications, settings | actor/action/target, redacted change, correlation ID, delivery state, typed settings |

Use indexes on workspace/status, SKU, listing/account state, external refs, order date/account, job status/priority, event dedup keys. Enforce nonnegative physical stock and reservations, valid currency/quantity, uniqueness of sale movement keys. Store unfulfilled excess orders separately as conflicts instead of negative stock. No destructive cascade from products to sales or finance. Archive rather than delete products with history. Record initial stock and manual adjustments in ledger. Define `available = on_hand - reserved` with nonnegative constraints and a periodic ledger reconciliation.

## 6. State model and concurrency

```mermaid
stateDiagram-v2
 [*] --> UNLISTED
 UNLISTED --> LISTED: first confirmed active listing
 LISTED --> UNLISTED: all listings confirmed inactive and stock available
 UNLISTED --> SOLD: confirmed sale exhausts stock
 LISTED --> SOLD: confirmed sale exhausts stock
 SOLD --> UNLISTED: explicit approved restock; remote state verified
```

Product lifecycle is business state, not job state. `SOLD` means committed sale exhausted available inventory; pending reservations may temporarily make stock unavailable without asserting a completed sale. Decision A19: `SOLD` is set only when a committed sale leaves nothing physically on hand (`on_hand = 0` after the sale); units on hand that are all reserved leave the status unchanged with `available = 0`, and become available again, with no manual restock, if the reservations end. Preserve separate inventory availability and synchronisation flags. If a sold product still has active remote listings, keep SOLD and display critical exposure. Do not mark UNLISTED when remote state is unknown; display last confirmed state and uncertainty.

Listing dimensions: desired (active/inactive), observed (unknown/draft/active/inactive/sold), operation (idle/publishing/updating/delisting/failed), plus error, last observed time, and drift flag. Derived display state may be Publishing, Active, Delisting, Delisted, Failed, Sold, Unknown or Drift. AI and review states are independent. Approval is bound to a revision; material edits invalidate approval. An active listing keeps its last published revision until updated explicitly.

### Sale transaction

1. Verify and normalise order event; upsert order/line using account-scoped IDs. Determine stock commitment according to adapter-specific verified order status, not merely webhook receipt. Pending qualifying orders may reserve stock; paid/committed order converts reservation to sale once.
2. Lock product row (`SELECT FOR UPDATE`); deduplicate movement by source line and transition; update on_hand/reserved. If insufficient stock, retain entire order, create conflict, allocate only available units and alert. Do not silently discard second sale.
3. Recalculate availability/status, persist audit, mark desired listing quantity or inactive on all relevant accounts, enqueue priority delist/update intents in the same transaction using supported Graphile SQL enqueue or transactional outbox. (Decided in I04: Graphile SQL `add_job` plus the `job_records` ledger row in the same transaction, through `enqueueJob`; the outbox is not used. See `docs/worker.md`.)
4. Commit before external calls. Workers recheck current product version, stock, desired state and account health before side effects; use per-product/account serialisation or fenced operations. Late publish completion must be reconciled and immediately withdrawn if sold.
5. Confirm remote result through API; retry temporary failures; mark uncertain timeouts for reconciliation before any create retry. Notify and expose failures. Cancellation/refund updates finance and order state; explicit restock approval required.

Built in S02 (`docs/data-model.md`, *Sale transaction*): steps 1 to 3 as one transaction (`commitSale`), the line id as the key, the conflict row plus a critical notification for an excess order, `desired_quantity` as the recorded quantity need (the quantity-sync handler is S03) and critical `listing.delist` jobs for every other active or pending listing when nothing is available. `products.version` is not bumped by a sale.

Exactly-once remote effects cannot be guaranteed. Implement at-least-once processing plus idempotent local writes, provider idempotency where supported, persisted external references and remote reconciliation. Cross-channel simultaneous sale risk remains even with locks; UI warns on shared quantity-one inventory. Optional exclusive-channel mode prevents intentional cross-listing of scarce stock. No guarantee of atomic cross-marketplace stock.

## 7. Marketplace adapter system

```ts
// Built in task M01 (packages/integrations, docs/marketplace-adapters.md). Every operation returns Promise<Result<T>>; only manifest and
// checkHealth are mandatory, the rest are implemented exactly when the manifest declares them. Core calls adapters through callOperation.
interface MarketplaceAdapter {
  manifest: CapabilityManifest;                  // key, version, operations, limits, auth, taxonomy, orders, rate limit hints
  checkHealth(ctx, {}): Result<ConnectionHealth>;
  beginAuth?(ctx, input): Result<AuthStart>;  completeAuth?(ctx, input): Result<AuthGrant>;  refreshAuth?(ctx, {}): Result<AuthRefresh>;
  validateListing?(ctx, draft: ListingDraft): Result<ValidationReport>;
  searchCategories?; getCategory?; getCategoryAttributes?; getConditions?; getPolicies?;
  createListing?; updateListing?; endListing?; relistListing?; setPrice?; setQuantity?;   // idempotencyKey + expectedRemoteRevision
  getListing?(ctx, { ref }): Result<RemoteListing>;
  listOrders?(ctx, { page, updatedSince }): Result<Page<NormalizedOrder>>;  getOrder?;
  reconcileListings?; reconcileOrders?;          // observed remote state for comparison with desired state
}
```

`AccountContext` carries a credential REFERENCE (secrets stay in the credential vault the adapter is built with, M03, `docs/credential-vault.md`). Errors use a closed code vocabulary (`timeout_after_write` means the outcome is unknown: reconcile, never retry blindly). Draft names that differ from this contract: `ensureDraft`/`publish`/`deactivate` became `createListing` (with `publish`), `endListing` and `relistListing`; `getTaxonomy` became five lookups; `listListings`, `verifyEvent` and `listFinancialEntries` are not in the contract yet (they arrive with the first provider that needs them, additively; `reconcileListings` covers observed state by id).

Capabilities describe supported listing modes, inventory update, image upload, OAuth, taxonomy, webhook topics, order polling, fee retrieval, bulk actions, currency/site, and validation schema. Unsupported operations disabled in UI and rejected server-side. Adapter handles limits, auth, pagination, mapping, provider error categories and remote identifiers. Registry is trusted code registered at build/deploy time. Adding a new account uses settings UI; adding a genuinely new provider requires an adapter, capability manifest, tests and redeployment—not arbitrary executable code uploaded through browser. UI renders generic fields plus schema-driven account-specific fields; exceptional components allowed via registered code. Manual channel adapter (optional later) can track external URLs and manual sales with no false automation claims.

### Initial providers

- eBay: Inventory API inventory item/offer/publish/withdraw, Account policies and locations, Taxonomy aspects, Fulfillment orders, notifications if authorised. Fixed price initially. Store offer ID separately from listing ID; preserve old references. Existing listings not created through Inventory API may require migration or another supported method; never assume all can be adopted automatically.
- Etsy: Open API v3 draft, image upload, activate/deactivate, listing inventory, taxonomy, shop receipts and supported webhooks. Verify eligibility (handmade/design, vintage, permitted supplies etc.), required fields, shipping/profile policies, app access and permissions. Do not auto-assert vintage age or provenance.
- Future adapters: Shopify, WooCommerce, other services only after API and seller permission review; no scraping fallback by default.

Per account, poll orders with overlap and deduplication (proposed 2 minutes, tune to limits); reconcile listing state hourly; allow manual sync. Handle pagination, durable cursors advanced only after successful persistence, provider retry-after, exponential backoff with jitter, token refresh lock, quarantine invalid events, health alerts. Webhooks supplement polling, not replace it. Local polling can work without inbound public port; OAuth redirect and webhooks may need registered HTTPS callback or secure ingress. Validate signatures against raw body and prevent replay; do not fetch arbitrary untrusted callback URLs.

## 8. Telegram and AI flow

```mermaid
sequenceDiagram
 participant U as Seller
 participant T as Telegram
 participant W as Worker
 participant D as PostgreSQL
 participant S as Storage
 participant A as AI provider
 U->>T: Photos with caption
 T->>W: Separate updates
 W->>D: Persist unique updates and submission
 W->>W: Group album, wait for quiet window or /done
 W->>D: Create exactly one UNLISTED product
 W->>S: Download and validate images
 W->>D: Mark media ready; enqueue analysis
 W->>A: One request with all relevant inputs
 A-->>W: Structured suggestions
 W->>D: Validate and store suggestions
 W->>T: Confirmation and product link
```

Allowlist numeric Telegram sender IDs and private chats. Use one active poller, persist before advancing offset; webhook alternative validates secret. Group albums by chat and media group, dedup by update/message; configurable quiet period (e.g. 3–5 seconds) plus /done and correction flow for late images. `/new [title]` (capture session for a new product), `/done`, `/cancel`, `/help`, `/add <SKU>` (session on an existing draft); optional status commands. A session holds one persisted `collecting` submission that takes every photo of the chat until it closes (see `docs/telegram-grouping.md`, *Capture sessions*). Structured caption parser: first line title, recognised key:value lines, remainder notes. No AI parsing required. If no title, prompt for it; no silent merge of separate products. Finalisation key unique; incomplete upload can retry; notify only once after durable product creation. Validate type by bytes, size and pixel limits; protect against decompression bombs. Retain originals privately and strip EXIF from derived images. File submissions preserve quality; Telegram limits and compression apply.

AI provider interface accepts ordered image hashes/processed bytes, title, notes, confirmed facts, schema and prompt version. Return title, description, keywords, classification, attributes with evidence/uncertainty, visible defects, verification items, optionally channel suggestions in the same call. No tools, browsing, agents or operational privileges. Use strict JSON validation, limits, prompt injection protection, input hash scoped to workspace/provider/model/prompt/schema, durable job claim and cache. Failed or ambiguous remote calls may consume cost; bounded retries only, log attempts/usage and allow manual fallback. One successful generation per unchanged input is target, not guaranteed exactly-once external billing. Regeneration never overwrites approved values. No AI for reports, pricing, stock, publishing or recovery. Optional local vision model through provider interface; cloud vision sends product photos externally only when configured.

## 9. Web application and reactive data

TanStack Start server functions for authenticated UI operations; server routes for Telegram/marketplace callbacks, SSE, image and export downloads. Server-side services own auth, validation and transactions. No browser direct database access. Use TanStack DB collections via Query integration for products, listings, accounts, images, sales summaries, jobs and notifications. Stable keys, schema validation and scoped query keys; initialise per request/session, clear on logout. TanStack Router URL search params encode filters/sorts; Table handles server-side pagination for large datasets; Virtual only for large visible lists. TanStack Form handles field-level edits and schema validation.

Use optimistic mutations only for reversible draft edits, with version checks and rollback on 409 or error. Publish/delist and financial or inventory state reflect server confirmation only. Mutation response returns canonical records; refetch or update collection using supported API. Server emits change notifications via SSE (IDs/workspace/entity/version only); client invalidates targeted Query collections. Reconnect with full affected refetch; periodic fallback polling and stale indicators. Do not assume TanStack DB alone provides remote push or offline durability. Initial version online to local server; read-only stale UI when disconnected, no queued offline marketplace writes. Server reports query full authorised data, not client collections.

### Logical API surface

| Operation | Server function / route contract |
|---|---|
| Product list/detail/edit | listProducts(filters,cursor), getProduct(id), updateProduct(id,version,patch) |
| Media | create/upload/finalise image, reorder, delete; authorised streaming route |
| AI | requestAnalysis(productId,revision), applySuggestions(fields), generation history |
| Review | validateListing(productId,accountId), approveRevision, publishSelected |
| Listings | listListings, updateOverrides, sync, delist, bulk preview/execute |
| Inventory/orders | adjustStock(reason), markManualSale, listOrders, resolveConflict |
| Accounts | connect, callback, disconnect, test, refresh taxonomy, configure sync |
| Reports | previewReport(filters), runReport(format), getRun, download authorised file |
| Operations | listJobs, retryJob, backupStatus, health, SSE |

Use typed error envelope code/message/fieldErrors/correlationId/retryable; 401/403, 409 stale/conflict, 422 validation, 429 rate limit, 503 dependency failure. Commands accept idempotency keys. No secret values in responses. Bulk actions return per-target results and durable batch ID.

## 10. Reporting architecture

Use SQL views and parameterised aggregate queries, versioned metric definitions, read-consistent report snapshot, explicit time zone, currency and date basis. Report job captures filters, as-of time and metric version. Support HTML preview, CSV, XLSX and PDF (print template, optional containerised browser). Protect spreadsheet formula injection and escape report text. Store files privately, authorised download, configurable expiration; schedule daily/weekly/monthly reports optionally via Telegram notification with authenticated link. No AI.

Metrics: sales gross = item revenue before refunds (exclude tax and shipping unless separately shown); net item revenue = gross less discounts/refunds with clear handling; contribution profit = net item revenue + shipping collected − recorded fees − recorded shipping expense − cost of goods sold − other recorded direct costs; exclude pass-through taxes, avoid duplicate fees/refunds. Cost snapshot at sale; missing costs/fees produce incomplete indicator, not zero. Group currencies separately unless explicit dated FX rates exist; retain original amounts. Inventory value = available units × recorded unit cost, with unknown cost count. Sell-through = units sold / (opening available stock + additions) for selected interval with documented treatment of adjustments. Reconcile financial data to provider reports and label estimates/non-accounting status. See product design for report catalog.

## 11. Deployment, security and recovery

| Service | Runtime |
|---|---|
| web | Node TanStack Start production build, Caddy upstream |
| worker | Same shared TypeScript packages, independent process |
| db | PostgreSQL private network and durable volume |
| proxy | Caddy, TLS, LAN/VPN or public endpoints as configured |
| backup | Restic + compatible pg client + scheduler; separate credentials |
| optional | PDF worker or S3 storage, only if required |

Compose base + dev/prod/backup overrides; image builds linux/arm64 and linux/amd64; pin versions, healthchecks, restart policies, resource limits and persistent volumes. No Docker socket exposure. macOS Docker Desktop or Colima uses Linux VM; test bind mounts, networking, external disk paths, restart/login requirements. Mac must not sleep; display may sleep. Document launch at boot, FileVault/login limitations, power/network, UPS and external heartbeat. Cloud VPS uses same image/config. Do not promise unattended restart until tested. Local-only UI bind LAN or VPN; do not expose DB, worker or admin ports. Optional secure ingress only for required callback/webhook paths. Support Telegram polling and order polling when ingress absent, subject to provider OAuth requirements. eBay requires a public HTTPS endpoint for its mandatory marketplace account deletion notifications before the first production API call, with no polling alternative (`docs/feasibility.md` §3), so a production eBay account needs secure ingress for that path.

Authentication: single owner bootstrap, secure password/session or maintained auth library, optional MFA where supported. HttpOnly/Secure/SameSite cookies as appropriate; CSRF protections, workspace ownership checks on every server function/route, rate limits, restricted upload, strict content security, parameterised SQL. Encrypt marketplace token records with separately managed key, refresh under lock, redact logs. Keep secrets server-only; key rotation and revocation runbook. Minimise buyer PII, retention/export/deletion policy, EU/GDPR review before production. Audit all inventory, publication, credentials and admin operations without logging secrets.

Backups: 3-2-1 with separate disk/NAS and encrypted off-site Restic repository; hourly database and new originals, nightly complete app data; weekly checks, monthly isolated restore, pre-upgrade backup. Use `pg_dump` custom format plus required roles/config; do not copy live PG data directory as sole backup. Use immutable media keys, defer garbage collection beyond backup retention window, coordinate DB snapshot and file manifest (pause mutation briefly if needed), verify referenced objects present. Include reports/config/keys as applicable; preserve backup password and encryption keys independently. Separate retention credentials; immutable/append-only or offline copy where compatible. Default retention 48 hourly, 30 daily, 12 weekly, 12 monthly. Target RPO 1 hour, RTO 2 hours conditional on tested restore and hardware. Optional WAL/PITR later. Recovery mode disables write jobs and external notifications; restore, validate, overlap-fetch orders, reconcile all remote listings, review discrepancies, then explicitly resume. Backups do not provide high availability. External heartbeat alerts if host cannot send messages.

Observability: correlation IDs, structured redacted logs, durable job history, counts and durations, last sync/backup age, queue lag, AI cost, critical unresolved exposure; Telegram alerts with deduplication and escalation. Health endpoints no sensitive data. Provisional target: process committed sale locally within 10 seconds after detection when healthy, remote delist initiated immediately; provider latency and polling determine end-to-end time.

## 12. References and verification gates

Reviewed public documentation for the requested frontend stack and initial marketplace interfaces on 28 Nov 2026:

- [Untitled UI React repository and license](https://github.com/untitleduico/react)
- [TanStack Start](https://tanstack.com/start/latest), [server functions](https://tanstack.com/start/latest/docs/framework/react/guide/server-functions), [hosting](https://tanstack.com/start/latest/docs/framework/react/guide/hosting)
- [TanStack DB overview](https://tanstack.com/db/latest/docs/overview), [Query collections](https://tanstack.com/db/latest/docs/collections/query-collection), [mutations](https://tanstack.com/db/latest/docs/guides/mutations)
- [eBay Inventory API](https://developer.ebay.com/develop/api/sell/inventory_api), [listing management](https://developer.ebay.com/develop/guides/sell/listing-management), [getOrders](https://developer.ebay.com/develop/api/sell/fulfillment_api/order/getOrders)
- [Etsy webhooks](https://developers.etsy.com/documentation/essentials/webhooks/), [Etsy developer docs](https://developers.etsy.com/documentation/)

Implementation references to verify during foundation: [Graphile Worker](https://worker.graphile.org/), [Telegram Bot API](https://core.telegram.org/bots/api), [Restic](https://restic.net/), [Drizzle](https://orm.drizzle.team/), [Better Auth](https://www.better-auth.com/), [Docker Compose](https://docs.docker.com/compose/). No credentials, production permissions, version compatibility, performance or actual deployment were tested for this specification. Record verification results as comments on the relevant GitHub issue (see `.claude/workflows/WORKFLOW_POLICY.md`).
