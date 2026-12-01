# Writing a marketplace adapter

Audience: whoever adds a provider (E02, E04 and later). Read `docs/marketplace-adapters.md` first (the contract). This guide is the recipe; the compiled sample is `packages/integrations/examples/sample-adapter.ts`, run through the contract suite by `packages/integrations/test/sample-adapter.test.ts`, so it cannot drift from the contract.

## The extensibility rule

A new provider is an ADDITION: an adapter module, a manifest, a contract-suite test file and a redeploy. It never edits core inventory (`packages/domain` stock and inventory code, `packages/db` inventory schema, `apps/web` product code), the contract, or the suite. Everything the core knows about a provider comes from its manifest (`registry.list()`): operations, limits, auth, regions, account fields, taxonomy, orders. Task M06 proved this with two providers of different shape registered side by side:

| | `mock` (M02) | `mock_ledger` (M06) |
|---|---|---|
| Operations | all 21 | 8: health, validate, create, get, end, set price, set quantity, reconcile listings |
| Auth | OAuth with PKCE, refresh | API key, nothing to refresh |
| Taxonomy | category tree, conditions, policies | none |
| Orders | polling | none |
| Limits | EUR and USD, quantity 0 to 999, PNG and JPEG | GBP and SEK, quantity 1 to 50, JPEG only |
| Environments | `mock` | `mock`, `sandbox` |
| Revision | `r1` | `ledger-0001` |
| Reused idempotency key | `conflict` | `duplicate` |
| Write to an ended listing | `conflict` | `not_found` |
| Rate limit | sticky until the clock moves | one call |

`packages/integrations/test/extensibility.test.ts` checks that the differences are visible through manifests only, that the gate refuses per manifest, and that no core code names either provider.

## Steps

1. **Pick a key.** Lower case letters, digits and underscores (`^[a-z][a-z0-9_]{0,39}$`), the value stored in `marketplace_accounts.provider`. A key is data: no core code branches on it, and `packages/integrations/src` names no real marketplace (a test enforces it).
2. **Write the manifest** (`CapabilityManifest`). Declare only what the provider really does. `parseManifest` and the registry apply the cross-field rules (for example `orders.list` needs `orders.polling`; `set_quantity` and `inventoryUpdate` go together; `auth.health` is mandatory). Bump `version` when behaviour changes.
3. **Implement exactly the declared operations** as `MarketplaceAdapter` methods (`OPERATION_METHODS` maps an operation to its method name). Return a `Result`; never throw for a provider or user problem. Build errors with `err(code, details)` or `adapterError()`, which fix the retry flags and redact the text; never forward a raw provider payload, token, email or buyer detail. A write that may have happened but whose outcome is unknown is `timeout_after_write` (or `internal` with `outcomeUnknown: true`): the core reconciles, it never retries blindly.
4. **Honour idempotency and revisions.** A repeated `idempotencyKey` returns the recorded outcome with `replayed: true`; the same key with other input is refused (`conflict` or `duplicate`). A stale `expectedRemoteRevision` is `stale_revision` with `currentRemoteRevision`. If the provider has no native idempotency, say so in the manifest (`nativeIdempotency: false`) and reconcile before a retry.
5. **Talk to the provider through injected collaborators** (HTTP client, credential vault from M03, media reader from M05), never through globals, so tests can substitute them. The package stays pure: no network, database, environment or timers inside `packages/integrations`. A real adapter that needs those lives in its own module in the place the owner of that task decides, and imports the contract only.
6. **Run the contract suite** with a harness:

```ts
import { describe, it } from 'vitest'
import { runAdapterContractSuite } from '@marketplace/integrations/suite'

runAdapterContractSuite({ describe, it }, {
  name: 'sample_shop',
  manifest: SAMPLE_MANIFEST,
  features: [], // list only what your sandbox can force: 'rate_limited', 'timeout_after_write', 'seed_orders', ...
  create: () => ({ adapter: createSampleAdapter(), ctx: sampleContext(), validDraft: () => sampleDraft(++n) }),
})
```

   Tests for operations or features you do not list are not registered (never silently passed). The suite is not edited for a provider; if a behaviour should become part of the contract for everyone, add a test there as its own change.
7. **Register it** where the application builds its registry: `createAdapterRegistry([...adapters])`. A duplicate key, an invalid manifest, or a method set that differs from the manifest throws at start-up.
8. **Mock-first.** A provider with a sandbox gets a test harness built from its fake (like `ledgerContractHarness`, `mockContractHarness`), so the whole suite also runs offline. Real-sandbox runs are manual.

## The sample

`examples/sample-adapter.ts` is the smallest useful provider: health, validate, create (idempotent), get. About 90 lines, in three parts: `SAMPLE_MANIFEST`, `createSampleAdapter()` and two fixtures. Copy it, replace the `Map` with calls through an injected client, add operations one at a time (each adds its method and one line in `operations`), and keep the suite green at every step.

## The second mock

`createLedgerProvider()` (`@marketplace/integrations/mock`, files `src/mock/ledger*.ts`) is a fuller example with writes, reconcile, drift (`remote.drift`, `remote.deleteListing`) and one-call faults (`inject(operation, fault)`: `rate_limited`, `unavailable`, `reject_fields`, `internal`, `timeout_after_write`). Its harness is `ledgerContractHarness()`; its suite test is three lines (`test/ledger-contract.test.ts`).
