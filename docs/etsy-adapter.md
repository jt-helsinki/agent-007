# Etsy adapter (task E04)

Status: built against Etsy's official OpenAPI v3 spec and tested ONLY against an in-process fake of it. No call to Etsy was ever made, no app is registered, no key exists. Tags as in `docs/etsy-prerequisites.md`: **[D]** documented there (source named), **[U]** not verified. **[adapter]** marks a bound that is OURS, not Etsy's (Etsy may refuse earlier or accept more). **[fake]** marks fake behaviour that mirrors the spec or an adapter bound, never a measured Etsy fact.

Not wired (decision #131): `packages/etsy` (`@marketplace/etsy`) is not imported by `apps/web`, `apps/worker`, compose or the Dockerfile. No new variable, no egress change. `createProviderCatalog({ extra })` in `@marketplace/integrations/providers` is the one hook for it.

## Decisions it implements

| Decision | Behaviour |
|---|---|
| #132 scopes | The manifest asks for exactly `shops_r listings_r listings_w transactions_r`. No listing delete endpoint is ever called; images of OUR listing are deleted only to match a shorter draft. `auth.health` reports `missingScopes`; a 403 about scope or token maps to `auth_expired`. |
| #133 eligibility | `who_made`, `when_made`, `is_supply` come per listing from `providerFields`, never defaulted or inferred. Missing: `validation_rejected` with issue `eligibility_missing` on `providerFields.<field>`, before any write. Invalid value: `eligibility_invalid`. |
| #134 states | `active` active, `inactive` inactive, `draft` draft, `sold_out` sold, `expired` inactive, `removed` unknown. Relisting an expired listing is refused. |
| #135 create recovery | Etsy has no idempotency key. A draft is created with a marker (a token derived from the idempotency key) in `materials`; the SKU goes in the inventory. ONE last PATCH activates (if `publish`) and clears the marker. A retry scans the shop (draft, active, inactive, sold_out, expired): a listing with OUR marker is adopted (`replayed: true`), a draft with the SKU is adopted, a non-draft with the SKU and no marker is `duplicate` with `existingRemoteId`. |

## Wire facts the adapter relies on

- Base `https://api.etsy.com/v3/application`; token `https://api.etsy.com/v3/public/oauth/token`; connect `https://www.etsy.com/oauth/connect`. [D] AUTH, REQ
- `x-api-key: <keystring>:<shared secret>` on every call; owner calls add `Authorization: Bearer`. PKCE S256 is required: `auth.begin` without `codeChallenge` is refused. [D] AUTH, QS
- Create, update and properties are form bodies (arrays comma-joined); inventory PUT is JSON; image upload is multipart. [D] SPEC
- The refresh token rotates: every refresh stores the returned one under a NEW credential reference. [D] AUTH
- Price is a decimal in major units on create and a number in the inventory offering; the adapter converts exactly (no float arithmetic). [D] SPEC
- Revision: `e1-` plus 24 hex of a hash of state, title, description, quantity, price, taxonomy, shipping, return, readiness, eligibility fields, sorted tags and materials and `updated_timestamp`. Etsy gives no ETag. An inventory PUT does not move `updated_timestamp` [fake: assumed], so quantity and price are in the hash. [adapter]
- Every write reads first and treats an already-visible effect as a replay. Outcomes are also kept per provider object in memory (`IdempotencyStore`, `pendingCreates`), which does not survive a restart. After a restart, if the last PATCH of a create was applied but its answer was lost, the marker is gone and the retry answers `duplicate` with the listing's id (the core does not adopt it: decision #143, see below). [adapter]

## Credentials and scopes as enforced [adapter]

- `auth.begin` refuses any scope outside the manifest (`validation_rejected`, issue `scope_not_allowed`); a caller may narrow the request, never widen it. `auth.health` reports `degraded` with reason `scope_unexpected` when the stored grant is WIDER than the manifest (for example `listings_d`), as well as `scope_missing` when it is narrower.
- A token exchange spends the one-time code, or the old refresh token (Etsy rotates it). The credential write after it is tried three times; if it still fails the answer is `auth_expired` with `providerCode: credential_store_failed` (reconnect), never a retryable `unavailable`, because repeating the call would present a spent token. The old credential reference is never deleted by the adapter (the core's job).
- A listing URL from Etsy is kept only when it is `https` on `etsy.com`; anything else becomes `null`.
- The buyer reference is a pseudonym: a hash of the numeric Etsy buyer id, which is guessable, so the id can be recovered by enumeration. Keep it out of anything shown outside the app.
- `baseUrl` (adapter and http deps) redirects every authenticated call, with `x-api-key` and the bearer token. The wiring task must NOT take it from the environment or user input in production (the Telegram `TELEGRAM_API_BASE` rule is the model: loopback only, behind an explicit flag).
- `state` and `redirectUri` are not checked by the adapter (the core's `/api/oauth/callback` does); PKCE is checked here.

## Adapter-side bounds [adapter]

Title 140 characters and description 10 000 (Etsy states none); quantity 1 to 999 (0 through the inventory endpoint is unverified: the core ends a listing instead); images JPEG or PNG, 10 MiB each, at most 20 (20 is [D] SPEC); at most 13 tags; scan limit 50 pages of 100 for create recovery (then `conflict`, `scan_limit`); taxonomy and shop caches 6 h and 15 min; request timeout 60 s; idempotency memory 2 000 entries; page size 100. Variations (more than one product or offering) are refused for price and quantity and never overwritten.

## Not verified [U]

Everything the fake asserts about Etsy: exact error texts and status codes for scope, rate limit and validation problems; whether the inventory PUT moves `updated_timestamp`; whether a draft's `materials` may carry the marker without side effects; that the properties endpoint answers for non-leaf nodes (the fake does); `getListingsByShop` filtering by state with the pagination the fake has; the receipts parameters (`min_last_modified`, sort); 429 `retry-after` format; rate limits for a Seller App; token lifetimes; whether a lost activation answer really leaves the listing active; image upload limits. First live use needs a sandbox-style dry run with a throwaway shop before any wiring.

## Tests

`pnpm --filter @marketplace/etsy test` (in the root `test` chain after integrations; no database, no network, no environment). Files in `packages/etsy/test`: `contract.test.ts` runs the shared suite (`runAdapterContractSuite`) with the harness in `support.ts`; `etsy.test.ts` has the Etsy-specific tests (create recovery, duplicate, states, eligibility, scopes and PKCE, money, pagination, orders without buyer detail, rate limit, redaction). The harness lists `seed_orders auth_expired reject_fields rate_limited unavailable internal_error timeout_after_write duplicate_order_delivery short_pages reconcile_item_error`. NOT listed: `auth_flow` (the suite's `auth.begin` sends no PKCE challenge; the flow is covered in `etsy.test.ts`) and `cursor_expired` (the order and listing cursors are offset windows and never expire).

The fake (`@marketplace/etsy/fake`, `createFakeEtsy`) is deterministic: injected clock (`fake.clock.advance`), sequential ids, one-shot faults (`fake.fault`: status with `retry-after`, network error, timeout after write), remote-state accessors (`seedListing`, `drift`, `setState`, `deleteListing`, `seedReceipt`), a token endpoint with rotation and PKCE, no dependencies. It logs requests without headers.

## Known limits and open points (review, 2026-12-06)

- **Restart and `duplicate`.** The outcome store lives in memory. If the last PATCH of a create applied and its answer was lost, a restart loses the marker and the retry answers `duplicate` with the listing's id, which cannot be told from a foreign listing with the same SKU. Decision #143: the listing core never adopts or retries it. `settleCommand` fails the create with `duplicate` and flags the listing as drifted and unlinked, so the S04 reconciliation offers the remote listing to the owner as an orphan to adopt (with its duplicate-exposure warning). The id is not stored on the listing. Tests: `create recovery after a restart` in `etsy.test.ts`; `duplicate create` in `apps/worker/test/listing-commands.test.ts`.
- A draft with the same SKU and no marker is adopted as ours, even if an earlier create attempt under a different idempotency key left it. Accepted for now; the reasoning is not recorded in a decision.
- Tested only on the fake: scan limit (`scan_limit`), multi-page recovery scans, image limits and the surplus-image delete, `rate limit` forms other than a numeric `retry-after`, and `eligibility_invalid` on update. Listed so nobody reads them as covered.
- The package has no Stryker baseline (`pnpm mutate:*` has no Etsy target) and is not in `scripts/license-inventory.py` (production workspaces only); the wiring task adds it to the licence inventory.
- Docker: the web image copies only listed `package.json` files before `pnpm install --frozen-lockfile`; `packages/etsy` is not listed. A simulated install of that layout accepted the lockfile ("Lockfile is up to date") but no real image build or `scripts/stack-smoke.sh` was run.
- The M03 OAuth flow must send a PKCE `codeChallenge` for Etsy; the shared suite's `auth_flow` case does not, so it is skipped here and the flow is covered in `etsy.test.ts`.

## Wiring follow-up (not this task)

A task after the owner registers a Seller App: build `createEtsyProviderFactory({ fetch, key, media })` in web and worker with the keystring and shared secret in the vault or `stack.env` (new secrets, a decision), a storage-backed `MediaReader`, the `api.etsy.com` egress for the worker, a persistent idempotency store if wanted, manifest `rateLimits` once Etsy's are known, and a live dry run.
