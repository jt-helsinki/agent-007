# Etsy adapter (task E04)

Status: built against Etsy's official OpenAPI v3 spec and tested against an in-process fake of it. **Wired into the web and the worker by task E04a (2026-12), and tried against the real API only as far as the "Live check" section below says.** Tags as in `docs/etsy-prerequisites.md`: **[D]** documented there (source named), **[U]** unverified (every statement about Etsy's behaviour is [U] until the live check says otherwise), **[adapter]** a bound chosen here.

Wiring (task E04a, decision #131): Etsy is offered only when `ETSY_API_KEY` and `ETSY_SHARED_SECRET` (the registered app) are both set, on **web and worker**; one without the other stops the worker at start and hides Etsy in the web. Both build `createEtsyProviderFactory` and pass it to `createProviderCatalog({ extra })`. `createEtsyFetch` lets a call reach only `https://api.etsy.com` and never follows a redirect (every call carries the app key, and the API calls a bearer token); the base URL is never read from the environment. The web needs the key and the outbound route (in Docker: the `edge` network) for the OAuth callback, which exchanges the code at `api.etsy.com`; the worker runs every listing and order command. Photos come from the private store through `apps/worker/src/etsy/media-reader.ts` (only the `web-1600` derivative, never the original, which keeps EXIF and GPS). The idempotency records live in the database (`provider_outcomes`, migration `0026`, 30 days) so a restart no longer loses them.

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

Everything the fake asserts about Etsy: exact error texts and status codes for scope, rate limit and validation problems; whether the inventory PUT moves `updated_timestamp`; whether a draft's `materials` may carry the marker without side effects; that the properties endpoint answers for non-leaf nodes (the fake does); `getListingsByShop` filtering by state with the pagination the fake has; the receipts parameters (`min_last_modified`, sort); 429 `retry-after` format; rate limits for a Seller App; token lifetimes; whether a lost activation answer really leaves the listing active; image upload limits. Verified live (E06, `docs/provider-verification.md`): `openapi-ping`, the `x-api-key: <keystring>:<shared secret>` header, `GET /seller-taxonomy/nodes` and `/nodes/<leaf>/properties` parse with the adapter's schemas; the limits seen are 10 per second and 10,000 per day. Everything else here is still unverified. First live use needs a sandbox-style dry run with a throwaway shop before any wiring.

## Tests

`pnpm --filter @marketplace/etsy test` (in the root `test` chain after integrations; no database, no network, no environment). Files in `packages/etsy/test`: `contract.test.ts` runs the shared suite (`runAdapterContractSuite`) with the harness in `support.ts`; `etsy.test.ts` has the Etsy-specific tests (create recovery, duplicate, states, eligibility, scopes and PKCE, money, pagination, orders without buyer detail, rate limit, redaction). The harness lists `seed_orders auth_expired reject_fields rate_limited unavailable internal_error timeout_after_write duplicate_order_delivery short_pages reconcile_item_error`. NOT listed: `auth_flow` (the suite's `auth.begin` sends no PKCE challenge; the flow is covered in `etsy.test.ts`) and `cursor_expired` (the order and listing cursors are offset windows and never expire).

The fake (`@marketplace/etsy/fake`, `createFakeEtsy`) is deterministic: injected clock (`fake.clock.advance`), sequential ids, one-shot faults (`fake.fault`: status with `retry-after`, network error, timeout after write), remote-state accessors (`seedListing`, `drift`, `setState`, `deleteListing`, `seedReceipt`), a token endpoint with rotation and PKCE, no dependencies. It logs requests without headers.

### Contract matrix (task E05)

`test/contract-matrix.test.ts` names each E05 topic and proves it against the fake (contract-derived fixtures, NOT recorded from real traffic; nothing here proves real Etsy behaviour). Topic to describe block: rate limits (`rate limit`: 429, `Retry-After`, no self-retry, clamp), token expiry (`token expiry and refresh`: expired, refused, explicit refresh, then call proceeds; spent and revoked tokens), invalid scopes (`invalid scopes`: exact four, each missing scope, a wider grant is only `degraded`/`scope_unexpected` in `auth.health`), page cursors (`page cursors`), ambiguous create recovery (`ambiguous create recovery`), sanitised fixtures (`leak scan`: no token, secret, email or buyer detail in a fixture, result, error or console line; provider text is only partly redacted, so a buyer NAME echoed in provider text would pass through `message`), webhook replay and auth (NOT APPLICABLE: no webhook exists, the manifest declares none and there is no `verifyEvent`). The adapter never refreshes by itself: an expired token is refused locally (`auth_expired`, no request) and the worker runs `auth.refresh`.

## Known limits and open points (review, 2026-12-06)

- **Restart and `duplicate`.** Since E04a the outcome records are persistent (`provider_outcomes`), so a restart no longer turns a lost final answer into `duplicate`: the retry finds the listing by the remembered id and finishes it (test `persistent idempotency stores`). A replayed answer is the listing AS RECORDED (its `remoteRevision` and `observedAt` are from that moment): no worker code reads the `replayed` flag, so a caller treats it as current. That is safe within the retry horizon of a command (Graphile backoff, about 6 hours) and wrong only if the listing changed on Etsy in between, which the next write's revision check would catch. A record is still only a convenience: a store write that fails is ignored (the write on Etsy is already done), and a record older than 30 days is gone. Without a record (the first run before E04a, an expired record, a failed write) the old behaviour holds: if the last PATCH of a create applied and its answer was lost, the marker is gone and the retry answers `duplicate` with the listing's id, which cannot be told from a foreign listing with the same SKU. Decision #143: the listing core never adopts or retries it. `settleCommand` fails the create with `duplicate` and flags the listing as drifted and unlinked, so the S04 reconciliation offers the remote listing to the owner as an orphan to adopt (with its duplicate-exposure warning). The id is not stored on the listing. Tests: `create recovery after a restart` in `etsy.test.ts`; `duplicate create` in `apps/worker/test/listing-commands.test.ts`.
- A draft with the same SKU and no marker is adopted as ours, even if an earlier create attempt under a different idempotency key left it. Accepted for now; the reasoning is not recorded in a decision.
- Tested only on the fake: scan limit (`scan_limit`), multi-page recovery scans, image limits and the surplus-image delete, `rate limit` forms other than a numeric `retry-after`, and `eligibility_invalid` on update. Listed so nobody reads them as covered.
- The package has no Stryker baseline (`pnpm mutate:*` has no Etsy target). Its production dependencies are covered by the licence inventory since `apps/web` depends on it (E04a).
- Docker: `packages/etsy/package.json` is now copied in `web.Dockerfile` and `worker.Dockerfile` (E04a); see `docs/operations/platform-verification.md` for what image builds were run.
- PKCE: the M03 flow (`apps/web/src/server/accounts.core.ts`) always sends an S256 `codeChallenge` (base64url SHA-256 of the verifier) to `auth.begin`, which Etsy's adapter requires; the shared suite's `auth_flow` case does not, so it is skipped here and the flow is covered in `etsy.test.ts`.

## Wiring follow-up

Done in E04a: the factory in web and worker, the Etsy-only fetch, the storage-backed photo reader, the persistent idempotency records, the variables and the compose, Dockerfile and Railway entries. **Still open:** manifest `rateLimits` once Etsy's real limits are known, a Stryker baseline, and the live check below until its items are all ticked.

## Live check (a development shop, read only first)

The step-by-step controlled live test, with the approval points, is in `docs/provider-verification.md` (task E06); this section keeps the Etsy detail.

Run against the owner's Etsy development shop. Nothing is "verified against Etsy" until it appears here with a date.

1. Register the redirect URI `<APP_URL>/api/oauth/callback` on the Etsy app (the keystring and shared secret are `ETSY_API_KEY` and `ETSY_SHARED_SECRET`, never written in any file).
2. `GET /v3/application/openapi-ping` with the app key: proves the key is accepted.
3. Connect the shop through the app (Settings, Accounts, Etsy): the owner's browser does the consent. Expect the granted scopes to be exactly the four of decision #132.
4. A read-only call (`auth.health`, shop and listing lookup). No write is attempted without the owner's explicit go-ahead for that step.

Results (dated entries only):

- **2026-12-27, step 2 passed.** `GET /v3/application/openapi-ping` with the registered app key answered 200 and a body holding `application_id` only. This proves Etsy accepts the key format `x-api-key: <keystring>:<shared secret>` that the adapter sends. Nothing else about Etsy's behaviour was observed.
- **Steps 1, 3 and 4 are NOT done** (redirect URI registration, the owner's browser consent and the read-only shop calls). Until they are, every Etsy behaviour in this document except the key header is **[U] unverified**.
