# Controlled pilot plan (task H07)

**Status: a plan. Nothing in this page has been run.** No live call, no write to a marketplace and no deploy happened in task H07. Every live step below stays a plan until the owner approves it **by name, in a session**. Anything not verified is marked *unverified*.

Built on [provider-verification.md](provider-verification.md) (what ran live and what is only covered by the in-process fakes), [backup.md](backup.md) (*Recovery mode*), [operations/mac-host.md](operations/mac-host.md) and [operations/troubleshooting.md](operations/troubleshooting.md). Requirement N16: external writes are approved before they are switched on.

## 1. Scope (owner decisions, 2027-01-01)

| Question | Decision |
|---|---|
| Marketplaces | **Etsy development shop**: the listings are real and public, because Etsy has no sandbox. The **eBay sandbox** is a rehearsal only. A real eBay pilot is out of scope while decision #170 keeps eBay Production off. |
| Host | **The Docker stack on the owner's Mac.** It is the path where backup, restore and recovery mode were drilled (on test data). Railway is not used for the pilot. |
| Size and length | **3 to 5 products, 7 days**, stop on the first problem (section 6). |

## 2. Gate 0: what must be true before the first live step

The pilot does not start until every row is **done and shown**. Each row names who does it.

| # | Gate | Who | State today |
|---|---|---|---|
| G1 | **A public HTTPS address that reaches the Mac stack**, registered exactly as the Etsy redirect URI (`<APP_URL>/api/oauth/callback`). Etsy requires `https://` and an exact match; the Docker stack answers only `http://127.0.0.1:8088` and refuses any other Host with 421. Decision #69 (own domain, Caddy, port forward, only the provider-facing paths public) is accepted but **not built**: `compose.prod.yaml` is a skeleton and the Caddyfile has no hostnames. Needs: the domain and forward, a Caddy config with the hostname and TLS, `APP_URL` set to the https origin, Clerk keys valid for that origin, sign-ups closed. Note: every state-changing request must come from the `APP_URL` origin, and the OAuth callback needs a signed-in session on that origin, so the **whole UI is used through the public https address**, not only the callback path. Decision #69's "only the provider-facing paths public" does not fit that; how the UI is reached (public with Clerk sign-in, or behind extra access control) is a decision the build task must take. | Owner (domain, router) + a build task | **Blocked: not built.** See section 9. |
| G2 | The Etsy app's redirect URI is registered and the shop you sign in to is confirmed to be the **development shop**. | Owner | Open (`docs/provider-verification.md`, *Preconditions*) |
| G3 | The provider verification steps are done first: **Etsy steps 1 to 3 (read)** and then **steps 4 and 5 (one throwaway draft listing)**, each approved by name, with evidence comments and the docs updated. The pilot's first publish is not the first live write. | Owner + agent, in a session | Not started |
| G4 | **A backup exists and a restore was drilled on the real stack**: `pnpm backup:init` done, `pnpm backup:run` succeeded, the custody bundle made from the real `stack.env`, and `bash scripts/restore.sh latest --target mm-restore-<name>` verified once. The off-site copy is optional for a 7-day pilot but recommended (H02 owner-side items). | Owner + agent | Not done on the real stack |
| G5 | **The Mac does not sleep** for the seven days (display may), Docker Desktop starts at login, and nobody runs a second copy of the stack. | Owner | Not tested (`mac-host.md`) |
| G6 | **The pause switch is proven**: `bash scripts/recovery.sh on`, then `status` says ON and a queued publish stays held; then `fetch` and `resume --confirm` work. This is the kill switch used in sections 6 and 7. | Agent with owner, in a session | Drilled on test data only |
| G7 | **Alerts reach the owner**: the Telegram bot and the notification setting are configured, so `sync_stale` and other critical alerts are delivered (the banner works without them, a missed alert does not). | Owner | Unknown for the real stack |
| G8 | A **written go** from the owner on the issue, naming the products and the marketplace accounts, and **accepting the automatic writes**: once a listing is live the app also writes to the shop without a per-write approval (a delist after a sale, quantity sync, job retries, and held commands released on resume). Those are covered by the stop rules, not by per-write approval. | Owner | n/a |

If G1 cannot be done, the pilot cannot connect Etsy (Etsy documents an https redirect; whether a localhost redirect is accepted is *unverified*), and the eBay sandbox rehearsal needs a RuName redirect too (its rules are *unverified*). The code has no workaround.

## 3. Pilot design

**Products: 3 to 5**, chosen by the owner, with these limits: items you physically hold, quantity 1 each, low value, photos ready (`web-1600` derivatives are what Etsy receives), a category and shipping/processing profile that exist in the shop, and `who_made`, `when_made` and `is_supply` decided per listing (no defaults exist).

**Publishing.** Each listing goes through the normal path in the Listings matrix: prepare, validate, approve (an immutable revision), then publish. The owner approves **each product by name** and watches the result before the next one. Nothing is bulk-published (owner discipline: the app also has a bulk command path, it is simply not used).

**Sale and delist.** The path to prove is: a sale is seen, stock goes to 0, every other live listing of that product is delisted, the product becomes SOLD. Three ways to exercise it, the owner picks what is possible:

1. A real Etsy purchase by a second buyer account (Etsy is believed not to let a seller buy from their own shop; unverified here). Optional, and the owner's call: it is a real order with a real payment.
2. **A manual sale** recorded in the app (`source: other_marketplace`, `in_person` or `direct`): it exercises stock, the SOLD state and the delist of the other listings through the normal delist command. It does not exercise marketplace order ingestion.
3. **An eBay sandbox order** with a sandbox buyer (provider-verification, eBay step 5, needs approval) to rehearse ingestion with a real provider answer.

Real Etsy order ingestion stays *unverified* unless option 1 happens.

## 4. Timeline

| Day | What | Approval |
|---|---|---|
| Before | Gate 0 done; `pnpm backup:run`; note the baseline: product count, stock, listing count per account, the last backup time. | Owner go (G8) |
| 1 | Connect the Etsy development shop. Publish product 1, check it in the Etsy shop manager (title, price, quantity, photos, marker). Then, one by one and only after the previous is confirmed, products 2 to 3 (up to 5). | Each publish, by name |
| 2 to 6 | Daily routine (section 5). One planned sale/delist exercise (section 3), one price change and one quantity change through the app, one end and relist. | Each manual write, by name (automatic writes: see G8) |
| 6 | Planned pause and resume drill with the kill switch (section 7, level 1). | Owner present |
| 7 | End all pilot listings (section 7, level 2) unless the owner chooses to keep them. Final backup. Exit review (section 8). | Owner |

## 5. Daily monitoring routine (about 10 minutes)

Do it at about the same time each day and write the result in one comment on the issue.

1. **Banner and Settings > Status**: worker running, Telegram running, last backup age under 48 h, no attention item. The wording is the app's own (`troubleshooting.md`).
2. **Automation**: no `uncertain`, `failed` or stuck command, no held command (unless you paused on purpose).
3. **Sync age**: each account's order poll under 240 s and reconcile under 2 h; no `sync_stale` alert.
4. **Compare with the shop**: the Listings matrix per account against the Etsy shop manager (count of active listings, quantity, price for each pilot product). Any difference is a reconciliation difference to read, not to click away.
5. **Sales and stock**: new sales, on-hand per product, SOLD products have no live listing.
6. **Host**: `GET <APP_URL>/api/health` is OK, the Mac is awake, disk space is free, `docker compose ps` shows no restarting service.
7. **Backup**: run `pnpm backup:run` (nothing schedules it) and note the result.

## 6. Stop rules: pause all writes and review

Any one of these stops the pilot. The action is the kill switch (section 7, level 1), then a comment on the issue with what was seen, then a decision by the owner. **Exception, an oversell or any sold item still live:** the pause also holds the corrective delist, so first deactivate that listing by hand in the Etsy shop manager, then pause.

- An **oversell**: a product sold twice, or stock below 0.
- A **duplicate listing** of the same product on one account, or a listing the app does not know (an orphan).
- An **uncertain** or failed command that the normal retry does not clear.
- A **`sync_stale`** alert, or a poll that does not recover after a restart. A sale made while the Mac sleeps is not seen until wake, so the other listing stays live: this is the oversell risk of section 3.
- A **reconciliation difference** nobody can explain.
- A listing content, price or quantity in the shop that differs from the app with no edit by the owner.
- The worker restarting repeatedly, a failed backup, or a Mac sleep that lasted longer than one poll interval.
- **Anything unexpected from Etsy**: an error code not in the docs, a listing suspended or flagged, a rate limit hit.

Resuming needs `bash scripts/recovery.sh fetch`, a clean reconcile for each account and `resume --confirm`: the same gate that protects a restore.

## 7. Rollback, from the lightest to the heaviest

| Level | When | How | Reversible |
|---|---|---|---|
| 1. Pause writes | A stop rule fired, or you are unsure | `bash scripts/recovery.sh on` (new marketplace writes are held, reads keep running), check with `status`. A write already past its last check, a few milliseconds, can still complete. Token refresh is not held. Commands queued in the app while paused wait and run on resume. A **delist after a sale is held too**: `resume --confirm` is what lets the withdrawal go out, so deactivate a sold-but-live listing by hand meanwhile. Run `fetch` after `on` (a scan that began before `on` counts). Resume: `fetch`, then `resume --confirm`. | Yes |
| 2. End the listings | The pilot is over or a listing is wrong | Use the app's delist (for Etsy the adapter deactivates, it never deletes); it is held while paused, so lift the pause first or deactivate by hand. If the app is unreliable, deactivate or delete in the Etsy shop manager by hand and follow the fallback below. | Relist, or recreate |
| 3. Cut the account | A token or account problem, or the shop must be left alone | Disconnect the account in the app (Accounts), then revoke the app's access in the Etsy account settings. The vault keeps no usable token afterwards. | Reconnect |
| 4. Restore the data | The database or images are damaged or untrusted | `bash scripts/restore.sh latest --target mm-restore-<name>` into a throwaway copy, check it (it starts in recovery mode, writes off), compare with the shop. Replacing the live database is still manual and not drilled; do it only with the owner. Rollback after an upgrade is also a restore (`pnpm stack:upgrade` backs up first). | Manual |

Never run `docker compose down -v` on the live project.

## 8. Manual marketplace fallback

The Etsy shop manager always works without this app. If the app is down, paused or not trusted:

1. **Sales**: a sale made in the shop is real; leave the listing as it is in the shop. When the app is back, its order poll overlaps about ten minutes (documented in `mac-host.md`, not confirmed in code) and reads the order; if it cannot (reading real Etsy orders is *unverified*), record it with a **manual sale** so stock and SOLD are right, then delist the product elsewhere. Risk, *unverified*: a manual sale goes to the `manual` pseudo account, and nothing was checked that stops the same Etsy order being counted again if ingestion reads it later; compare stock after each such case.
2. **Stock that sold elsewhere or in person**: deactivate the listing by hand in the shop at once (this is the oversell risk), then record the manual sale in the app.
3. **Edits made by hand** in the shop show up as reconciliation differences (`external_edit`); resolve them in the app deliberately, do not ignore them.
4. **New items** can still be captured by Telegram and reviewed while writes are paused; they publish only after the pause is lifted.
5. If the Mac is off for days, everything above is manual; the app catches up from the overlap and the reconciliation on return, and cannot fix a sale that happened while the listing stayed live.

This fallback was **not exercised**. The pilot's day-6 drill exercises the pause, not a full outage.

## 9. Evidence, exit criteria and what the pilot does not prove

**One comment per step** (the template from `provider-verification.md` extended):

```
Day/step: <...>       Date: <YYYY-MM-DD>      Approved by the owner: <yes, wording>
Called: <operation, no value>    Result: <outcome code>      Differs from the fake: <none | what>
Banner / sync age / backup age: <...>    Shop matches the app: <yes | what differs>
```

**Pass** (all true at day 7): every pilot listing was published with the approved content, price and quantity and matched the shop each day; one sale/delist cycle completed with no oversell and no duplicate; no stop rule fired without being resolved; the pause and resume drill worked; a backup ran daily; the listings were ended or kept by the owner's choice.

**Fail**: any stop rule ends unresolved, or any result differs from the plan and is not understood. Open a task for each difference and repeat the affected step.

**Not proven by this pilot:** eBay Production, real Etsy order ingestion (unless a second buyer bought), behaviour at production volume or after weeks, Railway or a Linux host, unattended restart after a power loss, the real-data recovery time and loss targets (1 h and 2 h), and the off-site copy on a real remote.

## 10. Open items this plan depends on

- **G1, the public HTTPS ingress for the Mac stack** (decision #69, not built): a build task (hostname and TLS in Caddy, only the provider-facing paths public, `APP_URL` https, a trusted-proxy setup so client addresses are not all one) is a prerequisite. It is the only gate that needs new code.
- Etsy live steps (provider-verification) and the recovery-mode drill on the real stack (G3, G4, G6).
- Owner choices still open: whether a second buyer account is available, the product list, and whether to keep the listings afterwards.
