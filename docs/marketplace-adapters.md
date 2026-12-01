# Marketplace adapters: the contract (task M01, decision A08)

`packages/integrations` (`@marketplace/integrations`) is the provider-neutral CONTRACT between core inventory and marketplace adapters. It holds types, zod schemas, the capability manifest, the registry and a capability-gated caller. It contains no provider code and names no marketplace; providers appear only as values of `key` (tests use a made-up `example`). It is pure: no database, no network, no environment, no clock of its own. Its only dependencies are `@marketplace/domain` (currencies, state vocabularies) and `zod` 4.6.7 (already used by db, web and worker). It never imports `@marketplace/db`, `better-auth` or anything under `apps/`; a test enforces this. Real adapters (the M02 mock, E02/E04 later) live in their own modules and register with the registry at start-up. The web and the worker use it since M03 (through `callOperation` only).

## Pieces

| File (`src/`) | What |
|---|---|
| `errors.ts`, `redact.ts` | `Result<T>` (`{ok:true,value}` or `{ok:false,error}`), `AdapterError`, the closed code vocabulary, `adapterError()`, `actionForError()`, `redactText()` |
| `manifest.ts`, `operations.ts` | `CapabilityManifest` (schema version 1), `capabilityManifestSchema`, `parseManifest()`, the 21 operations |
| `account.ts` | `AccountScope`, `AccountContext` |
| `auth.ts` | begin, complete, refresh, health shapes |
| `draft.ts`, `validation.ts` | `ListingDraft`, `ListingPatch`, `ValidationReport`, `checkDraftAgainstManifest()` |
| `taxonomy.ts`, `listings.ts`, `orders.ts`, `reconcile.ts` | normalised inputs and outputs per operation |
| `adapter.ts` | `MarketplaceAdapter`, `OPERATION_SPECS`, `callOperation()` |
| `registry.ts` | `AdapterRegistry`, `createAdapterRegistry()`, `RegistryError` |
| `contract.ts` | `assertAdapterContract()` / `checkAdapterContract()` (static checks) |
| `mock/`, `suite/` | the M02 mock provider and the reusable behavioural contract suite (subpath exports, not in the root) |

## Results and errors

Every operation returns `Promise<Result<T>>` and does not throw for provider or user problems. `AdapterError` is `{ code, message, retryable, outcomeUnknown, providerCode?, retryAfterSeconds?, issues?, currentRemoteRevision?, existingRemoteId? }`. The code vocabulary is closed; the flags are a function of the code (the schema rejects forged flags):

| Code | retryable | outcomeUnknown | Meaning / what the core does (`actionForError`) |
|---|---|---|---|
| `auth_expired` | no | no | refresh the token or ask the owner to reconnect, then repeat (`refresh_auth`) |
| `rate_limited` | yes | no | wait `retryAfterSeconds` (always present, default 60) (`retry_later`) |
| `validation_rejected` | no | no | carries `issues` (field level); the owner fixes the data (`fix_data`) |
| `not_found` | no | no | remote object missing (`reread`) |
| `conflict` | no | no | remote state conflicts with the request; `currentRemoteRevision` when known (`reread`) |
| `stale_revision` | no | no | `expectedRemoteRevision` no longer matches; re-read, then decide (`reread`) |
| `duplicate` | no | no | already exists; `existingRemoteId` when known (`reread`) |
| `timeout_after_write` | no | YES | the write may have happened: RECONCILE, never blindly retry (`reconcile`) |
| `unavailable` | yes | no | provider down or refusing before processing |
| `unsupported_capability` | no | no | the manifest does not declare the operation |
| `internal` | no | producer's choice | unexpected adapter failure; `true` for a write that failed in an unexpected place |

`actionForError` checks `outcomeUnknown` first, so an unknown-outcome error is always `reconcile`, whatever its code.

**No secrets or PII in errors.** Messages are produced by `adapterError()`, which ALWAYS runs `redactText`: control characters removed, `Authorization`/`Bearer`/`Basic` values, `key=value` secrets (token, secret, password, api key, signature ...), JWTs, URL user info and query strings, emails, digit runs of 8 or more (also grouped by spaces or dashes), well-known key prefixes and 24-plus character mixed letter/digit runs are masked; the text is bounded to 300 characters. Redaction is idempotent. It is a last line of defence: adapters map provider failures to a code plus a SHORT message and never forward raw provider payloads. `providerCode` is a short redacted token for the audit trail; never branch on it.

## Capability manifest

`capabilityManifestSchema` describes one provider as plain JSON: `key` (the `marketplace_accounts` provider key format), `version`, `displayName`, `operations` (the exact set the adapter implements; `auth.health` is mandatory), `environments` (`mock`, `sandbox`, `production`: the existing `ACCOUNT_ENVIRONMENTS`), `regions` and `requiresRegion`, `accountFields` (schema-driven account settings the generic form renders), `auth` (methods `oauth2`, `oauth2_pkce`, `api_key`, `none`; requested scopes; refreshable tokens), `listing` (modes `fixed_price`, `auction`, `classified`; requires category or condition; native idempotency; inventory update), `limits` (title and description length, quantity range, currencies, image and video count, bytes and mime types), `taxonomy` (lookup `none`/`search`/`tree`, required attributes, conditions, policy kinds), `orders` (polling, webhook topics, page size, buyer data level), `rateLimits` (hints). Cross-field rules keep it honest (for example `orders.list` needs `orders.polling`; taxonomy operations need a lookup; `auth.begin` and `auth.complete` go together and need an OAuth method; `set_quantity` and `inventoryUpdate` go together). `parseManifest(unknown)` validates without throwing, so a stored `marketplace_accounts.capabilities` object can be re-checked. Account columns (M04) and provider catalog cards (M03) are generated from `registry.list()`.

## Operations

| Operation | Method | Input -> output |
|---|---|---|
| `auth.begin` / `auth.complete` | `beginAuth`, `completeAuth` | redirect URI, state, PKCE challenge -> authorisation URL; code, state, verifier -> `AuthGrant` (credential REFERENCE, account id, region, scopes, expiry) |
| `auth.refresh` | `refreshAuth` | -> new reference, scopes, expiry |
| `auth.health` | `checkHealth` | -> status (`healthy`, `degraded`, `failing`, `reauth_required`), missing scopes, fixed `reason` code |
| `listing.validate` | `validateListing` | `ListingDraft` -> `ValidationReport` (`valid`, `issues[{path, code, severity, message}]`) |
| `taxonomy.search_categories`, `.get_category`, `.get_attributes`, `.get_conditions`, `.get_policies` | `searchCategories`, `getCategory`, `getCategoryAttributes`, `getConditions`, `getPolicies` | normalised categories, attribute definitions, conditions, policies |
| `listing.create`, `.update`, `.end`, `.relist`, `.set_price`, `.set_quantity` | `createListing`, ... | `idempotencyKey` (required), `expectedRemoteRevision` (all but create) -> `{ listing, replayed }` |
| `listing.get` | `getListing` | `RemoteRef {listingId, offerId}` -> `RemoteListing` (state = `unknown`, `draft`, `active`, `inactive`, `sold`; opaque `remoteRevision`) |
| `listing.list` (S04) | `listListings` | `{ page?: { cursor, limit } }` -> page of `RemoteListing` in any state, ordered by listing id; optional operation: a manifest without it is skipped by reconciliation (`list_unsupported`), never treated as an empty account |
| `orders.list`, `orders.get` | `listOrders`, `getOrder` | cursor + `updatedSince` -> page of `NormalizedOrder` |
| `reconcile.listings`, `reconcile.orders` | `reconcileListings`, `reconcileOrders` | up to 100 refs or ids -> per item `found`, `missing` or `error` |

Idempotency: a repeated `idempotencyKey` returns the recorded outcome with `replayed: true` instead of acting twice (keys come from `@marketplace/domain` idempotency). A stale `expectedRemoteRevision` is refused with `stale_revision`. Orders reuse the domain `PAYMENT_STATES`, `CANCELLATION_STATES` and `FULFILMENT_STATES`; buyer data is only an opaque `ref` and a country code, and every schema is strict, so a name, address, email or phone in a result is refused. Money is the domain wire format `{ minor: "1999", currency: "EUR" }` (int64 decimal string, never a float). Pagination cursors are opaque; the caller advances its stored cursor only after the page was persisted.

## Capability gating: `callOperation`

The core calls adapters only through `callOperation(adapter, operation, ctx, input)`. In order: (1) the manifest must declare the operation and the adapter must implement it, else `unsupported_capability` (adapter not called); (2) the context must match the schema, the provider key and a supported environment; (3) the input must match the operation schema, else `validation_rejected` with field issues (for `listing.validate` a malformed draft becomes issues in a normal report); (4) the adapter is called; (5) the result is parsed with the operation's output schema and an error with the error schema; a thrown exception, a rejected promise or a malformed result (a raw payload, an extra field, forged flags) becomes `internal`, with `outcomeUnknown: true` for the six write operations. It never throws. The UI disables unsupported operations from the manifest; the server enforces them through this gate.

## Account scope and credentials

`AccountScope` is `{ providerKey, externalAccountId, region, environment, credentialRef, grantedScopes }`, matching the `marketplace_accounts` columns. `credentialRef` is a reference-shaped string only (no spaces, 200 characters at most). Secrets (tokens, client secrets, refresh tokens, code verifiers of completed grants) live in a credential vault each adapter is constructed with (task M03: `AccountVault` in `src/vault.ts`, types only: `read(ref)` and `write(ref, secrets)` bound to ONE account, fixed result codes, never an exception for the vault's own failures; the implementation is `CredentialVault` in `@marketplace/db`, `docs/credential-vault.md`). The vault is not part of an operation's input or output. Results carry references, scopes and expiry times only. Media bytes are likewise obtained through a reader injected at construction (M05): drafts carry image ids, not bytes.

## Registry

`AdapterRegistry.register(adapter)` refuses (by throwing `RegistryError`, a wiring mistake that fails start-up) an invalid manifest, a duplicate key, and an adapter whose implemented methods differ from the manifest's `operations`. `get`, `has`, `keys`, `resolve` (a `Result`, `not_found`) and `list` (frozen manifest copies in registration order). No module-level singleton: the application builds one registry. Adding a genuinely new provider needs an adapter module, a manifest, the contract tests and a redeploy (architecture section 7).

## Conformance

`await assertAdapterContract(adapter)` (and `checkAdapterContract`, which returns the problem list) checks the manifest schema, declared against implemented operations, that every undeclared operation is refused with `unsupported_capability` through `callOperation`, and that every error code builds a valid, flag-correct, redacted error. The behavioural suite is `@marketplace/integrations/suite` (see *Mock provider and contract suite*).

## Mock provider and contract suite (task M02)

Two subpath exports, neither re-exported by the package root (production code importing `@marketplace/integrations` pulls in neither; a test checks it): `@marketplace/integrations/mock` (`src/mock/`) and `@marketplace/integrations/suite` (`src/suite/`). Both are pure: no timers, no real time, no randomness, no network, no database, no secrets.

### The mock provider

`createMockProvider(options?)` returns `{ adapter, manifest, clock, scenarios, remote, context(), draft(), reset() }`. Provider key `mock`, environment `mock` only, a full manifest (every operation; native idempotency; categories required; images only; EUR and USD; orders polling with page size 50). Options: `clock` (default `createManualClock()`, moves only on `advance`), `ids`/`seed` (a seeded counter-based `createSeededIds`), `cursorTtlSeconds`, `manifest`. Every call builds an independent provider; nothing is module state. Credentials are references (`mock-vault:<account>:v<n>`), the authorisation code is `MOCK_AUTH_CODE` (single use), tokens expire an hour after `auth.complete`/`auth.refresh` by the injected clock.

What it implements: auth begin/complete/refresh/health (`reauth_required` when expired or revoked, `degraded` with missing scopes); a fixed tree of 8 categories (leaf rule, required and optional attributes, enum values), conditions, shipping and returns policies; validation (manifest checks plus category, attributes, condition, policies, field paths such as `attributes.colour`); create, update, end, relist, set price, set quantity with idempotency (the first outcome is recorded; a replay returns it with `replayed: true`, even after the revision moved; the same key for different input is `conflict` with provider code `idempotency_key_reused`), `stale_revision` with the current revision (checked before state rules), `conflict` for ended or not ended listings, `duplicate` with `existingRemoteId` for an open listing with the same SKU, `not_found`; orders (seedable, keyset cursors `(updatedAt, id)` so ties and inserts cause no gap or repeat, `updatedSince`, malformed cursor `validation_rejected` at `page.cursor`, optional age expiry); reconcile (found, missing and error per item, request order and repeats kept).

`mock.remote` is the inspection and drift surface: `listings()`, `listingDraft(id)`, `orders()`, `seedOrder(overrides?)`, `seedOrders(count, { stepSeconds })` (`0` gives one shared timestamp), `touchOrder(id)` (same id, newer `updatedAt`), `deleteListing(id)` and `driftListing(id, change)` (remote changes the core did not make), `failReconcileItem(kind, id, code)`, `idempotencyKeys()`, `auth()`, `revokeAuth()`. `mock.reset()` clears remote state, scenarios, counters and ids, and rewinds a manual clock. Seeded orders go through the strict order schema, so buyer PII cannot be seeded.

### Scenarios (fault injection)

`mock.scenarios.next(operation, fault)` or `.add({ operation, fault, calls?, idempotencyKey?, times? })`; `operation` may be `*`. Rules are evaluated in order, the first match wins, `times` defaults to 1 (`Infinity`: always), `calls` are 1-based per-operation call numbers since the last reset (for `*`, all calls). `scenarios.fired`, `callCount(op)`, `pending()`, `clear()`. Nonsense rules (a timeout on a read, an unknown operation) throw `TypeError` at definition.

| Fault | Effect |
|---|---|
| `success` | explicit no-fault (keeps call numbering honest) |
| `timeout_after_write` | writes only: the write IS APPLIED, the caller gets `timeout_after_write` (outcome unknown). A refused write (validation, stale) returns its own error. The same key afterwards replays the applied write; reconcile finds it |
| `reject_fields` | `validation_rejected` with given issues (default: one on `title`), nothing applied |
| `rate_limited` | `rate_limited` with `retryAfterSeconds` (default 30); `sticky` (default) makes EVERY operation fail with the remaining seconds until the clock has advanced past the window, `sticky: false` fails one call |
| `unavailable` | `unavailable` before processing (optional retry hint); nothing applied |
| `auth_expired` | account revoked: every operation but auth answers `auth_expired` until `auth.refresh` succeeds (the credential reference version moves) |
| `internal` | `internal`; for a write `outcomeUnknown` is true; `applied: true` applies the write first |
| `cursor_expired` | paged operations, only when a cursor is sent: `conflict`, provider code `cursor_expired` (restart from the beginning) |
| `short_page` | paged operations: at most `size` items although more were asked for, cursor still set |
| `duplicate_order_delivery` | `orders.list`: the page repeats an already delivered order (the previous page's last on later pages, the first of page one): same id, same content |

`providerMessage` on `rate_limited`, `unavailable` and `internal` feeds provider text through `adapterError()`, which redacts it (the suite uses a token and an email to prove it).

### The contract suite

`runAdapterContractSuite({ describe, it }, harness)` registers the behavioural tests with any framework that has `describe` and `it`; `checkAdapterBehaviour(harness)` runs them without a framework and returns one line per failure (used to prove the suite FAILS on broken adapters); `listContractTests(harness)` lists them. A harness is `{ name, manifest, features, create() }`: `create()` builds a FRESH `ContractFixture` per test (`adapter`, `ctx`, `validDraft()` with a new SKU every call, optional `seedOrders`, `faults`, `authCode`, `searchQuery`, `secrets`, `dispose`). `features` lists what the sandbox can simulate (`seed_orders`, `auth_flow`, `auth_expired`, `reject_fields`, `rate_limited`, `unavailable`, `internal_error`, `timeout_after_write`, `duplicate_order_delivery`, `cursor_expired`, `short_pages`, `reconcile_item_error`). Tests that need an operation the manifest does not declare, or a feature the harness does not list, are NOT registered (never silently passed); a real adapter against a sandbox lists only what it can force.

```ts
// packages/integrations/test/mock-contract.test.ts (the mock) and, the same way, any adapter:
import { describe, it } from 'vitest'
import { mockContractHarness } from '@marketplace/integrations/mock'
import { runAdapterContractSuite } from '@marketplace/integrations/suite'
runAdapterContractSuite({ describe, it }, mockContractHarness())
// a provider's own: { name: 'x', manifest: X_MANIFEST, features: ['seed_orders'], create: () => ({ adapter, ctx, validDraft, seedOrders }) }
```

Every test drives the adapter ONLY through `callOperation` and, through a recording wrapper, also checks what the adapter really returned: it never threw, every result matches the operation schema (a forged `retryable` flag or a raw payload is named), no error text carries a token, email or 8-plus digit run (and no fixture secret appears anywhere). Covered: manifest validity and key and environment match; declared versus implemented operations (`checkAdapterContract`); undeclared operations refused with `unsupported_capability`; writes never throwing; health; authorisation flow (state echoed, code never echoed); `auth_expired` then `refresh_auth` then success; category search pagination (limit 1 against one big page: no gaps, no duplicates, finite cursor chain); category, attributes, conditions, policies; validation issue shape for a bad and a malformed draft; create and read back; rejected fields (`fix_data`); idempotent replay and a reused key; replay after the revision moved; `stale_revision` with the current revision for update, price, quantity, end and relist; applied writes read back; `not_found`; rate limit (retryable, `retryAfterSeconds`, `retry_later`, works after the wait, a limited write applied nothing) for a write and a read; `unavailable`; internal failure of a write (outcome unknown, `reconcile`); redaction of provider text; `timeout_after_write` for create, update, price, quantity and end (unknown outcome, reconcile sees the applied write, the same key replays it); reconcile found, missing and per-item error for listings and orders; order pagination (page size, no gaps or duplicates, stable order independent of page size, ties on one timestamp, `updatedSince`, `orders.get` agrees with the list, buyer data minimal); malformed and expired cursors; short pages; duplicate order delivery (same id, identical content, deduplicable). `test/contract-suite.test.ts` proves it fails against adapters that throw, leak a token or email, forge a flag, hide an unknown outcome, ignore idempotency, lose an order per page, never advance a cursor, accept a stale revision or return a raw payload.

M06 (second mock) and E02/E04 (real adapters against their sandboxes) add one harness each and a test file of three lines; they do not edit the suite, except to add a test when a new behaviour becomes part of the contract.

## Commands (task M05)

The core's use of the contract: publish, update and delist per listing and account, as jobs. Full behaviour, guards and the zero-stock decision: `docs/worker.md` (*Listing commands*). In short: the adapter is reached ONLY through `callOperation`, obtained from a `ListingAdapterResolver` in the worker services (M03 will provide the real one; tests give the mock). The intent's operation key is the `idempotencyKey` of every write; `expectedRemoteRevision` is `listings.remote_revision`; `actionForError` maps to: `reconcile` (outcome unknown: read with `reconcile.listings`, then repeat with the same key or settle), `reread` for `stale_revision` (`listing.get`, drift flag, no overwrite), `retry_later` (new job at `retryAfterSeconds`), everything else a definitive, code-only failure. Operations used: `listing.create` (publish with `publish: true`), `listing.relist`, `listing.update` (a full patch of the draft), `listing.end`, `listing.get`, `reconcile.listings`.

## Delisting and quantity sync (task S03)

The core calls `listing.end` (withdrawal; a `not_found` answer means already gone), `listing.set_quantity` (quantity, only when the manifest has `inventoryUpdate`, within `limits.quantityMin/Max`: above the maximum the maximum is offered, below the minimum the sync is refused or the listing ended) and `reconcile.listings` (reading an unknown outcome) through `callOperation`. Quantity writes carry `expectedRemoteRevision`; a `stale_revision` is never overwritten. `timeout_after_write` is reconciled by reading first. `setPrice` is not used yet. See `docs/worker.md`.

## Second mock and the adapter guide (task M06)

`mock_ledger` (`createLedgerProvider`, `ledgerManifest`, `ledgerContractHarness`, same `@marketplace/integrations/mock` subpath) is a deliberately smaller provider: API-key auth, no taxonomy, no update or relist, no orders, GBP and SEK, quantity 1 to 50, JPEG only, revisions `ledger-0001`, `duplicate` for a reused key, `not_found` for writes to an ended listing, one-call rate limits. It passes `runAdapterContractSuite` unchanged. `test/extensibility.test.ts` proves it is an addition: both providers register side by side, the differences are visible through manifests only, and no code in `packages/domain`, `packages/db` or `apps/web` names either. How to add a provider: `docs/writing-an-adapter.md`, with the compiled and suite-tested sample `packages/integrations/examples/sample-adapter.ts`.

## Left out of M02

-  provider webhooks and `verifyEvent`; financial entries; media bytes (drafts carry image ids and the mock accepts any ids); video; auctions and classifieds (the mock lists fixed price only); a natural request-rate limiter (rate limits are scripted); an `omit operations` option for the mock (the second mock, M06, has different capabilities: see below).

## Not built yet (owners)

- M03: the credential vault interface, OAuth state storage, token refresh locks, provider catalog and account UI, writing `capabilities`/`health`.
- M04: matrix columns from the stored manifest copy are built (server half, `docs/ui-data-contract.md`); the desired-versus-observed comparison using `reconcile.*` is not (reconcile task).
- M05 (built): command jobs calling `callOperation`, `actionForError` mapped onto retries and reconcile, idempotency keys, the stale-revision and zero-stock guards: see *Commands (task M05)*. Still open: the media reader (drafts carry image ids, mime and size; adapters still need bytes through a reader injected at construction).
- Webhook verification (`verifyEvent`) and financial entries (`listFinancialEntries`) from the architecture draft are not in the contract yet: webhook topics are declared in the manifest, the operations come with the first provider that needs them (E02/E04), as an additive change.
- Mutation testing: see `docs/mutation-testing.md` (integrations baseline, task M02).

## Providers, the catalog and the vault (task M03)

`@marketplace/integrations/providers` (subpath export, not in the root) builds the provider catalog both processes share: `createProviderCatalog({ mock?, ledger? })` returns `{ registry, providers, get(key), manifests() }`; each `ProviderFactory` is `{ manifest, connectable, create(vault: AccountVault) }` (`connectable`: the manifest lists `auth.begin` and `auth.complete`). Registering validates every manifest once at start-up. In this build the catalog holds the two MOCK providers; `withMockVault` (`providers/mock-vault.ts`) gives the M02 mock the behaviour a real adapter has with a vault: `auth.complete` and `auth.refresh` store the credential under the reference they return, every other operation reads it first (missing credential: `auth_expired`; UNREADABLE credential (wrong or garbled key), missing key or unavailable vault: `unavailable`, retryable, never a reauth verdict: a REAL adapter must map vault codes the same way, see `docs/credential-vault.md` *Adapter rule*; health: `reauth_required` with reason `credential_missing`). The mock's tokens are deterministic FAKE strings (the package has no randomness); the storage, encryption, rotation and deletion path around them is the real one. A real adapter builds its own client from `vault.read(ref)` and writes rotated credentials with `vault.write(newRef, ...)`; the core swaps the reference and deletes the old blob atomically. The environment of an account is the owner's explicit choice at `beginAccountAuth` (validated against `manifest.environments`) and travels in `scope.environment`; a new connection passes a placeholder `externalAccountId` (`new-<accountId>`) to `auth.complete`, the adapter returns the real one in the grant.

## Orders (task S01)

The core's use of `orders.list`: through `callOperation` only, one account at a time, with `updatedSince` (the stored watermark minus the overlap window) and the provider's opaque page cursor, which is stored only after the page was persisted. What an adapter must provide for polling to be safe: `nextCursor` null only on the last page (short pages with a cursor are fine); a stable order within one scan (the mock uses keyset `(updatedAt, id)`); an `updatedAt` that never moves backwards for an order; at-least-once delivery is fine (ingestion deduplicates per order VERSION, key `evt:v1:order:<id>:<updatedAt>`); a cursor the provider no longer honours answers `conflict` (the core re-scans from the scan's `updatedSince`, never skips); `rate_limited` carries `retryAfterSeconds`. Orders carry total and line prices only (no fee, tax or shipping amounts yet, so the core records revenue and refunds). Providers without `orders.list` (or `orders.polling: false`) are skipped with a fixed code. Webhooks and `verifyEvent` are NOT built: the ingestion function takes an already verified order, so a later webhook route only has to verify and call it. See `docs/worker.md` (*Order ingestion*) and `docs/data-model.md` (*Order ingestion*).

## Listing enumeration (task S04)

`listing.list` (`listListings`) is an OPTIONAL operation that pages through every listing of the account in any state (`{ page?: { cursor, limit } }` -> `{ items: RemoteListing[], nextCursor }`, ordered by listing id so a cursor survives concurrent edits; cursors are opaque and may expire: `conflict` with provider code `cursor_expired`, the caller starts again). Reconciliation (`docs/worker.md`, *Reconciliation (task S04)*) needs it to find orphans; a provider without it (the M06 ledger mock) is skipped with the fixed run code `list_unsupported`, never treated as an empty account. The mock implements it (`mock.remote.seedListing(overrides?, state?)` makes an orphan; `driftListing` also takes `title`; the `short_page` and `cursor_expired` scenarios and `cursorTtlSeconds` apply to it). The shared contract suite does not exercise it yet (`packages/integrations/test/listing-list.test.ts` does for the mock).
