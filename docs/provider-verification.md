# Provider verification (task E06)

What has been checked against the real Etsy and eBay, what is covered only by the in-process fakes, and the controlled live test that closes the rest. Nothing here is marked verified unless a real call showed it. Names only: never write a key, token or secret value in this page, in an issue or in a log.

Legend: **Live** = a real call on 2026-12-27 matched what the adapter assumes. **Fake** = covered only by the fake and its tests (contract-derived, not recorded from real traffic: `docs/etsy-adapter.md` and `docs/ebay-adapter.md`, *Contract matrix*). **None** = not covered.

## 1. What ran live (read only, no seller sign-in)

`node scripts/provider-probe.mjs` (GET calls and the eBay client-credentials token request only; the Etsy 401/403 behaviour without a token is not probed and stays **Fake**; needs Node 24+; a failure prints only the error class and code; it reads the repo-root `.env` itself and prints only status codes, key names and schema verdicts; it refuses a non-sandbox eBay App ID). Each answer was also parsed with the adapter's own schema.

| Call | Result | Matches the adapter |
|---|---|---|
| Etsy `GET /openapi-ping` with `x-api-key: <keystring>:<shared secret>` | 200, body key `application_id` | Yes: the header form and the base URL are right |
| Etsy `GET /seller-taxonomy/nodes` | 200, `count` and `results`, parses with `taxonomyNodesSchema` | Yes |
| Etsy `GET /seller-taxonomy/nodes/<leaf>/properties` | 200, parses with `taxonomyPropertiesSchema` | Yes (for a leaf; non-leaf nodes were not tried) |
| Etsy rate-limit headers | `x-limit-per-second` 10, `x-limit-per-day` 10000, `x-remaining-today` present | New fact: the manifest's `rateLimits` and the `retry-after` format are still **Fake** |
| eBay sandbox `POST /identity/v1/oauth2/token`, `client_credentials`, scope `https://api.ebay.com/oauth/api_scope`, Basic auth | 200, `access_token`, `expires_in` 7200, `token_type`, no `refresh_token`; parses with `tokenSchema` | Yes: the sandbox token endpoint, the 2 h lifetime the fake uses and the body shape |
| eBay sandbox `GET /commerce/taxonomy/v1/get_default_category_tree_id?marketplace_id=EBAY_US` | 200, `categoryTreeId`, `categoryTreeVersion`; parses | Yes |
| eBay sandbox `GET .../category_tree/<id>/get_category_suggestions?q=...` | **200 with suggestions**, parses | **No: the docs said the sandbox does not support it.** It works for the query tried; corrected in `docs/ebay-adapter.md` and the code comment |
| eBay sandbox `GET .../get_item_aspects_for_category` | 200, `aspects` (37 for the category tried), parses | Yes |
| eBay sandbox `GET /sell/inventory/v1/inventory_item` with an application token | 403, `errorId` 1100 | Yes: the fake answers 403 / 1100 for the wrong token kind |

The eBay `EBAY_APP_ID` is a Sandbox id (`-SBX-`), which confirms the shape rule for this keyset only (one sample). The eBay host `api.sandbox.ebay.com` is confirmed for token and taxonomy; `apiz.sandbox.ebay.com` (identity) and the Fulfillment and Media hosts are still **None**.

## 2. Coverage by operation

| Operation | Etsy | eBay |
|---|---|---|
| `taxonomy.search_categories` | Fake (seller taxonomy nodes **Live**) | **Live** (sandbox suggestions) |
| `taxonomy.get_category` | Fake (nodes **Live**) | Fake (subtree not called) |
| `taxonomy.get_attributes` | Fake (properties for a leaf **Live**) | **Live** (item aspects) |
| `taxonomy.get_conditions`, `taxonomy.get_policies` | Fake | Fake (policies need the seller token) |
| `auth.begin`, `auth.complete` (consent, code exchange, RuName / redirect) | Fake | Fake |
| `auth.refresh`, `auth.health` (scopes, identity) | Fake | Fake (app-token request **Live**; refresh-token rotation **None**) |
| `listing.validate` | Fake | Fake (network checks use the aspects, **Live** shape) |
| `listing.create`, `update`, `end`, `relist`, `set_price`, `set_quantity`, `get`, `list` | Fake | Fake |
| Create recovery (marker, SKU, offer lookup), idempotency records | Fake | Fake |
| `orders.list`, `orders.get`, `reconcile.orders`, `reconcile.listings` | Fake | Fake |
| Photo upload (Etsy listing images, eBay Picture Services) | Fake | Fake |
| Rate limit answers (`429`, `retry-after`), error texts and ids | Fake (limits seen **Live**) | Fake |
| Webhooks | Not applicable (none exist) | Not applicable (none; the account-deletion endpoint was dropped, decision #170) |

Everything that needs a seller token is **Fake**: no seller has signed in to either provider yet.

## 3. Controlled live test (needs the owner; nothing starts without explicit approval)

Order: read-only first, then each write step only after the owner says yes to that step by name. Use a development shop / sandbox seller only, never production. Evidence for each step goes on the task issue as a comment (step, command, status, what differed).

### Preconditions (owner)

- **Etsy:** register `<APP_URL>/api/oauth/callback` as a redirect URI on the Etsy app; the web service has `ETSY_API_KEY` and `ETSY_SHARED_SECRET` (done). The development shop exists. Etsy has no sandbox: every Etsy write is a write to the real development shop.
- **eBay:** create a Sandbox RuName (the keyset's *User Tokens* section; accept URL `<APP_URL>/api/oauth/callback`), set `EBAY_RUNAME` beside `EBAY_APP_ID` and `EBAY_CERT_ID` on web and worker; create a sandbox seller and register it for selling (business policies, an inventory location). eBay **Production** stays off (decision #170).
- A deployed or local web with Clerk sign-in and the credential vault key set; the worker running.

### Etsy steps

1. **Connect (read).** First confirm the shop you sign in to is the development shop, not a real one. Add the Etsy account in the web app, sign in on Etsy, approve the four scopes. Check: `auth.health` is healthy, the shop id and currency read back, no scope warning. Compare with the fake: consent URL form, code-exchange body, token lifetime, whether refresh rotates the refresh token.
2. **Read listings and receipts.** `listing.list` and `orders.list` on the shop, including the `min_last_modified` and sort parameters and the pagination the fake has. Compare the shapes with `docs/etsy-adapter.md` *Not verified*.
3. **Rate limit signal.** Note the limit headers on every call; if a 429 ever occurs, record its `retry-after` format.
4. **Write, step A (needs approval): create one draft listing** with one photo and the marker, from a throwaway product. Undo: delete the draft in the Etsy shop manager (the adapter never deletes).
5. **Write, step B (needs approval): activate, price, quantity, deactivate, relist** the same listing; then end it. Undo: deactivate. Check that a lost answer leaves the state the recovery code expects (do not force one; only record).
6. **Update the docs:** move each confirmed item from *Not verified* to a *Verified* note with the date; open a task for each difference.

### eBay steps (sandbox)

1. **Connect (read).** Add the eBay account, sign in as the sandbox seller, approve the four scopes. Check: healthy, the seller id read back through Identity (`apiz.sandbox.ebay.com`), no `identity_mismatch`. Compare: token exchange with the RuName as `redirect_uri`, the returned `refresh_token`, lifetimes, whether refresh rotates it.
2. **Read:** business policies, inventory locations, `orders.list` (empty is fine), `listing.list`. Record the status words and error ids that differ from the fake.
3. **Write, step A (needs approval): create one inventory item and offer** (unpublished), with one Picture Services photo. Undo: the adapter never deletes; remove the item in the sandbox seller hub.
4. **Write, step B (needs approval): publish, change price and quantity, withdraw, relist.** Check the publish prerequisites, the quantity semantics (`availableQuantity`), whether `relist` keeps the listing id and whether withdrawn photos stay valid.
5. **Sandbox order (optional, needs approval):** place a sandbox test order with a sandbox buyer and run `orders.list` and ingestion; compare the status words with `docs/ebay-adapter.md` (an unknown word stops ingestion for the account by design).
6. **Update the docs** as for Etsy.

### Evidence template (one comment per step)

```
Step: <Etsy 4 | eBay 3 ...>        Date: <YYYY-MM-DD>        Approved by the owner: <yes, wording>
Called: <operation or endpoint, no value>   Result: <status / outcome code>
Differs from the fake: <none | what>        Undo done: <yes / n.a.>
```

The pilot with real listings is planned in [pilot.md](pilot.md); these steps are its gate G3.

## 4. Not covered by anything yet

- Real traffic for any seller-token call (no sign-in has happened).
- Intel macOS and a real Linux host (see `docs/operations/platform-verification.md`); that is platform coverage, not provider coverage.
- eBay Production (off by decision #170); Etsy at production volume.

Re-run the read-only probe after any change to the wire schemas or hosts: `node scripts/provider-probe.mjs` (needs the Etsy variables and a Sandbox `EBAY_APP_ID` / `EBAY_CERT_ID` in the repo-root `.env`).
