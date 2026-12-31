# Marketplace Manager — Product design

**Version 1.0 · 28 November 2026 · Proposed design baseline**

Companions: [requirements](requirements.md), [architecture](architecture.md), [implementation plan](implementation-plan.md). Screen examples use fictional data. This is a functional product design, not a rendered or tested application.

## 1. Product vision and experience

One workspace for physical inventory, marketplace listings, sales and management reports. The seller captures items through Telegram, reviews AI suggestions in the browser, approves listings and monitors exceptions rather than manually maintaining each marketplace. A second marketplace listing must never be mistaken for a second physical unit.

**Design principles:** inventory-first; dense but readable desktop tables; quick mobile capture; clear separation of confirmed and pending state; explicit action scope; transparent financial provenance; keyboard accessibility; minimal repeated data entry. AI suggestions are clearly marked and optional. No chat or AI agent is required to use the application.

### Primary user and jobs

The initial user is an owner/operator selling mostly unique items. Their daily jobs: add stock, review drafts, publish eligible products, manage channel differences, fulfil orders using marketplace links, resolve sync failures, review financial performance. A future staff role may be added without redesigning the workspace boundary. No buyer-facing storefront.

### Success measures

Track time from capture to review-ready, manual editing time, number of successful generations/product, listing success rate, unlisted inventory age, sale-to-delist latency, unresolved stock conflicts, report accuracy and last successful backup. Establish actual baselines after pilot; no fabricated improvement claims.

## 2. Information architecture

| Navigation | Route | Purpose |
|---|---|---|
| Overview | `/` | Daily priorities, inventory and performance summary |
| Products | `/products` | All inventory; Unlisted / Listed / Sold saved views |
| Product detail | `/products/$id` | Shared product, media, AI, listings, history |
| Marketplace listings | `/listings` | Cross-channel management matrix and list view |
| Marketplace accounts | `/marketplaces` | Connect and manage providers/accounts, policies and health |
| Sales | `/sales` | Orders, line items, refunds, conflicts |
| Reports | `/reports` | Report catalog, filters, runs, downloads, schedules |
| Automation | `/automation` | Jobs, errors, reconciliation, sync freshness |
| Backups | `/backups` | Backup health, run history, recovery readiness |
| Settings | `/settings` | Account, AI, storage, currency, time zone, security |

Global top bar: workspace identity, search by SKU/title, notification bell, user menu. Desktop persistent sidebar, mobile drawer; breadcrumb and back link retain filters. Route search params store filters/sort/view; saved views named by owner. Sensitive credentials never appear in URL or client state.

## 3. Visual and interaction system

Use [Untitled UI React](https://github.com/untitleduico/react) components as the foundation; implement only missing domain-specific components. Use its Tailwind tokens and React Aria patterns; avoid a parallel component library. Light and dark themes, system preference default, stored preference. Use neutral surfaces, restrained primary accent, subtle borders, consistent 4/8px spacing and tabular figures. Choose typography shipped with appropriate licensing or system fonts. Do not assume paid Untitled UI assets are available.

| Pattern | Design |
|---|---|
| Buttons | Primary action once per screen; secondary and destructive separated; disabled reason visible |
| Status | Text + icon + colour; never colour alone; distinct product, listing, sync and AI statuses |
| Tables | Sticky header where useful; row selection; column visibility; sort/filter; explicit pagination; virtualisation when justified |
| Forms | TanStack Form, inline validation, required field markers, grouped sections, unsaved changes warning |
| Data | TanStack DB live queries; skeleton, empty, error, stale and reconnect states; no fake confirmed state |
| Dialogs | Accessible focus trap; explicit target account, quantity, effect and confirmation for consequential actions |
| Feedback | Inline result and notification; long tasks tracked in Automation; correlation ID on errors |
| Charts | Accessible legend, metric definitions, table alternative; consistent period/currency labels |
| Responsive | Desktop matrix; mobile cards or horizontally scrollable account columns; 360px baseline |

Keyboard: logical tab order, visible focus, accessible menus/dialogs, Escape closes non-destructive overlays, no keyboard trap, accessible alternative to drag and drop. Target WCAG 2.2 AA. Test screen readers, reduced motion, contrast and zoom. Store monetary values with exact decimal backend semantics; format using locale and currency. All timestamps display chosen timezone, with UTC source available.

## 4. Main screens

### 4.1 Overview (R23–R29)

```text
Marketplace Manager                       Search       Alerts  Profile
Overview
[Unlisted  24] [Listed  138] [Sold this month  32] [Needs attention  3]
[Revenue EUR ...] [Contribution profit EUR ... / incomplete]
Sales over time               Sales by marketplace
[chart + period filter]        [chart + accessible table]
Needs attention               Recent activity
- Sold item still active      - New product received
- Etsy credentials expiring    - eBay publication confirmed
- Missing listing fields       - Backup completed
```

KPI click opens filtered destination. Show last order sync per connected account, last backup, pending jobs and urgent unsynchronised sold items. Revenue/profit tiles use report definitions, selected period and currency; no mixed-currency sum. Prioritise unresolved inventory risk over promotional charts. Empty state guides connection or first capture; offline state shows timestamp and disables remote commands when server inaccessible.

### 4.2 Products inventory (R01–R10, R23)

```text
Products                       [Add product] [Export]
All | Unlisted | Listed | Sold
Search SKU/title...   Category   Account   Review state   More filters
[ ] Photo  SKU     Title            Stock  Product status  eBay   Etsy  Price
[ ] [img]  P-128   Brass holder     1      Listed          Active Active €35
[ ] [img]  P-129   Ceramic vase     1      Unlisted        —      —      €42
[ ] [img]  P-130   Paperweight      0      Sold            Ended  Sold   €18
Selection: 0             Rows 1–50 of ...             Previous / Next
```

Columns configurable: primary photo, SKU, title, category, condition, location, available/total stock, cost/default price, review/AI status, channel coverage, age, last update. Server-side search/pagination for entire dataset; selection explicitly distinguishes current page from all matching rows. Saved views include needs review, eligible but not listed, listing failures, sold with exposure, missing cost and stale inventory. Bulk actions: approve eligible revisions, publish selected accounts, update supported fields, delist selected, export. Preview affected products/accounts and exclusion reasons before execution; show result per target. No bulk destructive default selection.

### 4.3 Product editor (R05–R12)

```text
Products / P-128              UNLISTED    Revision 4    [Save changes]
[Overview] [Marketplace listings] [Inventory & sales] [History]
┌ Images ───────────────┐  ┌ Product details ──────────────────────┐
│ [Main photo]          │  │ Original title (read-only provenance) │
│ [1] [2] [3] [Add]     │  │ Title / Category / Condition / Brand  │
│ Reorder / primary     │  │ Description / Keywords / Attributes   │
│ Upload progress       │  │ Price / Currency / Cost / Location    │
└───────────────────────┘  └───────────────────────────────────────┘
AI suggestions: ready   [Compare] [Regenerate] [Apply selected fields]
Verification required: age, material, dimensions
[Validate accounts] [Review and approve] [Publish approved targets]
```

Shared product values are canonical; channel overrides inherit defaults until explicitly overridden. Display provenance (user, AI suggestion, marketplace import), field confidence/uncertainty only as advisory, unknown rather than fabricated facts. AI comparison shows current and suggested value with per-field acceptance; never overwrite manual content silently. Regeneration states why a call is necessary, shows estimated cost if available, and reuses cache. Failed AI allows manual editing. Photo manager supports upload, rotate derived image, reorder, primary selection, remove with confirmation, alt text/description if relevant; preserve original. Upload errors retain successful images.

Review checklist: title/description, price, stock, images, category, verified condition/eligibility, channel required fields, shipping/policies. Approve current revision and channel payload; edits affecting approval invalidate it. Save conflict shows latest version and lets user copy/reapply changes without silent overwrite. Publication is disabled for zero stock, missing eligibility, stale approval or disconnected account; during recovery mode the request is accepted but HELD by the worker (nothing is sent until the explicit resume, `docs/backup.md`).

### 4.4 Marketplace listings tab and matrix (R12–R22)

```text
Marketplace listings                 [Bulk actions] [Reconcile]
Account: All | Product state: All | Listing state: All | Drift: Any
Product        Stock    eBay / EU shop             Etsy / Main shop
P-128          1        ACTIVE                     ACTIVE
                        €35 · qty 1                €38 · qty 1
                        synced 1 min ago           synced 2 min ago
                        [Edit] [Open] [Delist]      [Edit] [Open] [Delist]
P-129          1        NOT LISTED                 FAILED: shipping profile
                        [Prepare]                  [Fix] [Retry]
P-130          0        DELIST PENDING             SOLD
                        [Investigate]              [Order]
```

Account columns dynamic from enabled provider registry, not hardcoded eBay/Etsy. Switch to flat listings table for many accounts. Each cell contains observed state, desired state if different, effective price/currency, quantity, last sync, external ID/link, errors, capabilities. Distinguish not listed, draft, publishing, active, updating, delisting, delisted, sold, failed, unknown; unknown never displayed as safely inactive. Channel override panel: account/site, inherited vs overridden title/description/price/category/attributes/tags/shipping/policies, local validation results, eligibility evidence, preview, approval revision. Capability schema controls fields and actions. Unsupported operations show reason or documented manual alternative.

Actions: prepare, validate, approve, publish, update, withdraw, retry, sync now, open listing; bulk scope explicitly selected accounts. Shared stock controls in product inventory, never silently create extra units for another marketplace. Allocation mode: shared default, exclusive account for reduced oversell risk, future per-channel allocation as specified. Warn cross-listing cannot prevent simultaneous purchases. Show pending local/remote difference and remediation. Reconciliation view compares desired/observed values, identifies orphan/unknown remote listings, offers preview and explicit adopt/withdraw/update; no blind overwrites.

### 4.5 Marketplace accounts (R11, R21, R22)

Provider catalog cards generated from registered adapters; supported actions and connection method shown. Add account flow: choose provider, account label/site/currency, authorize through official OAuth, verify account identity, load categories/policies, configure sync and defaults, test access, enable. Multiple account instances per provider. Account page displays connection status, environment (sandbox/live), scopes summary, last successful poll, stale cursor, webhook status, supported capabilities, rate limit/error information, listing count, settings and disconnect. Disconnect explains active listings remain remote; require acknowledgement and disable affected writes; do not auto-delist unexpectedly. New provider installation requires trusted adapter code and deployment; no user-uploaded arbitrary plugins or claim of universal API compatibility.

### 4.6 Sales and inventory (R16–R24)

Sales table: order date, channel/account, order ID, SKU, units, currency, gross/net item amounts, fees, refunds, shipping, cost snapshot, contribution, fulfilment status, match/conflict status. Detail drawer lists line items, transaction history, stock movements, external order link and other-channel removal progress. Buyer information limited to necessary fields; use marketplace for fulfilment. Manual sale form records SKU, quantity, date, amount/currency, source and reason, previews delisting effect. Adjustments require reason and audit. Cancellation/refund is finance event, not automatic restock; explicit restock and new approval needed. Conflicts show both orders, inventory state and resolution notes; do not automatically cancel buyer orders.

### 4.7 Reports (R25–R27, R34)

```text
Reports                               [Saved reports] [Schedules]
Sales performance | Profitability | Inventory | Listings | Operations
Period: This month    Accounts: All   Category: All   Currency: EUR
Date basis: Order committed date     As of: ...    [Run report]
[Gross item revenue] [Net item revenue] [Units] [Contribution / incomplete]
[Trend chart]                       [Channel breakdown]
Detailed results table               Metric definitions / missing data
[Export CSV] [Export XLSX] [Export PDF] [Save filters]
```

| Report | Metrics / dimensions | Outputs |
|---|---|---|
| Sales performance | Units, orders, gross/net item revenue, refunds; day/week/month, account/category/SKU | Trend and detail table |
| Contribution profitability | Revenue, shipping collected, fees, actual shipping, COGS, direct costs, incomplete count | Per sale/product/channel summary |
| Inventory valuation | Available units × recorded unit cost, missing cost, location, category | Snapshot and detail |
| Inventory ageing | Days since acquisition/capture, configurable age bands, cost value | Age distribution and list |
| Sell-through | Units sold / opening stock plus additions for selected window, adjustment policy disclosed | Period/channel/category breakdown where meaningful |
| Marketplace coverage | Eligible products, active listings, unlisted/failed/unknown, drift and duplicate exposure | Coverage matrix and exceptions |
| Fees and refunds | Fee types, refunds, currencies, recorded/missing values | Reconciliation table |
| Operational performance | Jobs, errors, sync lag, sale-to-delist latency, AI requests/cost, backups | Trend and exception list |

Use architecture metric definitions. Separate item revenue, shipping and tax; retain refunds and fee history; no missing-as-zero. Distinguish order-date versus refund-event-date reporting, current inventory versus historical snapshot; identify date basis on all exports. Group by currency unless explicit rate policy. Saved reports persist filters/metric version, not stale numbers; runs persist as-of snapshot metadata and result artifact. CSV/XLSX exports include metadata (CSV companion or header strategy), exact detail values and formula injection mitigation. PDF is a readable printable summary with page numbers, filters, charts/tables and missing-data notes. Large exports are background jobs, accessible download link and expiry. Schedule optional daily/weekly/monthly with timezone and delivery notification. No AI for calculation or report generation.

### 4.8 Automation, alerts and backup (R28–R30)

Automation overview: queue counts, failed critical jobs, per-account sync age, scheduler health. Job details: type, affected entity, attempt count, last/next attempt, duration, sanitised error, correlation ID, retry eligibility. Retry is idempotent and reconciles ambiguous prior effects. No arbitrary code execution. Alerts actionable, deduplicated, severity, read/unread, entity link. Backup page: local/off-site success, next due, size, verification/restore test, RPO/RTO measured, disk space, redacted error. Manual backup action if authorised; restore itself uses documented operator procedure, not an unsafe one-click browser action. Recovery banner blocks marketplace writes until reconciliation and explicit resume.

### 4.9 Settings (R31–R32)

General: currency/timezone, SKU prefix, storage locations, default listing policies. AI: provider/model, enabled, budget, image limits, prompt version, usage and regenerate policy; key masked. Marketplace defaults and polling frequency validated against provider limits. Telegram allowlist, capture timeout, notification preferences. Storage/backup configuration status (secrets server-side). Security: owner sessions, password change, optional MFA, audit log, recovery documentation. Explain settings requiring restart and show actual applied configuration.

## 5. Telegram interaction design

Normal flow: user sends album with caption `Brass candle holder` → bot persists submission → acknowledges SKU, photo count and UNLISTED → after completed album and AI analysis sends review link. Album completion uses persisted debounce and optional `/done`; late images reopen review or prompt attachment, not duplicate product. If title absent request title, if AI disabled acknowledge manual review. Structured caption supports Price, Cost, Condition, Location, Notes; unknown lines retained as notes. **Several photos for one product:** an album, or a capture session. `/new [title]` opens a session for a new product; every photo or album sent afterwards joins that one product until `/done` (create now), `/cancel` (discard), `/new` again (finalise this one, start another) or the session window lapses (finalises, never discards). The product appears when the session closes, so shooting photos one by one never creates one product per photo. `/add <SKU>` opens the same kind of session on an existing draft product. `/done`, `/cancel`, `/help`; optional `/search`, `/stats`, status summaries. Allowlisted IDs only. Link requires browser authentication and working LAN/VPN/remote access; never contains privileged token. Telegram notifications avoid buyer PII and distinguish confirmed versus pending removal. Critical alert: `P-128 sold on Etsy; eBay withdrawal pending. Open inventory to investigate.` Send confirmation only after remote confirmation.

## 6. End-to-end flows and error states

```mermaid
flowchart TD
  Capture[Telegram album or manual creation] --> Draft[UNLISTED product]
  Draft --> Analyse[Optional AI analysis]
  Analyse --> Review[Review and edit]
  Draft --> Review
  Review --> Validate[Validate selected accounts]
  Validate -->|Missing fields| Review
  Validate --> Approve[Approve current revision]
  Approve --> Publish[Queue per-account publishing]
  Publish -->|Any confirmed active| Listed[LISTED]
  Publish -->|All fail| Draft
  Listed --> Order[Committed order detected]
  Order -->|Stock remains| Sync[Sync quantities]
  Sync --> Listed
  Order -->|Stock exhausted| Sold[SOLD]
  Sold --> Withdraw[Withdraw other listings]
  Withdraw -->|Confirmed| Done[No remote exposure]
  Withdraw -->|Failed or unknown| Alert[Urgent alert and reconcile]
  Alert --> Withdraw
```

| Situation | UI response |
|---|---|
| Album partially uploaded | Show received count and processing status; resume without duplicate |
| AI unavailable/invalid | Manual edit remains enabled; clear retry/cost indication |
| Marketplace rejects | Account-specific field error; other confirmed listing unaffected |
| API timeout after write | Unknown/pending state; reconcile before retry |
| Product edited after approval | Approval invalidated; show changed fields |
| Two sales for one unit | Critical conflict, both orders visible, no negative stock |
| Disconnected browser | Stale indicator; no offline operational writes |
| Host unavailable | External heartbeat alert where configured; backup is not failover |
| Restored database | Recovery mode banner and reconcile checklist |
| No report records | Empty results with filter/date explanation; no synthetic values |

## 7. Release scope and design acceptance

First usable release: Telegram/manual capture, images, AI review, inventory editor and filters. Marketplace release: two adapters, account setup, central matrix, publishing, sales, delisting, reconciliation. Reporting and production release: full report catalog, exports, automation, backup and cross-platform validation. Saved schedules and imports are SHOULD features as in requirements. Test responsive screens, accessible controls, actual permission boundaries, no false optimistic state, error states, report parity and all acceptance journeys J1–J7. UX mockups above are textual wireframes; actual visual implementation and usability testing are pending.
