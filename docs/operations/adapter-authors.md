# For adapter authors

The recipe for adding a marketplace provider is [../writing-an-adapter.md](../writing-an-adapter.md); the contract it implements is [../marketplace-adapters.md](../marketplace-adapters.md). Read those first. This page states the current status and what an adapter changes for the operator.

## Current status

| Item | State |
|---|---|
| Contract, registry, capability gate (`callOperation`) | Built (task M01), in `packages/integrations`. |
| Mock providers `mock` (all 21 operations, OAuth with PKCE) and `mock_ledger` (8 operations, API key) | Built (M02, M06). They are registered in every environment, production included; there is no gate that keeps them out of a production catalogue, and the owner has not decided one (`docs/credential-vault.md`, *Not decided*). |
| Reusable contract suite `runAdapterContractSuite` (`@marketplace/integrations/suite`) and the compiled sample `packages/integrations/examples/sample-adapter.ts` | Built. Every new provider must run the suite. |
| Credential vault and account connection UI | Built on the mock providers only (M03). |
| **Etsy adapter (E03, E04, E04a)** | Built and wired (offered when `ETSY_API_KEY` and `ETSY_SHARED_SECRET` are set), **not yet verified against the real Etsy API**: `docs/etsy-adapter.md` (*Live check*) lists what was tried. |
| **eBay adapter (E01, E02)** | Built and wired (offered per environment when its `EBAY_*` keyset variables are set), **not yet verified against the real eBay API**: `docs/ebay-adapter.md` (*Live check*) lists what was tried. |
| **Contract tests against real-provider fixtures (E05), provider verification (E06)** | **Not built**; check the tracker for the current state. The eBay account-deletion endpoint is not built either, by owner decision (#170). No real provider API support is claimed anywhere in this repository without sourcing (`docs/feasibility.md` lists what is documented and what is unverified). |
| Webhook ingestion | Not built (no HTTP route and no signature verification exist; the poll path is built). |

The Etsy and eBay adapters exist but are unverified against the real providers; the credential procedures are in [credentials-and-keys.md](credentials-and-keys.md). Nothing in this repository writes to a live marketplace without the owner's explicit go-ahead. The production write gate stays off (`AGENTS.md`, *Hard rules*); no live publish, update or delist may happen without explicit owner authorisation.

## The rules in one place

- A provider is an **addition**: an adapter module, a manifest, a contract-suite test file and a redeploy. It does not edit core inventory, the contract or the suite. Everything the core knows about a provider comes from its manifest.
- Never throw for a provider or user problem; return a `Result` with an error from the closed code vocabulary. Never put a token, email or buyer detail in an `AdapterError` (use `adapterError()`, which redacts).
- Calls only through `callOperation`; unsupported operations are refused through the manifest (`unsupported_capability`).
- Honour idempotency keys and remote revisions; a write whose outcome is unknown is `timeout_after_write` and the core reconciles before repeating.
- `packages/integrations` is pure (domain and zod only): no network, database, environment or timers inside it. A real adapter that needs those lives in its own module and imports the contract only.
- Secrets only through the account-bound `AccountVault`; map vault failures as the *Adapter rule* in `docs/credential-vault.md` says (`credential_not_found` and `credential_invalid` mean `auth_expired`; key problems are `unavailable`, never `reauth_required`).
- Tests: `pnpm --filter @marketplace/integrations test` and the mutation baseline `pnpm mutate:integrations` (manual, slow, `docs/mutation-testing.md`).

## What a real adapter changes for the operator

None of this exists yet. It is the list the operator should expect, derived from the contract and the vault design:

- A developer account and application at the provider, with the redirect URI `<APP_URL>/api/oauth/callback` registered, and therefore a public https origin (decision #69).
- Provider client credentials. How they would be stored (environment variable or vault) is part of the adapter task and is **not decided here**; do not invent a variable name. Keep them out of client-exposed variables and out of the repository.
- A registered account per environment (sandbox, then live), connected through Settings > Marketplace accounts ([credentials-and-keys.md](credentials-and-keys.md)), turned on as a separate step.
- Provider rate limits and outages appear as the banner reason "A marketplace is slowing down sync" and as Automation attention items; sale-driven withdrawals run as critical jobs ([troubleshooting.md](troubleshooting.md)).
- A first live write needs the owner's explicit approval.
