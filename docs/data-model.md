# Data model (task I01)

Implements `docs/architecture.md` section 5. Source: `packages/db/src/schema/*.ts`; migrations: `packages/db/drizzle/` (`0003` generated core schema, `0004` hand-written triggers, `0005` generated review fixes, `0006` hand-written triggers and single-workspace index). Tests: `packages/db/test/` (real PostgreSQL, `marketplace_test`). "Test" below names the `describe` block in `invariants.test.ts` unless another file is given. Each row is a violating statement that the DATABASE must refuse; `catalog.test.ts` fails if a constraint, index or trigger name is neither named in a test nor allowlisted with a reason (`test/constraint-allowlist.txt`).

**Scope of the guarantees.** The database-enforced immutability (append-only ledgers, immutable and set-once columns) and the no-TRUNCATE/no-DDL rule hold against the APP ROLE (`marketplace_app`, used by web and worker). The owner role is trusted: in the Docker image it is a superuser and can TRUNCATE, `ALTER TABLE ... DISABLE TRIGGER` or `SET session_replication_role = replica`. Do not run application code as the owner.

## Conventions (all business tables)

UUID key from `gen_random_uuid()`; `workspace_id` NOT NULL FK to `workspaces` (RESTRICT); `timestamptz` `created_at` and `updated_at` (append-only ledgers have no `updated_at`); `updated_at` is set by a database trigger (`<table>_set_updated_at`) on every table that has the column; editable records have `version integer default 1 CHECK (version >= 1)` bumped by version-checked UPDATEs (there is deliberately no version trigger); money is `bigint` minor units next to a `char(3)` currency with a `^[A-Z]{3}$` CHECK (nullable money has a nullable, paired currency; AI cost is `cost_micros`, millionths of the currency); quantities are integers; every foreign key is `ON DELETE RESTRICT` except Better Auth's own cascades. "Blank" text CHECKs reject empty and whitespace-only values of any kind (space, tab, newline, CR, no-break space). Test: `catalog.test.ts`.

Enums vs CHECK: the closed state machines of architecture section 6 (`product_status`, `listing_desired_state`, `listing_observed_state`, `listing_operation_state`) are `pgEnum`s. Every other fixed set is `text` plus a named CHECK, because a CHECK can be replaced in an ordinary migration, while an enum value can never be removed and `ALTER TYPE ... ADD VALUE` cannot be used in the transaction that adds it.

**Open vocabularies (no CHECK on purpose; adapters and jobs extend them):** `operation_intents.operation_type` and `target_type`, `incoming_events.source`, `financial_entries.source`, `audit_logs.action` and `target_type`, `notifications.kind` and `channel`, `job_records.job_type`, `queue_name` and `entity_type`, `outbox.topic`. The application validates them.

**Known gaps, recorded on purpose.** (1) Workspace consistency across parent and child rows (a listing in workspace B pointing at a product of workspace A) is enforced by the application, not the database: there is one workspace (decision #11, `workspaces_single`); a test documents the gap. (2) Columns named `account_id` mean `marketplace_accounts.id`, never Better Auth's `account` table (credentials of the login user). (3) `products.version` semantics (does a stock change bump it? what does a listing revision's `product_version` bind to?) is an open question recorded on task I02. (4) `on_hand` equals the ledger sum is a periodic reconciliation, not a constraint.

## Tables

| Table | Main fields | Test |
|---|---|---|
| workspaces, memberships | single workspace (`workspaces_single`), default currency, time zone; membership links `user.id` with a role | workspaces and memberships; `catalog.test.ts` |
| products | sku, titles, attributes, cost/default price + currency, `on_hand`, `reserved`, `status`, `review_status`, `archived_at`, version | products and stock |
| product_images | immutable storage key, sha256, mime, bytes, position, primary flag, upload state | product images |
| ai_generations | scoped input key, provider/model, prompt/schema version, suggestions, usage, `cost_micros` + currency, status | ai generations |
| marketplace_accounts | provider, external account, environment, `credential_ref` (encrypted reference only), capabilities, health | marketplace accounts |
| listings, listing_revisions, listing_external_refs | desired/observed/operation state, qty, price, external URL, published_at, drift; immutable approved payloads; historical external IDs | listings; listing revisions and external references; review additions |
| customer_orders, order_lines, order_conflicts | external IDs/status/times, paid_at, nullable product match, sale-time snapshots (sku, category, cost + currency); excess kept as a conflict | orders, lines and conflicts; review additions |
| inventory_movements | signed deltas, reason, idempotency key, source line/event: immutable ledger | inventory ledger |
| financial_entries | typed signed exact amounts, completeness, source reference: append-only (corrections are new `adjustment` entries; a COGS entry type is left to RPT01) | financial entries; review additions |
| category_mappings, shipping_profiles | account-specific taxonomy and shipping rules | taxonomy and shipping |
| telegram_submissions, telegram_messages, telegram_files | media group, finalisation key, quiet_until; update/message uniqueness; one row per file with download state and the product image it became | telegram; review additions |
| incoming_events, sync_cursors | event dedup key, status; cursor and overlap window | events and cursors |
| operation_intents, job_records, outbox | operation key, status, priority, result, completed_at; job entity/queue reference; transactional handoff with last_error | operations; review additions |
| report_definitions, report_runs | filters, metric version, owner; run trigger (manual/schedule), format, size, expiry, time zone | reports; review additions |
| audit_logs, notifications, settings | append-only audit, delivery state with entity and channel, typed settings | audit, notifications, settings |

## Invariants enforced by the database

| Invariant | Mechanism | Test |
|---|---|---|
| `on_hand >= 0`, `reserved >= 0`, `reserved <= on_hand` | CHECK `products_on_hand_nonnegative`, `products_reserved_nonnegative`, `products_reserved_within_on_hand` | products and stock; `concurrency.test.ts` (12 concurrent decrements of 5 units: 5 succeed, every refusal is a CHECK violation; with 3 reserved of 5, 2 succeed and `products_reserved_within_on_hand` is the deciding constraint; last unit sold twice: one refused) |
| Integers cannot overflow silently | `integer` columns, SQLSTATE 22003 | integer ranges |
| SKU unique per workspace | UNIQUE `products_workspace_sku_unique` | products and stock |
| Statuses valid | enums; named CHECKs (`*_valid`) | each table's block |
| At most one primary image per product | partial UNIQUE `product_images_one_primary_per_product` (at-least-one is a domain rule, I02) | product images |
| Image key, hash, size, mime, product immutable; approved revision payload immutable; approval set once; revisions never deleted | triggers `product_images_guard`, `listing_revisions_guard`, `listing_revisions_set_once`, `listing_revisions_no_delete` | product images; listing revisions; review additions |
| One managed listing per product and account; external listing/offer ID unique per account | UNIQUE and partial UNIQUEs | listings; review additions |
| External refs unique per (account, type, reference) | UNIQUE | listing revisions and external references |
| Unique (account, external order id); unique (order, external line id) | UNIQUE | orders, lines and conflicts |
| Sale movements idempotent | UNIQUE `(workspace_id, idempotency_key)`; a sale needs a source line | inventory ledger |
| Ledger, audit log and financial entries immutable | triggers `inventory_movements_immutable`, `audit_logs_immutable`, `financial_entries_immutable` reject UPDATE and DELETE | inventory ledger; audit; review additions; `app-role.test.ts` |
| One pending-or-successful AI result per scoped input key (a failure releases it) | partial UNIQUE `ai_generations_one_active_per_input` | ai generations |
| Financial entries deduplicated per (account, source, source reference) when a reference exists | partial UNIQUE `financial_entries_source_ref_unique` | review additions |
| Excess orders kept, never negative stock | `order_conflicts` with `allocated + unfulfilled = requested` | orders, lines and conflicts |
| Money exact | `bigint` minor units, currency CHECK, no `numeric`/float anywhere | products and stock; catalog |
| No cascading delete; products archived | all FKs RESTRICT | catalog; no cascading delete |
| Single owner (`user_single_owner`, migration 0002) and single workspace (`workspaces_single`, 0006) | unique indexes on a constant; kept outside the Drizzle schema because declaring one makes `drizzle-kit generate` emit a duplicate | `catalog.test.ts` (one workspace); invariants (users) |
| One owner membership per workspace | partial UNIQUE | workspaces and memberships |
| No marketplace token in clear | `marketplace_accounts` has only `credential_ref`; a test fails on token/secret/password columns | marketplace accounts |
| `updated_at` maintained by the database | `set_updated_at` trigger per table | updated_at; catalog |

## Migrations, roles and the test database

| Invariant | Test |
|---|---|
| Journal append-only with strictly increasing `when`; apply from an empty database; incrementally on 0000 to 0002 with real rows; hand-written 0004 and 0006 re-run harmlessly; two concurrent runners serialised by an advisory lock; 0005 aborts (rolls back) instead of dropping data from a non-empty `ai_generations` or `telegram_messages` | `migrations.test.ts` (scratch database `marketplace_test_empty`) |
| `marketplace_test` equals a fresh migration (fingerprint of columns, constraints, indexes, triggers, enums, functions); test setup fails fast with "marketplace_test drifted: drop it and rerun" | `migrations.test.ts`; `prepareTestDatabase` |
| Test setup empties every public table generically and refuses non-test databases; nothing under `apps/*/src` imports `@marketplace/db/testing` | `setup.test.ts`; `import-guard.test.ts` |
| `marketplace_app`: DML only; refused DDL, TRUNCATE, TEMP tables, schema/table creation, drop, disabling a trigger, `session_replication_role`, writing `drizzle.__drizzle_migrations`, `SET ROLE` owner; 20 connections, `statement_timeout` 30s, `idle_in_transaction_session_timeout` 60s; not superuser; no memberships; covers future tables; idempotent; rotates the password; repairs widened grants (TRUNCATE, REFERENCES, TRIGGER, schema CREATE, TEMP); stores only a client-computed SCRAM verifier (never plaintext in SQL or `pg_authid`) and logs in with the plaintext; rejects missing or non-URL-safe passwords without echoing them | `app-role.test.ts`; `pnpm smoke` runs the production server as this role |

One test run at a time is supported (the tests share `marketplace_test` and the scratch database; an advisory lock only makes the create-if-missing and migrate steps safe).
