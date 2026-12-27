# eBay prerequisites (task E01)

Facts and open choices needed before the eBay adapter (E02). This file records research, not decisions: decisions are GitHub issues (#13 sellers and provider access: both marketplaces, sandbox first, the owner registers the developer apps; #69 ingress: own domain, Caddy, public HTTPS; #16 host and ingress; #17 report basis).

**Method and tags.** Researched 2026-12-03 with a fetch tool and a search tool. **[D]** = documented on the cited page. **[U]** = not verified (page not readable, or silent). Many `developer.ebay.com` pages answered HTTP 403 or 404 to the fetch tool (the OAuth token, scope and rate-limit reference pages among them), so some **[D]** items rest on the page excerpt a web search returned rather than a full read; those are marked "(search excerpt)". Exact limits and lifetimes must be confirmed on the linked page before coding. No secrets, account data or personal data are recorded here.

## 1. Developer access and keysets

- Joining the eBay Developers Program is free: registration form, email confirmation, API License Agreement; approval takes about 1 business day. **[D]** [dev-app](https://developer.ebay.com/api-docs/sell/static/dev-app.html), [get started](https://developer.ebay.com/develop/guides/sell/get-started-with-ebay-apis)
- A keyset has an App ID (client ID), a Dev ID and a Cert ID (client secret, confidential). Sandbox and Production have separate keysets; Production keys do not work in the Sandbox. **[D]** same pages
- A Production keyset stays disabled until the app subscribes to marketplace account deletion notifications or opts out (section 7). **[D]** [get started](https://developer.ebay.com/develop/guides/sell/get-started-with-ebay-apis)
- The Cert ID can be reset with a grace period; existing user tokens survive a reset. **[D]** same page
- An additional keyset needs a justification and an Application Growth Check (AGC) (section 8). **[D]** (search excerpt) [API call limits](https://developer.ebay.com/develop/get-started/api-call-limits)
- Application title, who owns the developer account and the contact email are owner inputs (checklist, section 11). Our credential vault stores the Cert ID; nothing is written to the repo.

## 2. OAuth: user consent, RuName, token lifetimes

- eBay REST interfaces use OAuth 2.0: application tokens (client credentials) and user tokens. A user token is needed when the call acts for an eBay user. Apps must never collect eBay usernames or passwords. **[D]** [get started](https://developer.ebay.com/develop/guides/sell/get-started-with-ebay-apis)
- Seller operations (inventory, offers, orders, policies) need a user token from the authorization code grant: the seller signs in on eBay and consents; our app exchanges the code for an access token and a refresh token. **[D]** (search excerpt) [authorization guide](https://developer.ebay.com/develop/guides/sell/authorization). The scope guidance there: mint tokens with at least one scope listed on each method's reference page.
- RuName: one per environment (and per keyset); it names the accepted and declined redirect URLs registered in the developer account. The accepted URL must be HTTPS. **[D]** [redirect URI](https://developer.ebay.com/api-docs/static/oauth-redirect-uri.html) (taken from feasibility §3; not re-read, the redirect page was not re-fetched in E01). In the authorize request the RuName goes in `redirect_uri`, not the URL itself **[U]** (page not read).
- Token lifetimes: the official token pages returned 403. Secondary sources (community forum threads, not eBay documentation) say the access token lives 2 hours (`expires_in` 7200), the refresh token about 18 months, the authorization code about 5 minutes, and that a refresh returns no new refresh token; one source claims the opposite. **[U]**. Design rule for E02 that holds either way: read `expires_in` and `refresh_token_expires_in` from each response, store whatever refresh token the response returns, and map a failed refresh to `reauth_required`.
- Private-host redirect (a non-public HTTPS hostname behind a RuName) is not documented either way **[U]**. Decision #69 makes the question moot: the redirect is served by our own public domain (section 7).

Our mapping: `auth.begin`, `auth.complete`, `auth.refresh`, `auth.health` in `docs/marketplace-adapters.md`; the manifest declares `auth.methods: ['oauth2']` (not PKCE: PKCE is not documented for eBay **[U]**), refreshable tokens, and the vault rules in `docs/credential-vault.md` apply.

## 3. Scopes

Scope URLs have the form `https://api.ebay.com/oauth/api_scope/<name>`.

| Need | Scope | Status |
|---|---|---|
| Inventory items, offers, locations (Inventory API) | `sell.inventory` | **[D]** [authorization guide](https://developer.ebay.com/develop/guides/sell/authorization) (feasibility §3) |
| Opt in to business policies (`optInToProgram`, `getOptedInPrograms`) | `sell.account` | **[D]** (search excerpt) [optInToProgram](https://developer.ebay.com/api-docs/sell/account/resources/program/methods/optInToProgram) |
| Create and read payment, fulfilment, return policies; rate tables (Account API) | `sell.account` (read-only `sell.account.readonly` exists for reads **[U]**) | **[U]**: not confirmed on each method page. This resolves F05's question only for the opt-in call. |
| Orders (Fulfillment API `getOrders`, `getOrder`) | `sell.fulfillment.readonly` (read), `sell.fulfillment` (read and write) | **[D]** (search excerpt) [getOrders](https://developer.ebay.com/api-docs/sell/fulfillment/resources/order/methods/getOrders) |
| Notification subscriptions on user topics | `commerce.notification.subscription` (read: `.readonly`) | **[D]** feasibility §3, [authorization guide](https://developer.ebay.com/develop/guides/sell/authorization) |
| Taxonomy (categories, aspects), public notification key, deletion notification subscription | application token (client credentials), default scope `https://api.ebay.com/oauth/api_scope` | **[U]**: not confirmed per method |
| Media API image upload | scope not found | **[U]** |

Plan: request `sell.inventory`, `sell.account`, `sell.fulfillment`, `commerce.notification.subscription` (plus the readonly variants only if the manifest wants least privilege) and confirm each on its method page at the start of E02. The exact list belongs in the manifest `auth.scopes` and in the `auth.health` missing-scope check.

## 4. Site, marketplaces and currency

- The Inventory API "is supported on all eBay marketplaces that have API support", fixed price and auction; it names no country list. **[D]** [Inventory API overview](https://developer.ebay.com/api-docs/sell/inventory/overview.html). Which sites are open to a given seller account, and any business-account requirement per country, is **[U]**.
- Marketplace IDs are the `MarketplaceEnum` values (for example `EBAY_US`, `EBAY_GB`, `EBAY_DE`, `EBAY_FI`). **[D]** (search excerpt) [MarketplaceEnum](https://developer.ebay.com/api-docs/sell/inventory/types/slr:MarketplaceEnum). The full value list was not read **[U]**. `EBAY_FI` is described as reserved for future use in the Feed API, so support differs per API **[D]** (search excerpt); whether the Inventory API publishes to `EBAY_FI` is **[U]**.
- Each offer carries one `marketplaceId`, one `format`, a price with a currency, and a category from that marketplace's tree. The currency must match the marketplace (not documented in a page we read **[U]**).
- The Sell Metadata API tells which sites and categories support features such as extended producer responsibility and custom policies. **[D]** [overview](https://developer.ebay.com/api-docs/sell/inventory/overview.html)
- The seller's own site is an owner choice (section 12). The adapter manifest `regions` (and `requiresRegion`) should hold the marketplace IDs we enable; the account form shows the chosen site (R11).

## 5. Business policies, location, publish prerequisites

- To publish through the Inventory API the account needs: opt-in to business policies, a payment policy, a fulfilment policy and a return policy, at least one inventory location (merchant location), and an inventory item with a unique SKU; the offer references them. **[D]** [Inventory overview](https://developer.ebay.com/api-docs/sell/inventory/overview.html), [required fields](https://developer.ebay.com/api-docs/sell/static/inventory/publishing-offers.html)
- Opt-in: `POST /sell/account/v1/program/opt_in` with `programType: SELLING_POLICY_MANAGEMENT`; processing can take up to 24 hours; check with `getOptedInPrograms`. **[D]** (search excerpt) [optInToProgram](https://developer.ebay.com/api-docs/sell/account/resources/program/methods/optInToProgram). The seller can also opt in on the eBay site **[D]** (search excerpt) [business policies](https://developer.ebay.com/api-docs/sell/static/seller-accounts/business-policies.html).
- Policies are created through the Account API v1; an offer references them by id in `listingPolicies` (`paymentPolicyId`, `returnPolicyId`, `fulfillmentPolicyId`). "All three policies are required to publish." **[D]** [required fields](https://developer.ebay.com/api-docs/sell/static/inventory/publishing-offers.html). The fulfilment policy may need shipping rate table ids (`getRateTables`). **[D]** [overview](https://developer.ebay.com/api-docs/sell/inventory/overview.html). Required policy contents per site (shipping services, return window, payment method rules) are **[U]**.
- Location: `createInventoryLocation` with a seller-chosen `merchantLocationKey` (immutable, at most 50 characters). A `WAREHOUSE` (default) needs name plus postal code and country, or city, state or province and country; a `STORE` or `FULFILLMENT_CENTER` needs a full address. Offer creation works without the key but `publishOffer` fails. **[D]** (search excerpt) [managing locations](https://developer.ebay.com/api-docs/sell/static/inventory/managing-inventory-locations.html), [required fields](https://developer.ebay.com/api-docs/sell/static/inventory/publishing-offers.html). The location holds a real address (personal data of the seller): enter it in the eBay account or the UI, never in the repo.
- Required to publish an offer: `categoryId`, `marketplaceId`, `format`, `pricingSummary.price`, `listingDuration`, `sku`, the three policy ids, `merchantLocationKey`; inventory item: `condition`, product `title` and `description`, `product.aspects`, at least one image. Quantity: the offer's value wins; 0 gives an out-of-stock listing. **[D]** [required fields](https://developer.ebay.com/api-docs/sell/static/inventory/publishing-offers.html)
- Listings created through the Inventory API cannot be edited in Seller Hub or any other listing platform; changes go through the API. **[D]** [overview](https://developer.ebay.com/api-docs/sell/inventory/overview.html). Existing listings (R33) need migration **[U]**.
- Our model: `getPolicies` (`taxonomy.get_policies`) returns the three kinds; M04 shows "missing policy" as a validation issue (code only).

## 6. Categories and item specifics

- Taxonomy API (all GET, application token **[U]**): `get_default_category_tree_id` (query by marketplace), `category_tree/{id}/get_category_suggestions`, `get_category_subtree`, `get_item_aspects_for_category`, `fetch_item_aspects`. **[D]** [overview](https://developer.ebay.com/api-docs/commerce/taxonomy/overview.html) (endpoint list). The tree id depends on the marketplace; the query parameter name was not read **[U]**.
- Flow (from the endpoint names and the aspect field docs): default tree id for the marketplace -> suggest or browse to a LEAF category -> `get_item_aspects_for_category` -> fill `product.aspects` on the inventory item. Required aspects are flagged `aspectConstraint.aspectRequired`; non-required ones carry `aspectUsage` (recommended or optional); required come first; `expectedRequiredByDate` announces a coming requirement. **[D]** (search excerpt) [Taxonomy release notes](https://developer.ebay.com/api-docs/commerce/taxonomy-beta/release-notes.html). `publishOffer` fails on missing required aspects; the exact error codes were not read **[U]**.
- Brand, MPN, EAN, UPC, ISBN support per category is read from the same call. **[D]** (search excerpt) [Product type](https://developer.ebay.com/api-docs/sell/inventory/types/slr:Product)
- Condition values and which conditions a category allows are **[U]** (Metadata API, not read).
- Mapping: `taxonomy.search_categories` = suggestions, `taxonomy.get_category` = subtree, `taxonomy.get_attributes` = item aspects, `taxonomy.get_conditions` = conditions (**[U]** source), `taxonomy.get_policies` = Account API policies. `listing.validate` pre-checks required aspects, images and policies locally (the manifest `taxonomy.requiredAttributes`).

## 7. Images and the ingress mapping

Images (the manifest `limits` for eBay):

- The Inventory API takes images as HTTPS URLs in `product.imageUrls`; HTTP is refused (error 190204). The documented route is to upload to eBay Picture Services (EPS) with the Media API (`createImageFromFile`, multipart `image`, or `createImageFromUrl`), which returns an EPS `imageUrl` with an expiration date. **[D]** [managing images](https://developer.ebay.com/api-docs/sell/static/inventory/managing-image-media.html)
- This fits our storage rule (files are never served directly): the worker uploads bytes with `createImageFromFile`, so no image URL is exposed. Whether self-hosted URLs are accepted is not stated on that page **[U]**; do not rely on them. How long an EPS URL stays valid (and whether a live listing breaks when it expires) is **[U]**; the page gives the date but no duration.
- Formats JPG, GIF, PNG, BMP, TIFF, AVIF, HEIC, WEBP (non-JPG/PNG/GIF converted to JPG); example limits 12 MB and 15,000 px height plus width (errors 190201, 190202; "examples, not firm"). Stored maximum 1600 x 1600 px. **[D]** [managing images](https://developer.ebay.com/api-docs/sell/static/inventory/managing-image-media.html) and (search excerpt) [Trading picture hosting](https://developer.ebay.com/api-docs/user-guides/static/trading-user-guide/picture-hosting.html)
- At least one image to publish; most categories up to 24, 12 per variation (we sell single items). **[D]** same page. A 500 px minimum on the longest side is stated for the Trading API **[D]** (search excerpt) and is **[U]** for the Inventory API. Our derivatives (`web-1600`, EXIF removed, `docs/storage.md`) fit these limits.
- Video: not covered by this research **[U]**; C09 originals are not published to eBay by E02.

**Owner decision 2026-12-27 (#170): this endpoint will not be built and eBay Production stays off** (`EBAY_PRODUCTION_ENABLED = false`); this section is kept as research for the day that changes.

Marketplace account deletion notifications (mandatory) **[D]** [docs](https://developer.ebay.com/marketplace-account-deletion):

- Subscribe (email, endpoint URL, verification token) or opt out ("Not persisting eBay data", only for apps that store no eBay data) before the first Production call; the Production keyset activates after that. We store orders, so we subscribe (inference).
- Challenge: eBay sends `GET <endpoint>?challenge_code=...`; answer 200, `Content-Type: application/json`, body `{"challengeResponse": hex SHA-256 of challengeCode + verificationToken + endpoint}` in that order. The parameter name `challenge_code` is from the page's code samples **[U]**. Build the body with a JSON library.
- Verification token: 32 to 80 characters, letters, digits, `_`, `-`. Generate it with `stack:init`-style randomness; it is a secret (vault, not git).
- The endpoint must be `https`, not `localhost`, no internal IP, and accept GET and POST.
- Notification: POST with `x-ebay-signature` (Base64 JSON naming the key); fetch the public key with the Notification API `getPublicKey` (application token), cache it (about an hour suggested), verify, then acknowledge 200, 201, 202 or 204. Official SDKs (Node.js among them) return 412 on a bad signature. Payload: `metadata.topic` (`MARKETPLACE_ACCOUNT_DELETION` **[U]** name), `notification.notificationId`, `data.userId`, `data.username`, `data.eiasToken` (the username may be replaced by an immutable id for some US users). Plan for 0 to about 1,500 per day; resends until acknowledged; endpoint marked down after 24 h without ack (alert email); 30 days later the developer is marked non-compliant, with termination of access as a consequence.
- On a notification the app must delete the data it holds for that eBay user irrecoverably. What that means for our orders, audit and backups (Restic snapshots are immutable) is a design question for E05 / the owner **[U]**; only the buyer reference in `orders` is eBay user data we hold (buyer data is an opaque ref plus country, `docs/marketplace-adapters.md`).
- Sandbox: the page does not describe separate sandbox behaviour **[U]**; assume a Sandbox keyset needs no compliant endpoint but confirm in E02.

Mapping to decision #69 (own domain, Caddy, public HTTPS; only the callback and webhook paths public):

| Path (proposed names) | Public | Purpose |
|---|---|---|
| `/api/oauth/callback` (exists, M03) | yes | the RuName accepted URL; keep the state, session and Fetch Metadata checks |
| `/api/webhooks/ebay/account-deletion` (proposed, not built: #170) | yes | GET challenge, POST notification; no session, signature verified, idempotent on `notificationId` |
| everything else | no | stays behind the Caddy allowlist |

Caddy must expose exactly these two path prefixes and forward GET and POST to the web service; the endpoint URL is the hashed value, so the public hostname and path must be stable and equal to the one registered (a trailing slash or a proxy rewrite changes the hash). The web service handles the route; the worker deletes data. The domain, certificate and port 443 are owner inputs (#69, H01).

## 8. Rate limits and the Application Growth Check

- Every keyset starts with a default of 5,000 calls per day; per API defaults are higher for the Sell APIs: Inventory 2,000,000, Account 25,000, Finances 15,000, Logistics 2,500,000 (and similar). **[D]** (search excerpt) [API call limits](https://developer.ebay.com/develop/get-started/api-call-limits), [Sell call limits](https://developer.ebay.com/develop/api/sell/api_call_limits). Fulfillment, Taxonomy and Notification defaults were not retrieved **[U]**; a single seller is far inside any of them. `getRateLimits` (Developer Analytics API) reports usage.
- AGC: a free review by eBay needed to raise limits, to use restricted APIs in Production, or to get an additional keyset. **[D]** (search excerpt) [API call limits](https://developer.ebay.com/develop/get-started/api-call-limits). Turnaround was documented as about 5 to 7 business days (feasibility §3); not re-confirmed. Whether a single-seller personal app needs an AGC for the APIs in section 3 is **[U]**; restricted APIs are not on our list.
- Whether `updateOffer` shares a lower Trading API limit (forum claim) remains **[U]**.
- Sandbox is not for load or performance testing; high volumes may interrupt service. **[D]** (search excerpt) [sandbox](https://developer.ebay.com/develop/tools/sandbox)

## 9. Withdraw, sandbox

`withdrawOffer` (resolves the F05 [U]) **[D]** [managing offers](https://developer.ebay.com/api-docs/sell/static/inventory/managing-offers.html), [withdrawOffer](https://developer.ebay.com/api-docs/sell/inventory/resources/offer/methods/withdrawOffer) (method text via search excerpt):

- `POST /offer/{offerId}/withdraw` ends the active listing of a single-variation offer. The offer object stays, moves from PUBLISHED to UNPUBLISHED with all its settings kept, and `publishOffer` relists it. `deleteOffer` instead deletes the offer (and ends its listing). Group variant: `withdrawOfferByInventoryItemGroup` (offers go UNPUBLISHED, the group stays).
- eBay's wording is "ends the listing"; it names no buyer-facing listing state enum, and the effect on the inventory item is not stated (the item is not mentioned as changed). Treat the remote state after withdraw as `inactive` and verify with `listing.get`.
- Quantity: an offer set to 0 yields an out-of-stock listing (above), so zero stock is not the same as withdrawing. S03 should use `listing.end` (withdraw) for a sale elsewhere; whether a relist (`publishOffer`) yields the same listing id is **[U]**. The offer status values documented are UNPUBLISHED and PUBLISHED only on that page.

Sandbox:

- A separate environment with its own keyset, RuName and endpoints; no real users, listings or money. Test users exist only there, are prefixed `TESTUSER_`, need a unique email, are created under Tools & Samples -> Sandbox user registration, and are reset to a fixed play-money balance weekly. Create at least one seller and one buyer (a seller cannot buy their own listing). **[D]** [sandbox environment](https://developer.ebay.com/api-docs/static/sandbox-environment.html), [test users](https://developer.ebay.com/api-docs/static/sandbox-test-users.html)
- Not found in documentation **[U]**: which APIs and fields the Sandbox supports, whether business-policy opt-in and Inventory API publish work for a test seller, whether Taxonomy and category data match Production, whether Notification topics and the deletion flow run there, how an order can be created for a test seller to feed `orders.list`. A 2019 forum post calls the Inventory sandbox unreliable (not documentation, may be stale). Treat all of this as a first E02 spike: prove each step in the Sandbox, and record what fails as a known limitation in the adapter docs; the mock providers stay the test base.

## 10. Orders and notifications for E02 / E05

- `getOrders`: `GET /sell/fulfillment/v1/order`, filters `creationdate`, `lastmodifieddate`, `orderFulfillmentStatus`; the filter covers only the last 90 days; `limit` at most 200. **[D]** (search excerpt) [getOrders](https://developer.ebay.com/api-docs/sell/fulfillment/resources/order/methods/getOrders). Polling is therefore documented and sufficient for `orders.list` with a cursor and `updatedSince`; a gap longer than 90 days cannot be backfilled.
- Notification API: destinations, subscriptions, topics (`getTopics` lists topics with their scopes), `getPublicKey`; delivery is JSON POST to a public HTTPS endpoint with `X-EBAY-SIGNATURE`, up to 3 retries per the seller topics page. **[D]** [seller topics](https://developer.ebay.com/develop/api/sell/notification_events). Order topic names were not in the part read **[U]**. The product does not need order push: polling (above) is the plan, push is an optimisation for E05.

## 11. Owner checklist (marked OWNER)

1. OWNER: register on the eBay Developers Program (free, about 1 business day); create a Sandbox keyset and a Production keyset; keep the Cert IDs out of chat, repo and screenshots. Enter them through the account setup UI when E02 is ready.
2. OWNER: create Sandbox test users (one seller, one buyer) for the sandbox-first plan (#13).
3. OWNER: decide the public hostname (#69) and provide the domain, DNS and port 443 for Caddy; E01 needs the final callback and deletion URLs to register the RuName and the notification endpoint.
4. OWNER: register the RuName per environment with the HTTPS accepted URL on that domain.
5. OWNER: choose a deletion-notification verification token only if you want to; otherwise `stack:init` generates it (32 to 80 characters), and give a notification email address.
6. OWNER: confirm whether the eBay selling account is a business or private account, in which country, and that selling is enabled; the production seller account must be the one that signs in at consent.
7. OWNER: on the production seller account, opt in to business policies (or allow E02 to call `optInToProgram`, up to 24 h), create payment, fulfilment and return policies in Seller Hub or later through the app, and create one merchant location. Enter the address on eBay only.
8. OWNER: decide the open choices below.
9. OWNER (later): if limits or restricted access are needed, request the Application Growth Check.

## 12. Open owner choices (before E02)

| Choice | Why it matters |
|---|---|
| Site (marketplace ID) | Category tree, currency, policies, languages, fees. Single site first is assumed. |
| Currency (follows the site) and tax and fee basis (#17) | Offer price currency; reporting. |
| Seller country, account type, VAT | Which sites the account may sell on; invoicing rules. **[U]** |
| Business policies: payment, fulfilment (shipping services, handling time, destinations), returns (window, who pays) | Required to publish; content is an owner business choice. One set per site; defaults per product type or per listing (R12 mapping). |
| Merchant location (country and postal code at minimum) and its key | Required to publish; item location shown to buyers. |
| Default condition and category approach (suggested, owner-picked, or by product type) | Required aspects differ per category. |
| Sandbox-first scope (which flows must pass before Production) | E02 acceptance. |
| Existing eBay listings: migrate (R33) or leave alone | Inventory API listings cannot be edited in Seller Hub (section 5). |

## 13. Mapping to the adapter capability manifest

Names from `docs/marketplace-adapters.md`. eBay REST paths are under `/sell/...` and `/commerce/...`.

| Manifest operation | eBay call(s) | Notes |
|---|---|---|
| `auth.begin`, `auth.complete` | consent URL with RuName, `POST /identity/v1/oauth2/token` (authorization code) | **[U]** paths: token endpoint not read in E01 |
| `auth.refresh` | `POST /identity/v1/oauth2/token` (refresh grant) | rotation **[U]** |
| `auth.health` | `getOptedInPrograms`, a cheap read, scope check | missing scope or failed refresh -> `reauth_required` |
| `taxonomy.search_categories` | `get_category_suggestions` | |
| `taxonomy.get_category` | `get_category_subtree` | |
| `taxonomy.get_attributes` | `get_item_aspects_for_category` | required aspects first |
| `taxonomy.get_conditions` | **[U]** (Metadata API) | |
| `taxonomy.get_policies` | Account API `getFulfillmentPolicies`, `getPaymentPolicies`, `getReturnPolicies` (names as in the Account API, not re-read **[U]**) | |
| `listing.validate` | local checks; no eBay "verify" call is relied on | |
| `listing.create` (publish) | `createOrReplaceInventoryItem`, `createOffer`, `publishOffer`; images via Media API | no native idempotency documented **[U]**: SKU and `offerId` give natural keys; use `reconcile.listings` after an unknown outcome (docs/worker.md) |
| `listing.update` | `createOrReplaceInventoryItem` and `updateOffer` | `updateOffer` limit sharing **[U]** |
| `listing.end` | `withdrawOffer` | offer stays UNPUBLISHED (section 9) |
| `listing.relist` | `publishOffer` on the UNPUBLISHED offer | |
| `listing.set_quantity` | `updateOffer` quantity or `createOrReplaceInventoryItem` availability (offer value wins) | quantity 0 = out of stock listing; S03 prefers `listing.end` |
| `listing.set_price` | `updateOffer` price | |
| `listing.get` | `getOffer`, `getInventoryItem` | |
| `listing.list` | `getInventoryItems` then `getOffers` per SKU | pagination and ordering **[U]** |
| `orders.list`, `orders.get` | Fulfillment `getOrders` (`lastmodifieddate`), `getOrder` | 90-day window, limit 200; `orders.webhookTopics` empty for now |
| `reconcile.listings`, `reconcile.orders` | `getOffer` by id, `getOrder` by id | |

Manifest sketch (values to confirm in E02): `environments: sandbox, production`; `regions` = enabled marketplace IDs, `requiresRegion: true`; `listing.modes: fixed_price`, categories and condition required, `inventoryUpdate: true`; `taxonomy.lookup: tree` with required attributes and policy kinds payment, fulfilment, return; `limits.images` at most 24, JPG/PNG/WEBP, 12 MB (examples), title and description lengths **[U]**; `orders.polling: true`.

## 14. Items still [U] (gate)

Token lifetimes and refresh rotation (E02); full scope list per method including `sell.account` for policies and Media API (E02); Inventory API sites and `EBAY_FI` support (owner choice, E02); policy contents per site (owner); category tree query and condition source (E02); native idempotency and `updateOffer` limits (E02, S03); relist after withdraw keeps the listing id (S03); sandbox coverage and deletion endpoint in the sandbox (E02); EPS URL expiry and self-hosted images (E02); data-deletion handling for backups and orders (E05, owner); order notification topics (E05); AGC need (later).
