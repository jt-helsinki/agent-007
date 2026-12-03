# Feasibility findings (task F05)

Compiled 2026-11-28 from official documentation, plus a few commands run on the development Mac (section 1). **Nothing was tested against a provider**: no accounts, credentials or provider calls were used.

**Tags.** **[D]** = documented, as summarised by a fetch or search tool. Exact figures (limits, lifetimes, retry windows) must be **confirmed on the linked page before coding**. **[U]** = not verified; each names the task it gates. This file records facts, not decisions: decisions are GitHub issues (#13 seller and provider access, #14 Telegram, #15 AI, #16 host, ingress and backup, #17 report basis, #18 launch scope). No ADR row (A01–A12) is changed by F05.

**What F05 did not cover.** AI privacy is deferred to C04 (section 7). Sharp, PostgreSQL version, Caddy and Intel/Linux checks are deferred to F01, F03 and H01 (section 1). The target host is undecided (#16).

## 1. Runtimes

| Item | Finding |
|---|---|
| Observed here (commands run in this session: `uname`, `sw_vers`, `sysctl`, `node -v`, `pnpm -v`, `command -v`) | Apple M2 Max, arm64, macOS 27.0.1, 64 GB RAM, Node v26.13.1, pnpm 12.23.0. `psql`, `pg_dump` and the Docker CLI are installed (Docker daemon state not checked). `colima`, `restic`, `caddy` are not installed. This is **one observed development machine, not the declared target** (#16). |
| Node version | Graphile Worker needs 22.18 or newer. Architecture §3 asks for a pinned Node LTS; whether v26 is LTS is not established. F02 must choose the pinned version. |
| Graphile Worker | PostgreSQL 12 or newer, no extensions, MIT licence, exponential-backoff retries (default 25 attempts over about 3 days), `job_key` dedup, serial named queues, cron. Behaviour behind a connection pooler is **[U]**, gating F03 only if a pooler is introduced. [requirements](https://worker.graphile.org/docs/requirements), [intro](https://worker.graphile.org/docs) **[D]** |
| Docker Desktop for Mac | Apple silicon and Intel supported; current macOS and the previous two; free for personal use and small businesses (under 250 employees and $10M revenue), paid otherwise, so the operator's licence status needs confirming before F03. [docs](https://docs.docker.com/desktop/setup/install/mac-install/) **[D]** |
| Colima | Alternative for macOS 13+, Intel and Apple silicon; works with the `docker` client and compose; writable mounts need explicit `--mount path:w`. [repo](https://github.com/abiosoft/colima) **[D]** |
| Restic | Backends: local, SFTP, REST server, S3 and S3-compatible, Backblaze B2, Azure, GCS, Swift, rclone; always password-encrypted. Append-only protection (rest-server) is **[U]**, gating I06 and H02 (N08). [docs](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html) **[D]** |
| Not researched, deferred | Sharp, PostgreSQL server version choice and Caddy on ARM64 and AMD64 (plan §3): F01/F03. Intel macOS and Linux: H01. |

## 2. Telegram

- Long polling needs no public endpoint. An update is confirmed once `getUpdates` is called with a higher `offset`; unconfirmed updates are kept at most 24 hours, so persist before advancing the offset (A07, C01). **[D]**
- Webhook mode: HTTPS on port 443, 80, 88 or 8443, optional `secret_token` header; `getUpdates` and a webhook are mutually exclusive. **[D]**
- Albums arrive as separate messages sharing `media_group_id`; a photo message carries several sizes (C02, C03). **[D]**
- Bots can download files up to **20 MB** through `getFile`; a local Bot API server lifts the limit but adds infrastructure. This caps original photos sent as files in C01–C03; larger originals need the local server or another route. **[D]** (confirm before C01) [Bot API](https://core.telegram.org/bots/api), [FAQ](https://core.telegram.org/bots/faq)

## 3. eBay

E01 researched these points again and extended them: see [ebay-prerequisites.md](ebay-prerequisites.md). Where it differs from the bullets below, that file is newer (withdraw semantics resolved, `sell.account` confirmed for the opt-in call, token lifetimes only from secondary sources).

- **Prerequisites to publish:** developer account, business-policies opt-in, payment, fulfilment and return policies, at least one merchant location, and an inventory item with a unique SKU. An offer references all of them and is published to become a listing. **[D]** [overview](https://developer.ebay.com/api-docs/sell/inventory/overview.html)
- **Scopes (E01):** `sell.inventory` for the Inventory API; `sell.fulfillment` or `sell.fulfillment.readonly` for orders; `commerce.notification.subscription` for user-based notification subscriptions. Production apps get Account, Inventory, Fulfillment, Taxonomy and other APIs under the standard scope. Whether Account API policy calls need a separate `sell.account` scope was **[U]**: confirm from each method's reference page, gating E01. **[D]** [authorization guide](https://developer.ebay.com/develop/guides/sell/authorization)
- **Eligibility and site:** which seller countries and marketplaces the API supports, and any business-account requirement beyond the policies opt-in, were **[U]**, gating E01 and #13.
- Listings created through the Inventory API **cannot be edited in Seller Hub**. Existing listings can be migrated with `bulkMigrateListings` under extra requirements that were not read; whether listings made elsewhere can be managed without migration is **[U]** (R33 is SHOULD, so this does not block).
- `POST /offer/{offerId}/withdraw` ends the active listing and returns the offer to UNPUBLISHED with its settings kept; `publishOffer` relists it **[D]** ([managing offers](https://developer.ebay.com/api-docs/sell/static/inventory/managing-offers.html), see [ebay-prerequisites.md](ebay-prerequisites.md) §9). The effect on the inventory item and whether a relist keeps the listing id are still **[U]**, gating S03.
- **Limits:** default 2 million Inventory API calls per day; raising it needs an Application Growth Check (about 5–7 business days). A forum report says `updateOffer` may share a lower Trading API limit; **[U]**, gating E02. `getRateLimits` shows actual usage. [limits](https://developer.ebay.com/develop/api/sell/api_call_limits) **[D]**
- **OAuth:** one RuName per environment; the accepted URL behind it must use **HTTPS**. The user's browser follows that redirect, so the documentation requires HTTPS but does not say a non-public host is refused; localhost is not documented as allowed. Whether a private-network HTTPS hostname is accepted is **[U]**, gating E01. Sandbox and production use separate keysets, RuNames and endpoints. Token lifetimes were not retrieved **[U]** (E01). [redirect](https://developer.ebay.com/api-docs/static/oauth-redirect-uri.html) **[D]**
- **Marketplace account deletion notifications are mandatory.** Before the first production API call an app must subscribe, or opt out only if it stores no eBay data. The endpoint must be public HTTPS (no localhost or internal IP), answer a challenge (`challengeResponse` = SHA-256 of challenge code, verification token and endpoint), acknowledge with 2xx, and verify `x-ebay-signature`. After 24 hours of failures it is marked down; 30 days later the app is marked non-compliant. [docs](https://developer.ebay.com/marketplace-account-deletion) **[D]** This product stores orders, so opting out looks unlikely (inference, not documented). There is no polling alternative for this endpoint. Whether sandbox keys need it was **[U]**, gating whether E01/E02 sandbox work depends on #16.
- Notification API: destinations, subscriptions, topics, test and public-key resources exist. Order topic names, retry behaviour and the signature header format were not retrieved **[U]**, gating E01/E02 and the webhook verification fixtures in E05 (N09). [overview](https://developer.ebay.com/api-docs/commerce/notification/overview.html)

## 4. Etsy

- **Access path:** a **Seller App** (own shop only, active shop required, usually approved within minutes) fits a single seller. Commercial Access is for apps other sellers connect to and needs an approved Personal App first; not needed. **[D]** [help](https://help.etsy.com/hc/en-us/articles/41918478450967-How-to-Register-a-Seller-App-with-Etsy-s-API)
- **OAuth 2.0 with PKCE is mandatory.** The redirect URI must be **HTTPS** and match a registered URI exactly; localhost is not documented as allowed, and whether a private-network host is accepted is **[U]** (E03 re-checked: still [U], moot under decision #69's public HTTPS host). Scopes: `listings_r`, `listings_w`, `listings_d`, `transactions_r`, `transactions_w`. Access token 1 hour; refresh token 90 days, each refresh returns a new refresh token (confirmed by E03, **[D]**; old-token overlap **[U]**). Every call also needs `x-api-key`. [authentication](https://developers.etsy.com/documentation/essentials/authentication) **[D]**
- **Webhooks:** `order.paid`, `order.canceled`, `order.shipped`, `order.delivered`, plus listing and inventory events. Endpoints are registered in the developer portal, must be publicly reachable, and the payload carries only `event_type`, `resource_url` and `shop_id` (the receipt must be fetched). Signature: HMAC-SHA256 over `webhook-id.webhook-timestamp.body`, 300-second replay window; the `webhook-id` is stable across retries. Retries: 8 attempts over about 27.5 hours. Whether a Seller App can use webhooks is still **[U]** after E03 (the page names commercial and personal apps only); polling is the design, so R17 no longer depends on it. [webhooks](https://developers.etsy.com/documentation/essentials/webhooks/) **[D]**
- **Polling for orders (resolved by E03):** `GET /shops/{shop_id}/receipts` (`getShopReceipts`, scope `transactions_r`) lists receipts with `min_last_modified`, `was_paid` and paging (`limit` up to 100, `offset`), so receipts CAN be polled **[D]** (official OpenAPI spec). Caveat **[U]**: post-sale changes may not move `min_last_modified`. Details in `docs/etsy-prerequisites.md` section 9.
- **Rate limits** are per app (queries per second and per rolling 24 hours), shown in the developer portal; exceeding them returns 429 with `retry-after`; increases are requested by email; defaults were not stated. [rate limits](https://developers.etsy.com/documentation/essentials/rate-limits) **[D]**
- Listing eligibility rules (handmade, vintage, supplies), shipping profile requirements and seller-country availability: E03 documented the API side (`who_made`, `when_made`, `is_supply`, shipping and processing profiles, taxonomy, lifecycle, no sandbox, no native create idempotency) in `docs/etsy-prerequisites.md`. Etsy's policy text on eligibility and country availability is still **[U]** (the pages returned 403), gating E04 and R12.
- **Etsy prerequisites (E03):** full findings, owner checklist and open choices are in `docs/etsy-prerequisites.md`.

## 5. Callback and ingress needs

| Flow | Public reachability |
|---|---|
| Telegram capture (long polling) | None |
| eBay OAuth accepted URL | HTTPS required; whether a private host is accepted is **[U]** |
| eBay account-deletion notifications | **Public HTTPS**, before the first production call; no polling alternative |
| Etsy OAuth redirect | HTTPS required; whether a private host is accepted is **[U]** |
| Etsy webhooks | Public URL; polling replacement documented (`getShopReceipts`), see `docs/etsy-prerequisites.md` |
| Web UI | None; LAN or VPN is enough |

Implication (not a decision): the eBay compliance endpoint is the one documented requirement that no polling or LAN setup can satisfy for a production key, which narrows N07 and A07's "no public ingress" to Telegram capture and the UI. Architecture §11 already allows optional secure ingress for callback and webhook paths only. A one-line note in plan §7 or architecture §11 is proposed, to be applied once approved (the four specs are updated together). How ingress is provided (domain, reverse proxy, tunnel) is open in #16.

## 6. Blockers and fallbacks

| Blocker | Needed before | Tracking | Fallback while blocked |
|---|---|---|---|
| Telegram bot token and sender IDs | Real capture test (C01) | #14 | Mock update fixtures, manual creation |
| AI provider, model, budget, privacy | Real analysis (C04) | #15 | Structured fixtures, manual editing, AI disabled |
| eBay keyset, seller permissions, policies, location | E01, E02 | #13 | Mock adapter; no live calls |
| Etsy Seller App, shop eligibility | E03, E04 | #13 | Mock adapter; no live publication |
| Seller site, currency, tax and fee basis | Production listing and reports | #17 | EUR and Europe/Helsinki defaults, fixture reports |
| Public HTTPS hostname for the eBay deletion endpoint and OAuth redirects | Production eBay key; E01, E03 | #16 | Mock OAuth and mock adapters for development; no fallback for a production eBay key |
| Container runtime choice (Docker Desktop or Colima) and licence check | **F03** (a gate, not a fallback) | #16 | None: decide first |
| Backup disk or NAS, off-site storage, keys | I06, H02 (N08) | #16 | Local test repositories; no off-site claim |
| Target host (Mac model, always-on, sleep, FileVault, mounts) | H01 | #16 | Build for arm64 here; label other platforms unverified |

Backup constraints from the specs that remain open for I06 and H02, none researched here **[U]**: bind mounts on external disks through Docker Desktop or Colima, mount availability after reboot with FileVault, off-site deletion protection (object lock), and `pg_dump` and server version compatibility.

## 7. AI privacy (deferred to C04)

No provider is chosen (#15), so the privacy terms of any provider (data retention, training use, region for GDPR per architecture §11, image handling) were **not** researched. F05's acceptance item "confirm AI privacy" is therefore **deferred to C04 and #15**, not met. From the architecture: product photos leave the machine only when a cloud model is configured, EXIF is stripped from derived images, a local vision model can sit behind the provider interface, and the product works with AI disabled.

## 8. Unverified items and what they gate

| Item | Gates |
|---|---|
| eBay token lifetimes (E01: only secondary sources, 2 h access and about 18 months refresh, rotation conflicting); order topics, retries and signature header for orders | E02, E05 (N09); [details](ebay-prerequisites.md) §2, §10 |
| eBay withdraw semantics: resolved by E01 for the offer and listing ([ebay-prerequisites.md](ebay-prerequisites.md) §9); still **[U]**: inventory item effect, relist listing id, `updateOffer` limit sharing | E02, S03 |
| eBay `sell.account` scope: confirmed for `optInToProgram` only (E01), not per policy method; seller site and country eligibility, sandbox coverage and need for the deletion endpoint (owner choices in [ebay-prerequisites.md](ebay-prerequisites.md) §12) | E02, #13, #16 |
| eBay private-host OAuth redirect (moot under #69: public HTTPS domain); Etsy private-host redirect | E03 |
| Etsy Seller App webhook access (polling fallback now **[D]**; see `docs/etsy-prerequisites.md`) | E04 (R17) |
| Etsy eligibility policy text and country availability (API side documented in `docs/etsy-prerequisites.md`; remaining [U] listed in its section 16) | E04, R12 |
| `bulkMigrateListings` eligibility | R33 (SHOULD, non-blocking) |
| rest-server append-only; Graphile Worker behind a pooler | I06/H02 (N08); F03 if a pooler is used |
| Docker daemon state on this Mac; Sharp, Caddy, Postgres version on arm64 and amd64 | F01, F03, H01 |
