# Data model (task I01)

Implements `docs/architecture.md` section 5. Source: `packages/db/src/schema/*.ts`; migrations: `packages/db/drizzle/` (`0003` generated core schema, `0004` hand-written triggers, `0005` generated review fixes, `0006` hand-written triggers and single-workspace index, `0007` hand-written stock guard). Tests: `packages/db/test/` (real PostgreSQL, `marketplace_test`). "Test" below names the `describe` block in `invariants.test.ts` unless another file is given. Each row is a violating statement that the DATABASE must refuse; `catalog.test.ts` fails if a constraint, index or trigger name is neither named in a test nor allowlisted with a reason (`test/constraint-allowlist.txt`).

**Scope of the guarantees.** The database-enforced immutability (append-only ledgers, immutable and set-once columns) and the no-TRUNCATE/no-DDL rule hold against the APP ROLE (`marketplace_app`, used by web and worker). The owner role is trusted: in the Docker image it is a superuser and can TRUNCATE, `ALTER TABLE ... DISABLE TRIGGER` or `SET session_replication_role = replica`. Do not run application code as the owner.

## Conventions (all business tables)

UUID key from `gen_random_uuid()`; `workspace_id` NOT NULL FK to `workspaces` (RESTRICT); `timestamptz` `created_at` and `updated_at` (append-only ledgers have no `updated_at`); `updated_at` is set by a database trigger (`<table>_set_updated_at`) on every table that has the column; editable records have `version integer default 1 CHECK (version >= 1)` bumped by version-checked UPDATEs (there is deliberately no version trigger); money is `bigint` minor units next to a `char(3)` currency with a `^[A-Z]{3}$` CHECK (nullable money has a nullable, paired currency; AI cost is `cost_micros`, millionths of the currency); quantities are integers; every foreign key is `ON DELETE RESTRICT` except Better Auth's own cascades. "Blank" text CHECKs reject empty and whitespace-only values of any kind (space, tab, newline, CR, no-break space). Test: `catalog.test.ts`.

Enums vs CHECK: the closed state machines of architecture section 6 (`product_status`, `listing_desired_state`, `listing_observed_state`, `listing_operation_state`) are `pgEnum`s. Every other fixed set is `text` plus a named CHECK, because a CHECK can be replaced in an ordinary migration, while an enum value can never be removed and `ALTER TYPE ... ADD VALUE` cannot be used in the transaction that adds it.

**Open vocabularies (no CHECK on purpose; adapters and jobs extend them):** `operation_intents.operation_type` and `target_type`, `incoming_events.source`, `financial_entries.source`, `audit_logs.action` and `target_type`, `notifications.kind` and `channel`, `job_records.job_type`, `queue_name` and `entity_type`, `outbox.topic`. The application validates them.

**Known gaps, recorded on purpose.** (1) Workspace consistency across parent and child rows (a listing in workspace B pointing at a product of workspace A) is enforced by the application, not the database: there is one workspace (decision #11, `workspaces_single`); a test documents the gap. (2) Columns named `account_id` mean `marketplace_accounts.id`, never Better Auth's `account` table (credentials of the login user). (3) `products.version` semantics were settled in I02: it counts CONTENT edits only (see *Domain rules*). (4) `on_hand` equals the ledger sum is a periodic reconciliation (`inventoryLedgerSum`), not a constraint; since `0007` a trigger refuses a plain UPDATE of `on_hand`/`reserved` (an accident guard, see below), but the sum itself is not enforced.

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
| `on_hand` and `reserved` change only on the ledger path (an ACCIDENT guard: the trigger refuses an UPDATE of either column unless the transaction-local setting `app.stock_write` is `on`, which `applyInventoryMovement` sets around its own UPDATE; any session, the app role included, can set it, so this is not a security boundary; INSERT and other columns are unaffected) | migration `0007`, trigger `products_stock_guard` | products and stock; `app-role.test.ts`; `inventory.test.ts` (stock guard) |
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

## Domain rules (task I02)

**`apps/web` does not use `@marketplace/domain` or the stock transaction layer yet:** the spike server functions still use the old code. Wiring comes with I03/I05.

Pure rules live in `packages/domain` (`@marketplace/domain`: TypeScript only, no database, no I/O, no clock, no randomness, no dependencies; its tests need no database and bundle it for the browser). `packages/db` imports it, never the reverse. The transactional use of the rules is `packages/db/src/inventory.ts`. `@marketplace/domain/testing` is a test-only subpath (the shared seeded generator).

| Rule | Where | Tests |
|---|---|---|
| Closed value lists (product status, listing desired/observed/operation, movement reasons, intent statuses and every other fixed set) | `domain/src/values.ts` as `as const` tuples (and `VALUE_LISTS`); `packages/db/src/schema/*.ts` imports them for `pgEnum` and the named CHECKs. Changing a list changes the schema: `pnpm db:generate` and a new migration | `values.test.ts`; `domain-wiring.test.ts` (every enum label and CHECK definition equals its tuple); `pnpm db:generate` reports "No schema changes"; `migrations.test.ts` drift guard |
| Money | `domain/src/money.ts` | `money.test.ts` (tables, int64 boundaries, rational oracle for allocation, tie properties); `packages/db/test/money.test.ts` (real bigint column) |
| Product status machine (UNLISTED, LISTED, SOLD) | `domain/src/product-state.ts` (`nextProductStatus`, typed errors) | `product-state.test.ts` (3 statuses x 9 events) |
| Listing display state from desired, observed, operation, error, drift | `domain/src/listing-state.ts` (documented precedence) | `listing-state.test.ts` (all 200 combinations; vocabulary checked against `docs/architecture.md` section 6) |
| Inventory arithmetic and movement planning | `domain/src/inventory.ts` (`available`, `planMovement`, ledger sum, replay matching) | `inventory.test.ts` (table, seeded random runs, R19 shape, conflict shape) |
| Revision approval, material fields, payload hash | `domain/src/revision.ts`, `canonical.ts` (canonical JSON, SHA-256) | `revision.test.ts`, `canonical.test.ts` |
| Idempotency keys | `domain/src/idempotency.ts` | `idempotency.test.ts` (injectivity over every family) |
| Purity | `domain/src` imports nothing but itself | `purity.test.ts` (recursive scan; Vite browser bundle has no `node:`) |
| Stock transaction (lock, dedupe by key, plan, ledger row + stock + SOLD in one transaction) | `packages/db/src/inventory.ts` (`applyInventoryMovement`, `applyInventoryMovements`, `transitionProductStatus`, `inventoryLedgerSum`) | `packages/db/test/inventory.test.ts` |

**Money.** `Money = { minor: bigint, currency }`: signed minor units plus an ISO 4217 code from the exponent table in `money.ts` (EUR, USD, GBP, SEK, NOK, DKK, CHF, PLN, CZK, HUF = 2; JPY, KRW = 0; KWD, BHD = 3; an unknown currency is an error; extend the table to add one). Every amount must fit int64 (the column is `bigint`); beyond it is an `overflow` error, never a wrap. Parsing from text is strict (`"12.34"`: no exponent notation, thousands separators, signs other than `-`, leading zeros such as `00.5`, or more decimals than the currency has; fewer decimals are accepted (`0.0`, `12.3`); negatives only with `allowNegative`). **Wire format** (JSON, SSE, exports, jsonb such as `listing_revisions.payload`): `{ "minor": "1234", "currency": "EUR" }` with `minor` a decimal STRING, via `moneyToJSON` / `moneyFromJSON` (a raw bigint makes `JSON.stringify` throw and a JSON number would lose precision, so numbers are refused on input; node-postgres also returns `bigint` columns as strings). Arithmetic is same-currency only (`currency_mismatch` otherwise; there is no conversion), multiplication takes an integer quantity, `allocateMoney`/`splitMoney` always sum to the original (remainder to the largest fractional parts, ties to the earlier share), and `percentOf` takes the percentage as a decimal string and a REQUIRED rounding mode (`half_even` or `half_up`; `half_up` rounds halves away from zero). AI cost (`cost_micros`) is millionths of its currency and is not a `Money`.

**`products.version` counts CONTENT edits only.** Any edit of a material field (title, description, keywords, category, condition, attributes, price and currency, image order or primary image, per-account overrides) or a non-material content field (internal notes, location, cost, SKU, original title) bumps it; stock changes (`on_hand`, `reserved`), status, review status and archiving NEVER do. A sale therefore does not 409 the editor and does not touch approvals, and `operation_intents.expected_product_version` means "the content I acted on is unchanged". The field lists are defined once in `revision.ts` (`MATERIAL_FIELDS`, `NON_MATERIAL_CONTENT_FIELDS`, `STATE_FIELDS`, `classifyEdit`). Servers that edit a product bump the version with a version-checked UPDATE only when `classifyEdit(changedFields).bumpsVersion` is true; the inventory functions never bump it.

**Approval** binds a listing revision to a product version AND the SHA-256 of the canonical payload (`payloadHash`: sorted keys, bigint money as strings, no floats, no `undefined`, no lone surrogates, schema version included). An approval is current while the payload computed from today's content and the account overrides hashes to the same value, so a material edit invalidates it and a non-material edit (which bumps the version but not the hash) does not. `canPublish(revision, product, account)` lists every blocking reason: archived or SOLD product, no stock, disabled account, unapproved or stale revision, a corrupted stored payload, and missing channel fields (override first, then payload).

**SOLD rule (decision A19).** A product becomes SOLD only when a committed sale leaves `on_hand = 0`. Units on hand that are all reserved (for example on_hand 3, reserved 3) leave the status unchanged with available 0; if the reservations end the stock is available again with no manual restock. Stock alone never un-sells a product: SOLD to UNLISTED needs the explicit `restock_approved` event through `transitionProductStatus`.

**Stock transaction.** `applyInventoryMovement(db | tx, { workspaceId, productId, movement, idempotencyKey, incomingEventId? })`: `SELECT ... FOR UPDATE` on the product (workspace-scoped), return the stored result if the key exists, plan with `planMovement`, insert the immutable ledger row, update `on_hand`/`reserved` (and SOLD per the rule above), all in one transaction (a savepoint when the caller passes a `Tx`), with the stock guard opened for that one UPDATE.
- **Conflicts.** Insufficient stock applies only the available units and returns `{ status: 'conflict', requested, allocated, available, unfulfilled }`. `allocated` is ALWAYS the units actually applied (0 when `movement` is null); `available` is the pool the check ran against. requested = allocated + unfulfilled is exactly what `order_conflicts` accepts (the zero-allocation shape included; a second conflict for the same line hits `order_conflicts_line_unique`). Only a sale or reservation can be partial; every other conflict is all or nothing.
- **Zero-allocation conflicts write no ledger row** (the ledger CHECK forbids a zero movement). A replay of such an event finds nothing under its key and re-plans against the CURRENT stock, so after a restock it would be applied (pinned by a test). S02 MUST look up `order_conflicts` by `order_line_id` before calling and not call again for a line that already has a conflict.
- **Key reuse.** The same key returns the stored result. A key used for a different reason, product, order line, incoming event (when passed) or direction throws `idempotency_key_reused`, including when the same key is used concurrently for two different products (the loser's unique violation is caught and re-checked). A partial sale stored with fewer units than requested counts as a replay when asked again for the same or a LARGER quantity; asking for fewer is key reuse. So a line's quantity must be immutable per key (S02 owns that). Keys for `cancellation` and `return_restock` take an optional discriminator (the provider's cancellation or refund event id) so two partial cancellations of one line do not collide.
- **Several products.** `applyInventoryMovements(tx, items)` sorts by product id before locking; any code that locks two products must use the same order. A deadlock (SQLSTATE `40P01`) or serialisation failure (`40001`) means retry the OUTERMOST transaction from its start. READ COMMITTED (the default) is assumed.
- **Stock guard.** Migration `0007` (`products_stock_guard`) refuses a plain UPDATE of `on_hand`/`reserved` unless `app.stock_write = 'on'` (transaction-local). It is an accident guard: the app role can set the setting, and the owner is trusted. Tests that change stock directly on purpose use `withStockWrite` (`test/helpers.ts`). The ledger sum itself is still a reconciliation (`inventoryLedgerSum`).
- Restocks after cancellation or return need `restockApproved: true` (R20). Reservation-to-sale conversion is one `sale` movement with `fromReservation: true`, keyed `orderLineMovementKey({ orderLineId, transition: 'reservation_to_sale' })`, so it applies once.
