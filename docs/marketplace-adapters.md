# Marketplace adapters: the contract (task M01, decision A08)

`packages/integrations` (`@marketplace/integrations`) is the provider-neutral CONTRACT between core inventory and marketplace adapters. It holds types, zod schemas, the capability manifest, the registry and a capability-gated caller. It contains no provider code and names no marketplace; providers appear only as values of `key` (tests use a made-up `example`). It is pure: no database, no network, no environment, no clock of its own. Its only dependencies are `@marketplace/domain` (currencies, state vocabularies) and `zod` 4.6.7 (already used by db, web and worker). It never imports `@marketplace/db`, `better-auth` or anything under `apps/`; a test enforces this. Real adapters (M02 mock, E02/E04 later) live in their own modules and register with the registry at start-up. The web and worker do not use the package yet (M02 onward).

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
| `contract.ts` | `assertAdapterContract()` / `checkAdapterContract()` (skeleton) |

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
| `orders.list`, `orders.get` | `listOrders`, `getOrder` | cursor + `updatedSince` -> page of `NormalizedOrder` |
| `reconcile.listings`, `reconcile.orders` | `reconcileListings`, `reconcileOrders` | up to 100 refs or ids -> per item `found`, `missing` or `error` |

Idempotency: a repeated `idempotencyKey` returns the recorded outcome with `replayed: true` instead of acting twice (keys come from `@marketplace/domain` idempotency). A stale `expectedRemoteRevision` is refused with `stale_revision`. Orders reuse the domain `PAYMENT_STATES`, `CANCELLATION_STATES` and `FULFILMENT_STATES`; buyer data is only an opaque `ref` and a country code, and every schema is strict, so a name, address, email or phone in a result is refused. Money is the domain wire format `{ minor: "1999", currency: "EUR" }` (int64 decimal string, never a float). Pagination cursors are opaque; the caller advances its stored cursor only after the page was persisted.

## Capability gating: `callOperation`

The core calls adapters only through `callOperation(adapter, operation, ctx, input)`. In order: (1) the manifest must declare the operation and the adapter must implement it, else `unsupported_capability` (adapter not called); (2) the context must match the schema, the provider key and a supported environment; (3) the input must match the operation schema, else `validation_rejected` with field issues (for `listing.validate` a malformed draft becomes issues in a normal report); (4) the adapter is called; (5) the result is parsed with the operation's output schema and an error with the error schema; a thrown exception, a rejected promise or a malformed result (a raw payload, an extra field, forged flags) becomes `internal`, with `outcomeUnknown: true` for the six write operations. It never throws. The UI disables unsupported operations from the manifest; the server enforces them through this gate.

## Account scope and credentials

`AccountScope` is `{ providerKey, externalAccountId, region, environment, credentialRef, grantedScopes }`, matching the `marketplace_accounts` columns. `credentialRef` is a reference-shaped string only (no spaces, 200 characters at most). Secrets (tokens, client secrets, refresh tokens, code verifiers of completed grants) live in a credential vault each adapter is constructed with; its interface belongs to M03 and is deliberately not part of this contract. Results carry references, scopes and expiry times only. Media bytes are likewise obtained through a reader injected at construction (M05): drafts carry image ids, not bytes.

## Registry

`AdapterRegistry.register(adapter)` refuses (by throwing `RegistryError`, a wiring mistake that fails start-up) an invalid manifest, a duplicate key, and an adapter whose implemented methods differ from the manifest's `operations`. `get`, `has`, `keys`, `resolve` (a `Result`, `not_found`) and `list` (frozen manifest copies in registration order). No module-level singleton: the application builds one registry. Adding a genuinely new provider needs an adapter module, a manifest, the contract tests and a redeploy (architecture section 7).

## Conformance

`await assertAdapterContract(adapter)` (and `checkAdapterContract`, which returns the problem list) checks the manifest schema, declared against implemented operations, that every undeclared operation is refused with `unsupported_capability` through `callOperation`, and that every error code builds a valid, flag-correct, redacted error. The behavioural suite is M02 (see below).

## Not in M01 (owners)

- M02: the mock provider and the reusable behavioural contract suite (success, timeout after write, rejected fields, pagination, rate limits, duplicate orders, replayed idempotency key, stale revision); extends `checkAdapterContract`.
- M03: the credential vault interface, OAuth state storage, token refresh locks, provider catalog and account UI, writing `capabilities`/`health`.
- M04: matrix columns from manifests; desired-versus-observed comparison using `reconcile.*`.
- M05: command jobs calling `callOperation`; mapping `actionForError` onto retries; idempotency key storage; media reader.
- M06: a second mock provider with different capabilities as the extensibility proof.
- Webhook verification (`verifyEvent`) and financial entries (`listFinancialEntries`) from the architecture draft are not in the contract yet: webhook topics are declared in the manifest, the operations come with the first provider that needs them (E02/E04), as an additive change.
- Mutation testing: `packages/integrations/stryker.config.mjs` exists with `break: null`; no baseline recorded yet (run `pnpm mutate:integrations` with M02 and set it).
