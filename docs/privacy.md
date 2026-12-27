# Privacy and personal data (task H04)

Scope: what personal data this system stores, where it must never go, and what is NOT decided yet (retention). Written for the single owner who is the data controller for any buyer data. The legal review (EU/GDPR, architecture §11) is still required before production and is not replaced by this page.

## Whose data

| Who | What the system holds | Why |
|---|---|---|
| The people who sign in (the owner and any operator Clerk lets in) | email and name (copied from Clerk; no password, no session, no IP address is stored here), Telegram numeric sender ids (settings, worker environment) | sign-in, allowlist |
| Buyers (from marketplace orders) | ONE opaque buyer reference per order (`customer_orders.buyer_ref`), set once, never a name, address, email, phone or country | grouping repeat orders, sale detail screen |
| Nobody else | the Telegram chat id of the owner (settings key `notifications.telegram`, shown masked) | notifications |

## Inventory guard

`packages/db/test/pii-inventory.test.ts` fails when a table or column whose NAME looks like personal data (buyer, customer, email, phone, address, postal, recipient, name parts, country, contact, user agent, ...) exists in the schema and is not listed below, and when a listed entry no longer exists. Adding such a column therefore needs an entry here with what it holds and a retention statement. The test cannot see inside `jsonb` columns: those are covered by the payload tests named in "Where buyer data must not go".

<!-- pii-inventory:start -->
| Entry | Holds | Class | Retention |
|---|---|---|---|
| `customer_orders.*` | order facts: external order id, statuses, amounts, dates | business record, buyer-linked through `buyer_ref` only | not decided (finding H04-F09) |
| `customer_orders.buyer_ref` | opaque marketplace buyer reference or public handle (M01 contract: never a real name or contact detail) | buyer pseudonym | not decided (H04-F09) |
| `user.email` | the person's email (copied from Clerk) | owner and operators | life of the installation |
| `user.email_verified` | a flag (always true: only verified Clerk addresses are mirrored), not personal data in itself | owner and operators | with the user |
<!-- pii-inventory:end -->

## What buyer data exists today (inventory, read from code and tests)

- The M01 order contract (`packages/integrations/src/orders.ts`) is strict: `buyer` holds only `ref` and `countryCode`; a name, address, email or phone is refused by the schema (tested in the integrations contract suite).
- Ingestion (`packages/db/src/order-ingestion.ts`) stores `ref` as `customer_orders.buyer_ref` and DROPS the country code (no column exists for it; the guard above would flag one).
- `incoming_events.payload` for orders is ids, statuses, instants and amounts only (`orderEventPayload`, `packages/domain/src/orders.ts`): no title, no buyer reference, no country (`packages/db/test/order-ingestion.test.ts`).
- eBay (task E02): the adapter's buyer reference is a hash of the eBay buyer username (a public name, unsalted, so it can be guessed and can drift if the buyer renames); no name, address, e-mail or phone is read into any output. `provider_outcomes` also holds the eBay listing record for 30 days.
- `provider_outcomes.value` (E04a, `docs/data-model.md`) keeps the seller's own listing title and url for up to 30 days, so a replayed create can answer as the first one did; no buyer data. It travels in backups like any table.
- Audit events, job payloads, notifications and logs carry ids and counts only (S01, C06; the logging call sites were reviewed for H04: `docs/security-review.md`, control C-LOG).
- Reports and exports (`reports.core.ts`, `report-export`) read amounts, counts and product data. `buyer_ref` is not part of any report or export column (read, and the export documents are built from report results only).
- The sale detail drawer shows `buyer_ref` to the signed-in owner (`sales-dto.ts`).
- Backups: a Restic snapshot holds the whole database, so `buyer_ref` and the mirrored e-mail addresses travel with it (`docs/backup.md`, *Personal data and retention*). An erasure in the live database does not reach older snapshots until they age out under `--prune` retention (default 48 hourly, 30 daily, 12 weekly, 12 monthly: up to a year).
- AI: provider is fixtures only (decision #15); no product photo or buyer data leaves the machine today. `ai_generations.raw_response` exists and is empty for fixtures; its retention must be decided with the first real provider (H04-F13, decision #127).

## Clerk, a third party that holds login data (task H12, decision #158)

People sign in through Clerk (clerk.com). Clerk holds each person's e-mail address, name, authentication factors and sign-in metadata (device, IP, time). The app copies only the e-mail address and name into its own `user` table (plus Clerk's user id), and it sends Clerk nothing about products, orders or buyers. No buyer data goes to Clerk. While Clerk is unavailable nobody can sign in. Sign-ups are closed in the Clerk dashboard (the owner's setting; the code cannot verify it): anyone in that Clerk application can use the whole app. Clerk's own terms, location of processing and retention were NOT reviewed here.

## Where buyer data must not go

Event payloads, audit `change`, job payloads, `job_records` and `job_retry_events`, notification `params`, log lines, adapter errors (`adapterError()` redacts emails and tokens), reconciliation snapshots, DTOs of the reports. Tests: `order-ingestion.test.ts` (payloads), `notifications.test.ts` (rows hold ids and counts), `redact.test.ts` in the integrations package, the logging review in `docs/security-review.md`.

## Not decided: retention and erasure (finding H04-F09)

No retention period exists for buyer-linked rows, for sessions, for `job_records`, `audit_logs`, `incoming_events`, finished Graphile jobs or backups, and no erasure or export procedure exists. Nothing is deleted automatically, on purpose, until the owner decides (financial records usually have a statutory minimum that overrides erasure requests: needs advice). Decision proposal #127 (open; the owner decides). Until it is accepted: do not add a purge job and do not hand-delete order rows.
