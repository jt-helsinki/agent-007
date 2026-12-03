# Etsy prerequisites (task E03)

Status: research only; no live Etsy call was made and no app is registered. Tags: **[D]** documented (page named), **[U]** not verified. Researched 2026-12-03 from Etsy's official pages and the official OpenAPI v3 spec (the spec is a generated reference, cited below as *spec*). Replaces the Etsy [U] items in `docs/feasibility.md` sections 4 and 8. Decisions that apply: #13 (both marketplaces, owner registers developer apps), #69 (own domain, Caddy public HTTPS).

Sources:

- AUTH = <https://developers.etsy.com/documentation/essentials/authentication>
- WH = <https://developers.etsy.com/documentation/essentials/webhooks/>
- RATE = <https://developers.etsy.com/documentation/essentials/rate-limits>
- REQ = <https://developers.etsy.com/documentation/essentials/requests>
- QS = <https://developers.etsy.com/documentation/tutorials/quickstart>
- LIST = <https://developers.etsy.com/documentation/tutorials/listings>
- SELLER = <https://help.etsy.com/hc/en-us/articles/41918478450967-How-to-Register-a-Seller-App-with-Etsy-s-API>
- SPEC = <https://www.etsy.com/openapi/generated/oas/3.0.0.json> (all paths below are under `https://api.etsy.com/v3/application`, or `openapi.etsy.com`, which is equivalent: REQ)

Pages that could NOT be fetched: the API testing policy (`etsy.com/legal/policy/api-testing-policy/169130941112`, HTTP 403), Etsy's creativity standards (`etsy.com/legal/creativity-standards`, HTTP 403), the rendered API reference (`/documentation/reference`, loads dynamically; the spec was used instead). Anything that depends on them is **[U]**.

## 1. Access and approval

| Fact | Tag |
|---|---|
| A **Seller App** is for an individual seller connecting to their OWN shop (listings, orders, receipts, inventory, shop details). Needs an active shop in good standing and no app already registered. Usually approved within minutes; the API Terms of Use must be accepted. Cannot read other sellers' private data or serve other sellers. | [D] SELLER |
| Tools for other sellers need a Personal app, then Commercial access. Not needed here. | [D] SELLER |
| Registration steps: Developer Portal, "Create a seller app", sign in, app name and reason, "Read Terms and Create App". | [D] SELLER |
| The key (keystring) is inactive until approved; status is under "Manage your apps". | [D] QS |
| Keystring and shared secret are shown in "Manage your apps". Every v3 request sends `x-api-key: <keystring>:<shared_secret>`. The keystring is also the OAuth `client_id`. Both values are secrets for our vault (the shared secret must never be logged). | [D] QS, REQ, AUTH |
| Key check without OAuth: `GET /openapi-ping` returns `application_id`. | [D] QS, spec |
| Whether Seller Apps are subject to different rate limits, webhook access or regional restrictions than Personal apps. | [U] (SELLER says it does not cover them) |
| Whether Seller App access has any review or limit on write scopes (the page lists none). | [U] |

## 2. OAuth 2.0 with PKCE (all [D] AUTH unless noted)

- Authorise: `GET https://www.etsy.com/oauth/connect` with `response_type=code`, `client_id` (keystring), `redirect_uri`, `scope` (space separated, URL-encoded), `state` (recommended), `code_challenge`, `code_challenge_method=S256`. PKCE is required on every flow.
- Verifier: 43 to 128 characters from `[A-Za-z0-9._~-]`; challenge is base64url of SHA-256. Authorisation code is single use (`invalid_grant` on reuse: QS).
- Token: `POST https://api.etsy.com/v3/public/oauth/token`, form encoded, `grant_type=authorization_code` with `client_id`, `code`, `code_verifier`; `redirect_uri` optional but must match when sent.
- Lifetimes: access token 1 hour (`expires_in` 3600); refresh token 90 days.
- Refresh: same URL, `grant_type=refresh_token`, `client_id`, `refresh_token`; no user approval; scope cannot change; the response carries a NEW refresh token, which must replace the old one (our refresh needs a lock and an atomic vault write: M03 already has refresh locks). Whether the old refresh token stays valid after a refresh: **[U]**. Whether the 90 days restart on each refresh: **[U]**.
- Tokens are prefixed with the numeric user id (`<user_id>.<token>`); the API call sends `Authorization: Bearer <user_id>.<token>` (REQ).
- A changed scope set needs a new consent. The granted scope may be a subset of the requested one, so `auth.complete` must check the granted scopes.
- **Redirect URI:** must be registered with Etsy, use `https://`, and match exactly and case-sensitively (trailing slash, `?`, `http`, host case all fail). On mismatch Etsy shows an error and does not redirect. **Localhost and private hosts: the page says nothing: [U].** Treat `http://localhost` as refused (it is not https). With #69 the redirect is `https://<our domain>/api/oauth/callback`, a public Caddy host, which satisfies the documented rules without depending on the [U].
- Etsy states no PKCE client-secret requirement for the token call; the shared secret is only in `x-api-key` **[D]** AUTH (inference from the documented token request, which lists no secret).

### Scopes (exact names, AUTH)

| Needed for | Scopes |
|---|---|
| Shop identity (`getMe`), shipping and processing profiles (read) | `shops_r` (spec: getMe, getShopShippingProfiles, getShopReadinessStateDefinitions) |
| Create or change shipping and processing profiles (not planned) | `shops_w` |
| Read drafts, inactive and expired listings, inventory | `listings_r` |
| Create, edit, activate, deactivate listings, images, inventory | `listings_w` |
| Delete listings | `listings_d` |
| Read receipts and transactions (orders) | `transactions_r` |
| Update receipts, add tracking | `transactions_w` |
| User profile (`getUser`, first name) | `email_r` (not needed) |

Minimum recommended set for E04 to E06: `shops_r listings_r listings_w listings_d transactions_r`. Add `transactions_w` only if shipment/tracking write-back is ever built (not in the plan). The existing feasibility list of scopes matches the spec. Whether `listings_d` is needed when we only deactivate: not needed for `inactive`; request it only if deletion of a draft is an adapter action (open choice 6).

## 3. Sandbox and test environment

- No sandbox is documented in the pages fetched: QS shows only the ping endpoint and links an "API testing policy" which could not be fetched (403). One host exists, `api.etsy.com`, and the same key serves test and live **[U for the policy text; third-party sources (Apideck connector page, an etsy/open-api GitHub discussion #1619) report no sandbox and that Etsy's policy is to test on a real shop with drafts; these are not Etsy-documented]**.
- Consequence for decision #13 ("sandbox first"): **for Etsy there is probably no sandbox.** Development and CI use the M02 mock and the contract suite. The first live proof is against the owner's real shop, using only DRAFT listings that are deleted afterwards, plus read calls. Whether creating a draft incurs a fee or counts against anything is **[U]** (listing fees are normally charged on activation, not documented here). Activation (publishing) on the live shop is a real, billable, public act and needs explicit owner confirmation.
- Owner choice 2 below asks whether a second, test Etsy shop is wanted (a second app is not allowed per account under SELLER: "you can't already have a registered app").

## 4. Shop identity

- `GET /users/me` (`getMe`, scope `shops_r`) returns the calling user (`user_id` and basic fields) **[D]** spec. Fields on User: `user_id`, `primary_email`, `first_name`, `last_name`, `image_url_75x75`; the email and names are personal data and must not be stored or logged (use `user_id` only). Which fields `getMe` returns without `email_r`: **[U]**.
- `GET /users/{user_id}/shops` (`getShopByOwnerUserId`) then `GET /shops/{shop_id}` (`getShop`), no OAuth scope listed in the spec **[D]** spec. Shop fields relevant to us: `shop_id`, `shop_name`, `currency_code`, `is_vacation`, `listing_active_count`, `shipping_from_country_iso`, `shop_location_country_iso`, `is_shop_us_based`, `is_etsy_payments_onboarded`, `is_direct_checkout_onboarded`, `is_eea_trader_for_physical_listings`, `is_using_structured_policies`.
- Account record: `externalAccountId` = `shop_id`, display = `shop_name`, `region` = `shop_location_country_iso`, currency = `currency_code`. The access token's user id prefix equals `user_id` **[D]** QS. The shop belongs to one user, and a Seller App is limited to it **[D]** SELLER, so one connection equals one shop.
- Webhook payloads carry `shop_id`, which must match the connected account before processing **[D]** WH.

## 5. Taxonomy and required listing fields

- Seller taxonomy: `GET /seller-taxonomy/nodes` returns the FULL hierarchy tree in one call (`id`, `level`, `name`, `parent_id`, `children`, `full_path_taxonomy_ids`), no scope; `GET /seller-taxonomy/nodes/{taxonomy_id}/properties` returns properties (`property_id`, `name`, `display_name`, `is_required`, `supports_attributes`, `supports_variations`, `is_multivalued`, `max_values_allowed`, `possible_values`, `scales`) **[D]** spec. Buyer taxonomy endpoints also exist and are NOT the ones to use for listing. Manifest: `taxonomy.lookup = tree` (the whole tree is the unit, cache it; there is no server-side search **[U]** beyond the tree). Cache lifetime and how often the tree changes: **[U]**.
- Setting listing property values (`updateListingProperty`) is a separate call after draft creation **[D]** LIST (named; exact path and payload not read: **[U]**).
- `createDraftListing` `POST /shops/{shop_id}/listings` (scope `listings_w`, form-encoded body): required `quantity`, `title`, `description`, `price`, `who_made`, `when_made`, `taxonomy_id`. Required additionally for a physical listing: `shipping_profile_id`; `readiness_state_id` (processing profile) is described in LIST as required for physical listings. `image_ids` are needed to activate. Optional: `materials`, `tags`, `styles`, `shop_section_id`, `return_policy_id`, weight and dimensions, `is_supply`, `is_customizable`, `should_auto_renew`, `is_taxable`, `type` (`physical`, `download`, `both`), and EU compliance groups `gpsr_*` and `ecgt_*` **[D]** spec, LIST. Whether `gpsr_*` fields are mandatory for an EU/EEA shop: **[U]** (`is_eea_trader_for_physical_listings` on the shop suggests it may be; confirm before E04). Price unit and decimals (decimal in the shop currency vs minor units): **[U]** (the inventory text says "float equal to amount divided by divisor", so the adapter must convert from our int64 minor units explicitly and test it). Title, description, tag and image count limits: **[U]** (not read).
- `who_made` enum: `i_did`, `someone_else`, `collective`. `when_made` enum: `made_to_order`, `2020_2026`, `2010_2019`, `2007_2009`, `before_2007`, `2000_2006`, `1990s` ... `1900s`, `1800s`, `1700s`, `before_1700` **[D]** spec. The enum tops out at `2020_2026`; it will need re-checking each year. `is_supply` is a boolean that "requires who_made and when_made".
- Our domain has no `who_made`, `when_made`, `is_supply` or processing profile; they are channel overrides (see `channel-fields.ts`), which E04 declares as `accountFields`/required attributes.

## 6. Shipping and processing profiles

- Shipping profiles: `GET /shops/{shop_id}/shipping-profiles` (and `/{id}`, `/destinations`, `/upgrades`), scope `shops_r`; create, update and delete need `shops_w` **[D]** spec. A profile has `shipping_profile_id`, `title`, `origin_country_iso`, `origin_postal_code`, `profile_type`, destinations, upgrades.
- Processing profiles are "readiness state definitions": `GET /shops/{shop_id}/readiness-state-definitions` (`shops_r`), create and update need `shops_w` **[D]** spec, LIST. Exact fields (min/max processing days, readiness type): **[U]**.
- Plan: the app READS profiles and lets the owner pick one per account (an `accountFields` or policy choice, `taxonomy.get_policies` with policy kinds shipping and processing). It never creates or edits profiles, so `shops_w` is not requested (owner choice 3). If the shop has no profile, validation reports `missing_shipping_profile` and publishing is refused (R12; the walkthrough in requirements: Etsy rejects a missing shipping profile).
- Return policies (`return_policy_id`): endpoint, scope and whether it is required for our shop: **[U]**.

## 7. Eligibility (R12: "Etsy eligibility requires verified facts")

- The API values are `who_made` (`i_did`, `someone_else`, `collective`), `when_made` (including `made_to_order` and decade buckets) and `is_supply`. That is all that is **[D]** (spec).
- Which items Etsy allows (handmade, designed, vintage 20+ years, craft supplies), prohibited items, and how a reseller of second-hand goods qualifies: **[U]** (Etsy creativity standards and seller policy pages returned 403). Do NOT encode "vintage means 20 years" or any similar rule from memory; the owner must confirm the policy text applies to their stock.
- Seller-country availability, Etsy Payments onboarding as a precondition to activate, and whether a Seller App can activate in a given country: **[U]**.
- Design stance for E04: a product is eligible for Etsy only when the owner has set `who_made`, `when_made`, `is_supply` and an eligibility acknowledgement; the adapter never infers them. Etsy's own rejection at activation remains the final check; map it to a fixed code.

## 8. Listing lifecycle and states

All **[D]** LIST and spec unless noted.

1. `createDraftListing` (draft, physical only: "Creates a physical draft listing"; digital needs `uploadListingFile` and `type`).
2. Images: `POST /shops/{shop_id}/listings/{listing_id}/images` (`uploadListingImage`, scope `listings_w`, multipart `image` or `listing_image_id`), or pass existing `image_ids` at creation. At least one image is needed to publish. Image sizes, formats and counts: **[U]**. Image bytes need a reader (M05's open item).
3. Activate: `PATCH /shops/{shop_id}/listings/{listing_id}` (`updateListing`, `listings_w`) with `state=active`; "setting a draft listing to active will also publish the listing on etsy.com and requires an image". Update body accepts only `active` or `inactive`.
4. Deactivate: `state=inactive` (reversible, `listings_w`). Delete: `DELETE /listings/{listing_id}` (scope `listings_d`, 204, allowed from every state per LIST); irreversible.
5. States returned: `active`, `inactive`, `sold_out`, `draft`, `removed`, `expired` (spec; LIST names them draft, published, deactivated, sold out, expired). Mapping to our `RemoteListing.state` (`draft`, `active`, `inactive`, `sold`, `unknown`): `draft`=draft, `active`=active, `inactive`=inactive, `sold_out`=sold, `expired` and `removed` need a decision (`inactive` with a fixed reason code, or `unknown`; open choice 7). Any other value maps to `unknown`, never to a guess.
6. Quantity and price: `PUT /listings/{listing_id}/inventory` (`updateListingInventory`, `listings_w`) replaces the FULL product array every time (so read with `getListingInventory`, scope `listings_r`, strip `product_id`, `offering_id`, `scale_name`, `is_deleted`, change the one offering, write back); price is converted from the array form to a decimal. Variations are limited by product count (70, 4900, 2500, 400 by variation shape). Our products are single-offering at first, so `listing.set_quantity` and `.set_price` are one read plus one PUT; a variation listing is refused by validation until supported. The PUT is a whole-document write: the adapter must use `expectedRemoteRevision` (a hash of the inventory read) and refuse a changed remote (S03 rules already require this). Whether a quantity of 0 through the PUT is accepted or moves the listing to `sold_out`/`inactive`: **[U]**.
7. A `sold_out` listing set to `active` is renewed with **quantity 1** (spec). The adapter must never activate or relist a sold-out listing without first setting the intended quantity and must treat the result as unknown until read back.
8. Renewal of expired listings and relist semantics (new listing id, new fee): **[U]**. Until read, `listing.relist` is declared unsupported (manifest), not guessed.
9. Fees: listing, transaction and payment fees are not in the documentation read: **[U]**; the UI must not show fee figures for Etsy.

## 9. Orders: receipts can be polled (resolves the F05 [U] backing R17)

- `GET /shops/{shop_id}/receipts` (`getShopReceipts`, scope `transactions_r`) is a list endpoint with filters `min_created`, `max_created`, `min_last_modified`, `max_last_modified`, `was_paid`, `was_shipped`, `was_delivered`, `was_canceled`, `limit` (default 25, maximum 100), `offset`, `sort_on` (default `created`), `sort_order` (default `desc`), `legacy` **[D]** spec. So polling is documented; webhooks are not required for R17. Cursor design: advance `min_last_modified` (a UNIX timestamp) with an overlap window and dedupe by `receipt_id` plus transaction id; paginate by `offset`. A webhook-less `updatedSince` maps to `min_last_modified`.
- Caveat: an etsy/open-api GitHub discussion (#701, not an official page) says `min_last_modified` filtering does not return receipts whose only change is a post-sale activity (cancel, refund, expected ship date). Treat as **[U]** and unproven. Mitigation: also poll with `was_canceled=true` and re-read recent receipts, and reconcile (S04) for receipts in progress.
- Also: `GET /shops/{shop_id}/receipts/{receipt_id}` (`getShopReceipt`), `.../transactions` per receipt, `GET /shops/{shop_id}/transactions` (all, `transactions_r`) **[D]** spec. Receipt `status` values: `paid`, `completed`, `open`, `payment processing`, `canceled`, `fully refunded`, `partially refunded`; also `is_paid`, `is_shipped`, `refunds`, `shipments`, money fields. Lines are transactions (stock decrements per transaction: the line id is the transaction id **[U]** until a transaction record is read). Mapping each status to `PAYMENT_STATES`, `CANCELLATION_STATES`, `FULFILMENT_STATES`: E05, with the exact fixtures.
- Privacy: receipts contain buyer name, address and email; some address fields depend on a regional "preferred partnership" status **[D]** spec. The adapter maps only an opaque buyer reference (`buyer_user_id` hashed) and country code, as the contract requires.

## 10. Webhooks and signature verification (all [D] WH)

- Events: `order.paid`, `order.canceled` (seller initiated), `order.shipped`, `order.delivered`, `listing.created`, `listing.updated`, `listing.deleted`, `inventory.created`, `inventory.updated`, `inventory.deleted`, `inventory.out_of_stock`.
- Payload: JSON with identifiers only: `event_type`, `resource_url`, `shop_id` (plus `listing_id`, `product_id` for listing and inventory events). Order events point to `getShopReceipt`. Fetch the receipt; never trust the payload as data.
- Headers: `webhook-id` (stable across retries: the dedupe key), `webhook-timestamp` (Unix seconds), `webhook-signature` (may hold several entries; the separator format is not specified: **[U]**; the fixtures must cover multi-entry values).
- Verify: signed content is `webhook-id.webhook-timestamp.raw_body`; secret from the Webhook Portal with `whsec_` removed and base64-decoded; HMAC-SHA256, base64; accept if any header entry matches; reject when the timestamp is more than 300 seconds off. Use the RAW body and a constant-time compare.
- Registration is manual in the portal ("Manage your apps", app dropdown, "Go to Webhook portal", "+Add Endpoint"); no registration API is described; the portal has a Testing tab for test events. The endpoint needs a **publicly reachable URL** accepting POST **[D]**.
- Retries: immediately, then 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h (about 27.6 h); manual retry and "Recover" exist. What counts as a success response (status codes, timeout): **[U]**.
- **Open item: can a Seller App use webhooks?** The page says webhooks are for "approved applications", "both commercial and personal"; it never mentions Seller Apps, and its portal steps name only a commercial app. **[U]**; the owner can answer this by looking for "Webhook portal" on their own approved app. Until then polling is the design (section 9) and webhooks are an optional accelerator, not a dependency.
- Caddy (#69): if used, expose ONLY `/api/webhooks/etsy` (POST) and `/api/oauth/callback` publicly; the webhook route verifies the signature before any work, enqueues a job (`enqueueJob` in one transaction) and returns 2xx quickly. The web UI stays off the public path.

## 11. Rate limits and errors

- Limits are per application (API key), a per-second cap (QPS) and a per sliding 24-hour cap (QPD), checked QPS first. Defaults are NOT stated; the Developer Portal shows the values; the docs' headers show sample values only (150 per second, 100000 per day are examples) **[D]** RATE. Response headers: `x-limit-per-second`, `x-remaining-this-second` (the page spells it `x-remaining-this-secon`, possibly a typo), `x-limit-per-day`, `x-remaining-today`; a throttled response is `429` with `retry-after` (seconds, an estimate). Use exponential backoff on top. Increases: email developer@etsy.com. Whether a Seller App has a different limit than a Personal app: **[U]**.
- The S06 rate policy (`rateLimitDelayMs`) takes the header values into `rateLimits` hints; our app is one seller, so the cap is not the practical limit. Read the portal values into docs once approved.
- A 409 is documented for some writes (`deleteListing`, `updateListing` conflicts); error body shapes and the full code list: **[U]**.

## 12. Idempotency (needed by our "never retry a create without native idempotency")

- No idempotency key or header appears in the spec or the pages read **[D by absence: the spec text contains no "idempot" string; the pages read do not mention it]**. Declare `listing.nativeIdempotency = false`.
- Consequence (inference): after an `outcomeUnknown` on `createDraftListing`, do not retry blind. Reconcile first with `getListingsByShop` (`state=draft`, scope `listings_r`) looking for a draft carrying our marker (a title or tag cannot be hidden, so a SKU or a marker in an owned field must be chosen: **[U]**, owner/E04 choice 8). If found, adopt it; if not found after the lookup, a retry is allowed. Activation (`state=active`) and deactivation are idempotent by value, and a repeat of the same PATCH is safe. A duplicate draft is harmless and deletable, but a duplicate ACTIVE listing is public and fee-bearing, which is why create stops at draft and activation is a separate, confirmed step.

## 13. Mapping to the capability manifest (`docs/marketplace-adapters.md`)

Provider key `etsy`; environments `production` only (plus `mock` for tests); `auth.methods = ['oauth2_pkce']`, `refreshable = true`; `orders.polling = true`, `orders.webhookTopics` = the four `order.*` events (only when webhooks are confirmed); `taxonomy.lookup = 'tree'`; `listing.modes = ['fixed_price']`; `nativeIdempotency = false`; `inventoryUpdate = true`.

| Manifest operation | Etsy call | Scope | Notes |
|---|---|---|---|
| `auth.begin` / `auth.complete` | `oauth/connect`, `v3/public/oauth/token` | per scope table | PKCE S256, exact https redirect, check granted scopes |
| `auth.refresh` | token, `refresh_token` grant | none | store the NEW refresh token atomically |
| `auth.health` | `openapi-ping` (key) and `users/me` (token) | `shops_r` | `reauth_required` when refresh fails or scope missing |
| `listing.validate` | local plus taxonomy properties | none | required fields in section 5; eligibility acknowledgement |
| `taxonomy.search_categories` / `.get_category` | `seller-taxonomy/nodes` | none | tree, cache and search locally |
| `taxonomy.get_attributes` | `seller-taxonomy/nodes/{id}/properties` | none | `is_required` drives required attributes |
| `taxonomy.get_conditions` | none | none | Etsy has no condition field; leave undeclared (the manifest's `conditions` stays empty) |
| `taxonomy.get_policies` | `shipping-profiles`, `readiness-state-definitions` | `shops_r` | policy kinds shipping, processing; return policy **[U]** |
| `listing.create` | `createDraftListing`, `uploadListingImage`, `updateListingProperty`, then `updateListing state=active` | `listings_w` | draft first; no native idempotency; activation separate |
| `listing.update` | `updateListing`, `updateListingProperty`, `updateListingInventory` | `listings_w` | needs `expectedRemoteRevision` |
| `listing.end` | `updateListing state=inactive` | `listings_w` | delete (`listings_d`) is NOT `end` |
| `listing.relist` | `updateListing state=active` from inactive | `listings_w` | expired and sold-out relist **[U]**: quantity resets to 1 |
| `listing.set_price`, `listing.set_quantity` | `getListingInventory` then `updateListingInventory` | `listings_r`, `listings_w` | full-document PUT; single offering only |
| `listing.get` | `getListing` | api key (active); `listings_r` for others **[U]** | state mapping in section 8 |
| `listing.list` | `getListingsByShop` (`state`, `limit`, `offset`) | `listings_r` | state per query; one call per state, so S04 must page all states |
| `orders.list` | `getShopReceipts` (`min_last_modified`, `limit`, `offset`) | `transactions_r` | polling backs R17 |
| `orders.get` | `getShopReceipt` (+ transactions) | `transactions_r` | webhook `resource_url` target |
| `reconcile.listings` | `getListing` / `getListingsByShop`, inventory read | `listings_r` | up to 100 refs |
| `reconcile.orders` | `getShopReceipt` per id | `transactions_r` | |
| webhooks (`verifyEvent`, later) | signature section 10 | n/a | additive contract change, E04 or later |

## 14. Checklist for the OWNER (action needed)

Marked **OWNER**. Nothing here is done by the agent; do not paste secrets into issues, chat or files.

1. **OWNER** Confirm the Etsy shop is active and in good standing, and which Etsy account owns it. Do not register a second app on the same account.
2. **OWNER** Register a Seller App (steps in section 1), wait for approval, and note the app status.
3. **OWNER** Put the keystring and shared secret ONLY into the app's credential flow once M03 provides it (never into git, issues or chat). Report only "approved" and the approval date.
4. **OWNER** Decide and report the callback host: the public HTTPS name under #69 (for example `https://<your domain>/api/oauth/callback`); register that exact URL (no trailing slash difference) as the app's redirect URI. Report the host name only.
5. **OWNER** Open the Webhook portal on the approved app and report whether it is available to a Seller App; do not create an endpoint yet.
6. **OWNER** Report the per-second and daily rate limits shown in the portal for the app.
7. **OWNER** Provide shop facts (country, currency, whether Etsy Payments is on, EEA trader status, shipping profile titles, processing profile titles, return policy). Numbers and titles only, no addresses.
8. **OWNER** Read Etsy's creativity standards and seller policy for your stock and confirm which `who_made`, `when_made` and `is_supply` values apply (section 7).
9. **OWNER** Accept that live proof uses draft listings on the real shop and that publishing is real and public.

## 15. Open owner choices (before E04)

1. Shop country, currency and VAT/tax stance (also #17); needed for `currency_code` equality and `is_taxable`.
2. Test shop: use the real shop with drafts only, or a separate Etsy account with its own approved app (a second app on the same account is not allowed). No sandbox exists.
3. Shipping and processing profiles: pick existing profiles per account (read only, recommended, no `shops_w`) or allow the app to create them (needs `shops_w`).
4. Eligibility values per product family (`who_made`, `when_made`, `is_supply`) and whether defaults per account are allowed or every product must be set.
5. Webhooks: poll only (default, no extra ingress) or also register the public endpoint if the portal allows it.
6. Whether the adapter may DELETE a draft (adds `listings_d`) or only deactivates.
7. How `expired` and `removed` remote states are shown (section 8).
8. Which owned field carries the reconcile marker for a created draft (section 12), for example the SKU in the inventory.
9. Language of Etsy listings and whether the shop sells in the EU (drives `gpsr_*`; **[U]** until confirmed).

## 16. Still [U] after E03

Redirect to localhost or a private host (moot under #69); Seller App webhook access; sandbox or testing-policy text; draft fees; eligibility policy text and country availability; price decimals/units and text limits; image limits; `gpsr_*` requirement; return policy endpoint; refresh-token overlap and renewal; quantity 0 behaviour; `min_last_modified` coverage of cancellations; expired relist; `getMe` fields; the order-line id (transaction id); signature header multi-entry format; webhook success criteria; Seller App rate limits; error body shapes.
