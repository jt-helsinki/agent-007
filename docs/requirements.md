# Marketplace Manager — Requirements

**Version 1.0 · 28 November 2026 · Proposed baseline**

Companions: [architecture](architecture.md), [product design](product-design.md), [implementation plan](implementation-plan.md). MUST = required; SHOULD = desirable; LATER = deferred. Acceptance criteria are testable; external API behaviour remains subject to provider access.

## 1. Scope and assumptions

Single seller initially, unique physical products with quantity one by default; quantity greater than one supported without variants in first release. Manage eBay and Etsy fixed-price listings through a central inventory. Add future marketplace providers without rewriting core logic. Telegram mobile capture replaces native app; browser UI supports desktop/mobile. Local macOS (Apple Silicon and Intel) and Linux are mandatory; cloud VPS optional. No AI operational agent. No Appsmith, n8n or mandatory Supabase. Default currency EUR and display timezone Europe/Helsinki are configurable proposals, not imposed business rules. Seller chooses marketplace site, shipping, return policies, tax handling and provider permissions. No live publishing without explicit approval.

Out of scope initially: auctions, complex variations/bundles, automated refunds, shipping label purchase, buyer messaging, tax filing, full accounting, price intelligence, marketplace scraping, autonomous repricing, multi-warehouse stock, native mobile app, offline marketplace writes, dynamic untrusted plugin installation. Future work is not required for initial release.

## 2. Functional requirements

| ID | Requirement (MUST unless noted) | Acceptance |
|---|---|---|
| R01 | Capture one or more photos and title through authorised Telegram bot | Single and multi-photo album create one product with correct title/images and SKU; duplicate updates create no duplicates. |
| R02 | Optional structured caption metadata, notes, `/new`, `/done`, `/cancel`, add photos | Parser extracts supported fields deterministically; incomplete/missing title prompts correction; late images safely attach or request confirmation. |
| R03 | Persist incoming events and recover interrupted uploads | Restart midway and replay; same product, no lost accepted image; errors actionable. |
| R04 | Create UNLISTED product before AI processing | Product visible while images/AI pending; AI failure never prevents editing. |
| R05 | Private original image storage, processed copies and ordering | User can preview, reorder, set primary, add/delete; derived files omit sensitive EXIF; file validation enforced. |
| R06 | AI analyses photos and title, returns structured suggestions | One successful inference target per unchanged input; includes title, description, keywords, category, attributes, defects and verification items. |
| R07 | Separate suggestions from approved data, manual regeneration and cache | No overwrite of user edits; repeated unchanged inputs reuse result; track attempts and cost. |
| R08 | Manual product creation/editing via browser | User can create/edit without Telegram or AI; validate price/currency/quantity/attributes and reject stale version. |
| R09 | Product statuses UNLISTED, LISTED, SOLD with separate processing states | State transition tests; first confirmed active listing -> LISTED; zero stock from committed sale -> SOLD; all confirmed inactive with stock -> UNLISTED. |
| R10 | Review and approve versioned listing data | Material edit invalidates approval; user must approve current revision before publish. |
| R11 | Connect eBay/Etsy accounts via official auth | Account shows site/shop, environment, connection health, supported capabilities, last sync; secrets never exposed. |
| R12 | Channel-specific fields, prices, categories, shipping/policies, eligibility | Missing fields shown before publish; Etsy eligibility requires verified facts; unsupported actions disabled. |
| R13 | Publish to selected marketplaces independently | Store external IDs/URLs; partial success shown; retry only failed targets; no duplicate on timeout. |
| R14 | Central cross-marketplace management matrix | For each product display all account listing states, price, quantity, drift, last sync and actions; filter by marketplace/account/state. |
| R15 | Update or delist individual/all listings; bulk preview and execute | User chooses targets, sees fees/risks where known; each target has independent result and confirmation. |
| R16 | Shared inventory with channel allocation policy | Default shared stock; available quantity consistent; optional exclusive channel; no over-allocation by local commands. |
| R17 | Detect orders by supported webhooks and scheduled polling | Verified order persisted with unique external line ID; repeated event no second decrement; cursor survives restart. |
| R18 | Auto-delisting and quantity synchronisation | Sale exhausting stock creates priority removal for every other active/pending listing; partial sale updates quantities; confirmed status displayed. |
| R19 | Handle concurrent cross-channel purchases | Preserve both orders, flag conflict, stock nonnegative, urgent notification; no claim of guaranteed prevention. |
| R20 | Handle cancellation/refund and manual sale/restock | Finance/order updates recorded; stock restoration explicit; never auto-republish from cancellation. |
| R21 | Reconcile observed/desired remote state | Detect external edits, unknown, missing and orphan remote listings; preview safe resolution; no blind import/overwrite. |
| R22 | Add marketplace accounts and future adapters | Account setup generic; new provider added through trusted code and capability registry with contract tests; core inventory unchanged. |
| R23 | Search, sort, filter, saved views, pagination | SKU/title/keywords, status, account, category, date; URL reflects filters; server-side large datasets. |
| R24 | Sales history and order details | Account, order reference, line, date, amounts/currency, fees, refund, fulfilment, sync; unmatched order visible. |
| R25 | Reports and charts | Sales by time/channel/category, contribution profit, inventory value/age, sell-through, listing coverage, fees/refunds, automation/AI costs. Definitions versioned. |
| R26 | Report filters and exports | Date range, account, category, currency, state; CSV and XLSX exact data; PDF summary; no silent currency conversion. |
| R27 | Saved and scheduled reports (SHOULD) | Daily/weekly/monthly schedule, history, downloadable file, notification, owner access. |
| R28 | Automation centre | Job status, attempts, error, timestamps, affected entity, safe retry, sync lag; critical delist jobs prioritised. |
| R29 | Notifications | Telegram product created/AI ready, publish result, sale/delist, critical failure, backup failures; deduplicated. |
| R30 | Backup and restore management | Last local/off-site backup, checks, restore test status, next run; no secret leakage; recovery mode blocks external writes. |
| R31 | Account, AI, storage, sync, notification, currency and timezone settings | Validated configuration, audit changes, sensitive values masked; user can disable AI. |
| R32 | Audit history and access control | Record actor, entity, operation, timestamp, correlation ID; unauthorised user cannot access or mutate another workspace. |
| R33 | Manual/imported listings adoption (SHOULD) | Read-only discovery, explicit map by SKU/ID, confirm ownership, capabilities and inventory; no automatic remote changes. |
| R34 | Report and product data export portability | Authenticated export in documented formats; restore/migration independent of hosting provider. |

## 3. Non-functional requirements

| ID | Requirement | Verification |
|---|---|---|
| N01 | React, Untitled UI React, TanStack Start and TanStack DB mandatory | Real app uses components, typed routing and DB collections with live queries; no Appsmith. |
| N02 | Other TanStack libraries where relevant: Query, Table, Form, Router, Virtual, Pacer | Demonstrated in appropriate features; avoid unused libraries. |
| N03 | Deterministic domain services, no AI control or orchestration | Unit/state tests; disable AI and complete manual capture, publish mock, sell/delist, reports. |
| N04 | Minimise AI requests and development iterations | Cache by input hash; usage tracked; one normal successful call/product target; bounded retries and manual fallback. |
| N05 | PostgreSQL source of truth; durable queue, atomic stock changes | Crash/replay tests, unique order movement keys, transaction/outbox tests. |
| N06 | Docker Compose on macOS ARM64, macOS AMD64 and Linux; cloud portable | Build/test matrix on actual or clearly identified representative environments; report unverified hosts. |
| N07 | Local-only operation for UI and data where practical; internet needed for channels/Telegram/cloud AI | Start with no cloud database; document OAuth/webhook ingress and polling alternatives. |
| N08 | 3-2-1 encrypted backups, hourly RPO target, 2h RTO target | Restore into clean isolated instance; verify data and reconciliation; measure, do not assert before testing. |
| N09 | Security and privacy | Threat model, session/CSRF/ownership tests, encryption keys, webhook verification/replay tests, upload tests, PII policy. |
| N10 | Responsive accessibility | WCAG 2.2 AA target, keyboard flows, labels/focus, non-colour status, contrast, screen reader checks; 360px to desktop. |
| N11 | Performance targets (proposed) | Fixture of 10k products/30k listings: paginated inventory p95 server <500ms on agreed baseline, interactive local view <2s warm; measure. |
| N12 | Reliable sales monitoring | Default poll ~2 min where permitted; local sale processing target <10s after detection; alert stale sync > configurable 2 intervals; provider latency excluded. |
| N13 | Observability and recoverability | Correlation IDs, errors redacted, queue lag, sync age, heartbeat, backup status; restart recovery tested. |
| N14 | Financial accuracy and provenance | Exact decimals; no mixed-currency totals without explicit rates; missing cost/fee marked incomplete; fixture expected totals. |
| N15 | Maintainability and portability | TypeScript shared contracts, pinned dependencies, migrations, Git, runbooks, no runtime Claude dependency. |
| N16 | Fail-safe external writes | Production write gate off initially, sandbox/mock by default; no live publish/delist in tests without permission; explicit approval to enable. |
| N17 | Data consistency and UI honesty | Optimistic draft editing only; observed marketplace state never fabricated; stale data badge and reconnection refresh. |

## 4. Rules and permissions

- Owner can configure providers, approve listings, publish, delist, adjust stock, export, view financials and initiate backup verification. Optional operator/viewer roles later; ownership checks mandatory today.
- Product approval is per version and target account; generic approval alone cannot bypass missing channel requirements. Changes to active listings need explicit update action. Stock changes use reason-coded commands, never ordinary product PATCH.
- A sale is a verified provider commitment or explicit manual sale. Reservations reduce available quantity; committed sale decrements on-hand. Duplicate events and out-of-order transitions cannot create duplicate movements. Preserve excess orders as conflicts.
- Do not auto-relist a sold item or override unknown remote state. When restoration or reconciliation finds a sold item still listed, alert and run controlled withdrawal after approval of recovery mode exit.
- AI may suggest text/attributes only; unknown facts flagged; no tools or secrets. Pricing, category validation, eligibility, reporting, publishing, inventory and backup use deterministic rules.
- Marketplace policies and app approvals are external constraints. Do not scrape or invent functionality when API unavailable. Show unsupported or manual workflow.
- Report numbers must identify date basis, currency, filters and as-of time; refunds/fees/shipping/taxes separate, unknown data conspicuous. Financial reporting is management information, not tax accounting.

## 5. Acceptance journeys

### J1 Capture → review
Authorised seller sends 4 photos and title; album updates arrive duplicated and out of order. One UNLISTED record, all 4 images, one successful AI analysis. User edits description, AI rerun does not overwrite. (R01–R08, N04)

### J2 Cross-listing
Seller approves current revision for two accounts. eBay succeeds, Etsy rejects missing shipping profile. Product LISTED, eBay active, Etsy failed with specific error. Correct profile and retry Etsy only; no new eBay listing. (R09–R15)

### J3 Sale and removal
Etsy order arrives, duplicated via poll. One movement, quantity zero, SOLD, eBay delisting priority. While remote call times out show unknown/pending and retry after lookup. Confirm inactive and notify. Reverse direction tested. (R17–R19)

### J4 Concurrent orders
Two providers commit same unique item before delist. Preserve both orders, create conflict, no negative stock, notify owner; no automated cancellation. (R19)

### J5 Reports
Fixture with multiple currencies, refund, incomplete fees and unknown cost. Report separates currency, flags incomplete profit, CSV/XLSX/PDF match SQL results and filters. (R24–R27, N14)

### J6 Recovery
Simulate host loss. Restore database, files and credentials to clean Docker environment, keep external writes off, fetch overlap orders, reconcile; measure RPO/RTO, verify no duplicated listings. (R30, N06/N08/N16)

### J7 New provider
Mock adapter with no webhooks and no fees support registers through manifest. UI shows supported actions, poll orders, publish/delist mock; no changes to core sale logic. (R22)

## 6. Open decisions / external dependencies

- Seller accounts, countries/sites, eBay business policies/location and Etsy eligibility/access; provider app registrations and OAuth redirect URLs.
- Telegram bot token and authorised sender IDs; chosen AI provider, budget, cloud image privacy preference.
- Mac hardware/runtime, LAN/VPN/HTTPS ingress, backup destinations, external heartbeat and storage budget.
- Report accounting basis, fee data availability, currencies, tax handling and cost allocation; defaults are management metrics only.
- Whether to enable scheduled reports, imports, multiple accounts, and exclusive allocation at launch. Core architecture supports account scoping; no claim of marketplace certification.
