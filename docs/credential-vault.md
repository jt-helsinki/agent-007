# Credential vault and account connection (task M03, decision #114)

Scope of this build: the vault, the OAuth flow and the account management contract, built and tested on the two MOCK providers (`mock`, `mock_ledger`); since task E04a the Etsy adapter plugs into the same vault (a real marketplace and network, tried against Etsy only as far as `docs/etsy-adapter.md` records). The code is real: a real provider adapter later plugs into the same vault interface.

## What is stored, and how

- **Table `marketplace_credentials`** (migration `0016`): one row per credential reference: `workspace_id`, `account_id`, `ref`, `key_id`, `sealed`. A SEPARATE table (not a column on `marketplace_accounts`) so that no read of an account row, a `select *`, an audit event or a DTO can ever carry ciphertext; so that the old and the new credential coexist while a refresh commits; and so that disconnecting is one `delete`. `marketplace_accounts.credential_ref` stays a reference (null = disconnected). `account_id` has no foreign key on purpose: the adapter stores the credential during the authorisation callback, before the account row exists; `purgeOrphanCredentials` (hourly maintenance) removes blobs no account points at. The old test "no token, secret or password column on `marketplace_accounts`" is unchanged; `packages/db/test/accounts.test.ts` adds the same guarantee for the credential tables (the only columns are `id, workspace_id, account_id, ref, key_id, sealed, created_at, updated_at`).
- **Format of `sealed`**: `0x01` version byte, 12 random nonce bytes, AES-256-GCM ciphertext of the JSON `{ accessToken, refreshToken, accessExpiresAt, scopes }`, 16 tag bytes. A fresh random 96-bit nonce per seal. The additional authenticated data (AAD) is `mm-credential/v1\n<workspaceId>\n<accountId>\n<ref>`: a blob copied to another row, account, workspace or reference fails to open.
- **Keys**: environment variable `MARKETPLACE_CREDENTIAL_KEYS`, `id:base64` entries separated by commas; each key is 32 random bytes (`openssl rand -base64 32`); the FIRST entry is current and seals new blobs, the others only open older ones. `key_id` is stored next to every blob. Format rules are `parseCredentialKeys` (`@marketplace/domain`): ids `^[a-z][a-z0-9_-]{0,23}$`, 44-character CANONICAL standard base64 (the spare low bits of the last character must be zero, so one key has one text), no duplicate id or key bytes (compared decoded), at most 5. `pnpm stack:init` generates `k1:...` into the git-ignored `stack.env` when the variable is empty and never overwrites or prints an existing value. Compose passes it to `web` and `worker` only (`check-compose.sh` fails if it appears anywhere else, the backup services included). `prod-preflight.sh` refuses a missing, placeholder or malformed value.
- **Fail closed**: with no key, or a malformed one, every `put`/`get`/`rotate` throws `VaultError` with a fixed code (`vault_unconfigured`, `vault_key_invalid`); accounts cannot be connected (`beginAccountAuth` answers the code), credentials cannot be read, adapters get `unavailable` (retried) rather than an empty secret. The web app and the worker start anyway (a malformed value stops the WORKER at start with a `ConfigError` that never echoes it; the web app reports `vault_key_invalid` in `listMarketplaceAccounts`). Other codes: `vault_key_missing` (the blob's key id is not in the ring), `credential_not_found`, `credential_unreadable` (tampering, wrong account or key, one code for all), `credential_invalid`. A `VaultError`'s message IS its code: nothing carries a value, so it is safe to log.
- **Rotation**: put a new `k2:...` in FRONT of the ring (keep `k1:...` behind it) and restart web and worker. The worker's `account.maintenance` job (every 30 minutes, also seeded at start) calls `CredentialVault.rotate`: up to 200 blobs per run are re-encrypted under the current key one row at a time under a row lock; one audit event `credentials.rotated` records counts only. When `remaining` is 0 the old key can be removed. A blob whose key is no longer in the ring is reported as `failed` and never deleted.

## Who reads and writes secrets

| Actor | Does | Never |
|---|---|---|
| Web (OAuth callback) | `completeAuth` through `callOperation`; the adapter stores the grant in the vault under the reference it returns (account-bound `AccountVault`); the core checks it is there | read a token back, return or log one |
| Worker (`account.refresh_credential`, `account.check_health`, the resolver) | `auth.refresh` and `auth.health` through `callOperation`; the adapter reads and rotates through the vault; the account row swaps to the new reference and the old blob is deleted in ONE transaction fenced by the claim | log or return a token |
| Adapter | receives an `AccountVault` bound to ONE account; `read(ref)`/`write(ref, secrets)` return fixed result codes | see another account's credential (AAD) |
| Browser, audit log, job payloads, errors, logs | fixed codes, references NEVER, counts | any token, key, ciphertext, code, state, verifier, `credential_ref` value, provider text |

The authorisation `code`, the `state` and the PKCE verifier are single-use inputs. The state is stored only as its SHA-256; the verifier is stored sealed with the same key ring (AAD binds the attempt row), so a database read does not reveal either.

## OAuth flow

1. `beginAccountAuth` (server function, `requireAuth` + `requireWorkspace`): validates provider, environment (the owner's explicit choice, which the provider's manifest must list; never guessed) and region; generates `state` and a PKCE verifier (256 / 384 random bits); stores one attempt row (`marketplace_oauth_states`) bound to workspace, user, session and provider, valid 10 minutes, single use; calls `auth.begin` through `callOperation`; returns ONLY `{ authorizationUrl }`. The redirect URI is `<APP_URL>/api/oauth/callback`, never taken from a request.
2. The browser goes to the provider and comes back to `GET /api/oauth/callback?code=...&state=...` (raw route, see below).
3. `completeOAuthCallbackCore`: state shape; vault configured; state CONSUMED in one transaction under a row lock (hash lookup plus a constant-time compare; workspace, user and session must equal the attempt's; unknown, foreign and malformed are the same `state_invalid`); redirect URI equals the configured one; `auth.complete`; the credential must be in the vault; one `auth.health`; then ONE transaction creates the account (new connections start DISABLED) or updates it (reconnect: same provider account and environment, the enabled flag and label stay, the replaced credential is deleted), writes the provider's manifest as `capabilities` (so the listing matrix stops showing `manifest_unavailable`), `granted_scopes`, `access_expires_at`, health, and an audit event.
4. The route always answers 302 into the app with a fixed code (`/settings?accounts=connected&account=<id>` or `/settings?accounts=<code>`), `Cache-Control: no-store`, `Referrer-Policy: no-referrer`; the code and state therefore never stay in the address bar or the history entry. Nothing is logged.

The callback is a cross-site top-level GET, so the same-origin (`Origin` header) rule of the mutating routes cannot apply. Its protections are: a valid session cookie (the route is on the session cookie's `SameSite=Lax` path for top-level navigations), the state (above), PKCE, the server-built redirect URI, and Fetch Metadata (`Sec-Fetch-Dest`/`Sec-Fetch-Mode`, when sent, must be `document`/`navigate`, so an `<img>`, script, `fetch` or frame cannot trigger it). It is on the allowlist in `apps/web/test/server-fn-guard.test.ts`, calls `routeContext`, and is tested in `apps/web/test/oauth-callback-route.test.ts`.

## Refresh and health

- One refresher at a time per account across web and worker: `claimRefresh` sets a claim token and a lease (`REFRESH_LEASE_MS`, 60 s) on `marketplace_accounts`; `commitRefresh` and `failRefresh` only act while the caller still holds the token (an old holder whose lease was taken over commits nothing).
- `account.refresh_credential` (and refresh-on-`auth_expired` inside the real resolver, `apps/worker/src/accounts/resolver.ts`): `auth.refresh` through `callOperation`. A refusal (`auth_expired`, `validation_rejected`, an unsupported operation, or a result the vault does not hold) marks the account `reauth_required` once (audited) and is NOT retried by the job; an outage releases the claim, leaves the health alone and retries with the job's bounded backoff (4 attempts). The resolver refreshes a token near expiry before handing the adapter out and, on `auth_expired` from a call, refreshes ONCE and repeats that call once (a refusal is not outcome-unknown, so repeating a write with the same idempotency key is safe); a second `auth_expired` is returned as it is.
- `checkAccountHealth` (server function) only QUEUES `account.check_health`; the worker calls `auth.health` and writes `health`, a fixed `health_reason`, `health_checked_at`, and `last_sync_at` (the last SUCCESSFUL check: healthy or degraded). `account.maintenance` queues a check per enabled connected account and a refresh per account whose token is near expiry.
- Health and refresh writes never bump `version`, so an owner's pending toggle never conflicts with them.

## Disconnect

`disconnectMarketplaceAccount` revokes LOCALLY: deletes the credentials, clears the reference, disables the account, resets health to `unknown` (reason `disconnected`). It does NOT end or delete any remote listing and changes no listing row; the number of listings that may still be live is returned (`remoteListingCount`) and recorded in the audit event together with the owner's acknowledgement (`acknowledgeRemoteListingsRemain: true`, required by the input schema). The provider-side grant is not revoked (no provider call); a real adapter task would add that. A disconnected account is reconnected through `beginAccountAuth` with `reconnectAccountId`.

## Invariants (security review of M03)

- **Fenced health writes.** `recordAccountHealth` takes the `credentialRef` the check ran against and writes (status, reason, check time, `access_expires_at`) only while the account still points at it. A check that started before a reconnect or refresh is dropped: result code `superseded`, `HealthOutcome` `{ kind: 'superseded' }`, nothing written, nothing audited.
- **A lost refresh leaves no blob.** If `commitRefresh` returns false (disconnect, lease takeover) the refresher calls `removeCredentialIfUnreferenced` for the reference its adapter stored: one statement that deletes it unless the account points at it. After a disconnect no live token survives the refresher finishing. The provider call is bounded by `REFRESH_CALL_TIMEOUT_MS` (15 s, at most a third of `REFRESH_LEASE_MS`) through an abort signal, so the claim normally still belongs to the caller when the answer arrives; the invariant is a test in `@marketplace/domain`.
- **No double refresh.** After `claimRefresh` (which returns the row's `access_expires_at`) a non-forced refresher re-checks `needsRefresh` and releases the claim when the holder before it already refreshed.
- **A reconnect never overwrites the live credential.** The vault handed to `auth.complete` during a reconnect refuses writes to the reference the account has now (`credential_invalid`); real adapters issue a new reference per grant (the mock numbers a reused one: `mock-vault:<id>:v1.1`). On `account_mismatch`, `account_exists` or any throw after the grant was stored, the new blob is removed unless the account points at it.
- **Orphans are judged by last write.** `purgeOrphanCredentials` uses `updated_at` (every `put`, also under a reused reference, moves it), so a reference cannot be purged between its `put` and the commit that makes an account point at it.
- **Finished attempts hold no verifier.** Consuming an OAuth attempt blanks `sealed_verifier` (empty bytea; the row stays so a replay answers `state_used`). Disconnecting an account deletes its pending (unconsumed) attempts.
- **Adapter-supplied dates are untrusted.** `parseAdapterInstant` (`@marketplace/domain`) returns a valid `Date` or null; an invalid `checkedAt` falls back to the worker clock and an invalid `accessExpiresAt` is treated as absent. Nothing throws and the value is never echoed.
- **Vault codes and health.** See *Adapter rule* below.

## Adapter rule: vault failures are not token verdicts

An adapter maps the codes of `AccountVault.read/write` like this: `credential_not_found` and `credential_invalid` (nothing usable stored for that reference) are `auth_expired` (refresh or reconnect). `credential_unreadable` (wrong or garbled key, tampered blob), `vault_key_missing`, `vault_unconfigured` and `vault_key_invalid` are OPERATOR problems and must be `unavailable` (retryable): the provider did not reject anything, so they must never lead to `reauth_required`. Otherwise one wrong key would mark every account as needing a reconnect. The worker therefore never downgrades health to `reauth_required` for them (refresh: `transient_failure`, retried by the job; health: `failing`, `provider_unavailable`). The mock (`withMockVault`) follows this rule and its tests pin it.

## Not decided

The mock providers (`mock`, `mock_ledger`) are registered in every environment, production included; there is no gate keeping them out of a production catalog. The owner has not decided (reported in the M03 review); nothing here adds one.

## Threat model

Protects against:
- **Database or backup read without the key**: a dump, a replica, a stolen backup of the database volume holds only AES-256-GCM ciphertext and key ids. The key is in `stack.env`, which is NOT in the backup (`docs/backup.md`).
- **Row tampering and copying**: GCM authentication plus the AAD (workspace, account, reference) make a modified or moved blob fail with `credential_unreadable`.
- **Leaks through the application surface**: no DTO, audit event, job payload, log line or error carries a token, key, ciphertext, reference, code, state or verifier (tests assert this for the flow, the DTOs and the audit log). The audit redaction (`redactChange`) is a second line.
- **Callback forgery, replay and fixation**: single-use, expiring, session-bound state with PKCE; `state_used`/`state_expired`/`state_invalid` are fixed codes.
- **Concurrent refresh** (a rotated refresh token spent twice): the claim lease and fenced commit.

Does NOT protect against:
- **A compromised web or worker process.** Both hold the key and the database role, so they can decrypt every credential. The vault narrows what leaks accidentally; it is not an isolation boundary between the app and its secrets. (The database role `marketplace_app` is DML-only, but it can read `marketplace_credentials`.)
- **Anyone who can read the key**: whoever reads `stack.env`, the container environment (`docker inspect`), or process memory. The key is an environment variable (owner decision #114), not a file secret or a KMS.
- **Loss of the key**: not recoverable. The credentials become unreadable and every account must be reconnected (listings at the provider stay). Keep a copy of the key apart from the host; off-site custody is open decision #81 (H02). Backups do not contain it, so a restore to a clean host needs the key restored by hand first.
- **A hostile provider or a real provider's own risks**: the mock providers never leave the process; the Etsy and eBay adapters talk to the real hosts through a host-restricted fetch and are unverified against them (`docs/etsy-adapter.md`, `docs/ebay-adapter.md`).
- **Timing or traffic analysis, memory scraping, side channels** beyond the constant-time state compare.
- **An old key left in the ring**: while `k1` stays in `MARKETPLACE_CREDENTIAL_KEYS` it can open anything sealed under it. Drop it once rotation reports `remaining: 0`.

## Not built

A real provider adapter and a real consent screen (the mock's authorisation URL is a placeholder host; the mock accepts a code `mock-code-<letters or digits>`, once); revocation at the provider on disconnect; API-key accounts (the manifest method `api_key`, e.g. `mock_ledger`, cannot be connected: `provider_not_connectable`); an owner notification when an account becomes `reauth_required`; a rename of an account; a per-account audit trail screen; key escrow.
