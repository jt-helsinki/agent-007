# Reporting: the metric catalog (task RPT01)

Management information, not tax accounting. Contract for RPT02 (report UI), RPT03 (exports) and RPT04 (saved and scheduled reports). Decisions: #17 (EUR and Europe/Helsinki configurable, no mixed-currency totals without explicit rates, cost recorded at sale, taxes excluded as pass-through) and #79 (money is bigint minor units plus an ISO currency, no float). Architecture: `docs/architecture.md` section 10.

## Where things live

- `packages/domain/src/metrics.ts` (pure): the VERSIONED catalog `METRIC_CATALOG` (id, version, definition, unit, snapshot or interval, currency basis, inputs, completeness rule, exclusions, honoured filters), scope validation (`resolveScope`), the figure fold (`foldFigure`, `combineStatuses`), exact ratios (`decimalRatio`), age buckets and the wire conversion `toWire`.
- `packages/db/src/reporting.ts`: the SQL and `runReport(db, workspaceId, scopeInput, metricIds?)`. `REPORT_IMPLEMENTATIONS` is the version of each metric the SQL implements; `packages/db/test/reporting.test.ts` fails if it differs from the catalog. Change a definition: change the SQL, bump the version in BOTH places, extend the fixture test.
- No migration: everything reads existing tables (`customer_orders`, `order_lines`, `financial_entries`, `products`, `inventory_movements`, `listings`, `marketplace_accounts`, `job_records`, `ai_generations`, `workspaces`).
- `runReport` does not authenticate. The server function that calls it (RPT02) lists `requireAuth` and `requireWorkspace` and passes `context.workspace.id`, never an id from input.

## One report, one snapshot

`runReport` opens ONE `REPEATABLE READ`, `READ ONLY` transaction, takes `as-of = statement_timestamp()` of its first statement and runs every requested metric in it. Every metric result carries a `stamp`: `metricId`, `metricVersion`, `asOf` (ISO UTC, shared by the whole report), the validated `scope`, and `interval` (the `[from, to)` UTC instants the local dates resolved to; null for snapshot metrics). The result is a plain object with bigint inside; send it through `toWire` (bigint becomes a decimal string, so a Money is `{ "minor": "1234", "currency": "EUR" }`, a Date becomes ISO). `JSON.stringify` of a raw result throws on purpose.

## Scope (filters, basis, time zone)

`resolveScope` validates; the first refusal code wins (`invalid_timezone`, `invalid_date`, `range_reversed`, `range_too_long` (more than 3660 days), `invalid_date_basis`, `invalid_currency`, `invalid_account`, `invalid_group`, `invalid_category`); `runReport` throws `ReportError` with it (or `workspace_not_found`).

- Dates are LOCAL calendar dates, inclusive, in `timezone`; the time zone is the request's, else `workspaces.timezone`, else `Europe/Helsinki`. Helsinki on 2026-05-01 starts at 2026-04-30T21:00Z.
- `dateBasis`: `ordered` (`customer_orders.ordered_at`, default) or `paid` (`paid_at`; a paid order with no `paid_at` is excluded and counted in `sales.revenue.excluded.undatedOrders`, never guessed).
- `currency`: restricts to one currency. Absent: every currency, each reported separately. `displayCurrency` of the run (workspace default, else EUR) is only a presentation default.
- `accountIds`, `category` (inventory and sell-through only), `groupBy` (`none`, `account`, `month` in the report time zone; sales metrics only).

## Rules shared by every metric

1. Exact: PostgreSQL `numeric` sums of bigint, parsed back to bigint (a sum may exceed 64 bits and stays exact). Ratios are decimal strings with 4 places, half-even.
2. Currencies are never added. One row per currency; no mixed total exists. A mixed total needs dated rates, which are not stored.
3. Unknown is never zero. Figures have a status (vocabulary of `sales-ops.ts`): `known`, `estimated`, `incomplete`, `unknown`, plus `counts` of the units in each status. A total over several units is `incomplete` when any is missing (the amount is what IS recorded); `unknown` with a null amount when none is recorded; an empty selection is a known zero. A rate is null while its figure is not usable.
4. Taxes (`financial_entries.entry_type = 'tax'`) are never read.
5. Cancelled orders and orders not paid (`pending`, `failed`) are excluded; paid, partially refunded and refunded orders count.

## Finance figures per order (restates `summariseFigure`)

For fee, refund, shipping and adjustment: the order's entries of the order's own currency (entries of another currency are not mixed in, so the order's figure is then missing); an imported `incomplete` placeholder is superseded once a manual `complete` entry of the same type exists; no entry means a known zero only for a refund of an order that is plain `paid` and for adjustments, otherwise unknown; status is incomplete if any used entry is, else estimated, else known. An entry belongs to an order through its `order_id` or its line. Cost is per LINE: `cost_snapshot_minor` times quantity, known only when the snapshot exists and its currency equals the line currency; otherwise the line is unknown.

## Catalog (version 1 of each)

| Id | Time | Meaning (short; the full text is in `METRIC_CATALOG`) |
|---|---|---|
| `sales.revenue` | interval | Gross item revenue (unit price times quantity, before refunds), refunds figure, net item revenue = gross + refunds; orders, lines, units. |
| `sales.contribution` | interval | Net item revenue + shipping (collected positive, expense negative) + fees + adjustments - cost of goods sold (cost recorded at sale). Every component is its own figure; the contribution status is incomplete when any component is. |
| `finance.fees_refunds` | interval | Fees and refunds next to gross, refunded order count, fee rate and refund rate (null until the figure is usable). |
| `inventory.valuation` | snapshot | On-hand units times recorded unit cost, non-archived products with stock, per currency; reserved units shown separately (still owned); unknown-cost products and units counted. Current cost, as of the report instant. |
| `inventory.age` | snapshot | The same by age bucket (0-30, 31-90, 91-180, 181-365, 366+ days) from the product record's creation date in the report time zone; empty buckets are known zeros. |
| `inventory.sell_through` | interval | Net units sold / (opening on-hand + additions) from the ledger. Additions: initial stock and positive manual adjustments and corrections. Reversals (cancellation, return restock) reduce units sold. Negative adjustments are write-offs: reported, not in the ratio. Null when the denominator is zero. |
| `listings.coverage` | snapshot | Per enabled non-manual account: eligible products (non-archived, in stock, not sold) that are live (observed active), pending (wanted active), inactive, or have no listing; coverage = live / eligible; products live nowhere. |
| `operations.automation` | interval | Jobs created in the interval by status and type; AI generations by status; AI cost in millionths of the currency per currency; succeeded generations without a recorded cost are counted, never costed at zero. |

## Known limits (honest)

- The M01 order contract carries no fee, shipping or tax amount, so imported orders have fees and shipping unknown until E02/E04 or an owner correction records them: contribution is `incomplete` for them, by design. A manual sale has revenue only (fees and shipping unknown too).
- Fees, refunds, shipping and adjustments are order-level in reports (entries are attributed to an order, not split across lines). The category filter is therefore not applied to sales metrics.
- An order line whose currency differs from its order's currency is grouped under the order's currency (the schema does not forbid it; ingestion never writes it).
- Sell-through dates use the ledger row's `created_at` (when the movement was recorded, which for a manual sale entered later is later than the sale).
- Valuation uses the current product cost; past valuations are not offered. Inventory age is product-record age, not purchase date.
- No reconciliation against provider reports (needs E02/E04 feeds); numbers are estimates wherever completeness says so.
- No query-plan work: indexes exist on workspace and date; a single seller's volume is the design size.

## Exports (task RPT03)

CSV, XLSX and a PDF summary of a report scope. The scope is validated at request time with `resolveScope` (workspace time zone default) and stored RESOLVED in `report_exports.scope`; the worker job `reports.generate_export` re-runs `runReport(db, workspaceId, scope, metricIds)` and writes the file from that result only, so an exported amount IS the server figure (`apps/worker/test/report-export.test.ts` compares the files with `runReport` for the RPT01 fixture: refunds, two currencies, missing cost and fees).

- **Content.** Metadata first in every format (`exportMetadata`: export id, generated-at, as-of, time zone, period as local dates and as UTC instants, date basis, currency basis, filters, metric ids with versions, the notice `Management information, not tax accounting.`, how Unknown and Incomplete read, taxes excluded). Then one table per metric (`apps/worker/src/exports/document.ts`). CSV: one file, sections separated by a blank line (UTF-8 with BOM, CRLF). XLSX: sheet `About` plus one sheet per table, inline strings, no formula element. PDF: Courier text, A4 landscape, wide tables as `Column: value` blocks, Latin-1 only (other characters show as `?`; CSV and XLSX keep them).
- **Amounts.** Exact decimal strings in the major unit of the ROW's currency (`formatMoney`); currencies are never added (one row per currency). A missing figure is the word `Unknown` next to a status column (`known`, `estimated`, `incomplete`, `unknown`) and a count of the orders or units missing; ratios are the 4 place decimal strings or `Not defined`. XLSX writes a number cell only for an exact decimal of at most 15 significant digits, else a string (no rounding by the file).
- **Formula injection.** Every TEXT cell (account names, job types, categories, metadata values) starting with `=`, `+`, `-`, `@`, tab, CR or LF gets a leading apostrophe (`neutraliseCell`, OWASP rule) in CSV and XLSX. Numbers (a negative amount is a number) and the fixed words are not prefixed. RPT01 results carry no product titles or SKUs; the owner-controlled text that does appear is the account display name, the category filter and the job types, all covered by tests with hostile values.
- **Bounds.** At most 20,000 data rows (`EXPORT_MAX_ROWS`) and 20 MiB per file; over either the export fails `too_large`. At most 5 exports requested or generating at once. The queue `reports:export` runs one at a time.
- **Expiry.** `expires_at` = ready time + `retention_days` (default 7; settings key `reports.exports` `{ "retentionDays": n }`, 1 to 90; there is no screen to change it yet). The download route refuses an export past its expiry (410) before the sweep runs; the hourly sweep deletes the file and then marks the row `expired` (a file that cannot be deleted keeps the row `ready`, the run fails visibly and retries). Exports stuck requested or generating for 2 hours are marked failed `timed_out`.
- **Failure codes** (`EXPORT_ERROR_CODES`): `report_refused`, `too_large`, `storage_not_configured`, `storage_write_failed`, `generation_failed`, `timed_out`. A retryable failure releases the row to `requested` and rethrows (Graphile backoff, 4 attempts); the last attempt, or a permanent failure, marks `failed` and throws `NonRetryableError`. The log line has the error class and code only.
- **Not built.** Per-row drilldown (RPT01 has no row-level output), a settings screen for retention, deleting an export by hand.

## Saved and scheduled reports (task RPT04)

A saved report is a name, a validated scope, the metrics, a default file format and an optional schedule. The stored scope is the RESOLVED `SavedScope` (schema version 1: time zone stored explicitly, defaults explicit, account ids sorted); its period is either fixed local dates or a RELATIVE preset (`last7`, `last30`, `last90`, `thisMonth`, `lastMonth`, `thisYear`, `lastYear`, today included where the name says so) that is worked out again at RUN time in the saved time zone. Every run is an RPT03 export (`report_exports`): generation, retention, fixed error codes, expiry and the authorised download are reused, `saved_report_runs` only links a run to its export.

- **Schedule.** Cadence daily, weekly (ISO weekday) or monthly (a day the month lacks, such as the 31st in April or the 30th in February, runs on the month's last day), a local `HH:MM`, an IANA time zone. `nextScheduledRun` is pure and DST-correct: the local time is kept across clock changes; a time that does not exist (spring forward, for example 02:30 in Helsinki on 29 March 2026) runs once, the gap length later (04:30 local); a time that happens twice (fall back) runs once, at the FIRST occurrence. Tests cover Europe/Helsinki, Australia/Sydney and Asia/Kolkata, month ends, leap day and year end.
- **Running.** `reports.run_schedules` ticks every 5 minutes; a schedule fires at most one tick late. Idempotent per (saved report, scheduled instant). After downtime ONE run happens (not one per missed instant) and the history says how many instants it stands for. Run now (`runSavedReport`) creates a manual run with the same resolution at the click instant.
- **Failure is visible.** A scope that no longer validates (a date or filter refused by `resolveScope`, an unreadable stored scope, an account that was deleted) switches the schedule OFF with a fixed `disabled_reason` (the report row says why) and leaves a `refused` run in the history; turning it on again re-validates and refuses with the code until it is fixed. A failed generation is the export's own `failed` status with its fixed code in the history and the automation centre (job `reports.generate_export`). An unexpected scheduler failure fails the `reports.run_schedules` job (cause logged as class and code only) and the schedule is tried again at the next tick. Nothing is skipped silently.
- **Notification.** ONE `report_ready` Telegram message per scheduled export that becomes ready (dedup per export, ids only, a link to the Reports page, no name or figure). Suppressed like every notification when Telegram alerts are off (the row says so in the automation centre).
- **Limits and housekeeping.** At most 50 saved reports and 10 enabled schedules per workspace; run links older than 180 days are pruned (the files have their own expiry). Deleting a saved report removes its run links, not the files.
- **Not built.** Email delivery, a per-report notification choice, sharing between users (single owner), cron expressions, schedules finer than one tick, a screen for the retention setting.
