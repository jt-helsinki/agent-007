# Product UI data contract (task I05, server phase)

What the frontend phase may call, and what comes back. Source of truth: the schemas in `apps/web/src/server/product-schemas.ts`, the DTO types in `apps/web/src/server/product-dto.ts` (import them with `import type`), the server functions in `apps/web/src/server/products.ts`, the routes in `apps/web/src/routes/api.*`, the collections in `apps/web/src/collections.ts`. Everything below is real and tested (`apps/web/test`, `packages/db/test/products.test.ts`, `pnpm smoke`). Mocked: nothing. Not built: see the last section.

## Rules that hold for every call

- Every server function requires a session (`requireAuth`) and a workspace (`requireWorkspace`: the owner's workspace from `memberships`, created on first use). No input carries a workspace id and an input that tries to is refused (strict schemas). No session: HTTP 401, error message `unauthenticated`. The client sees only `error.message`, which is a stable code; HTTP status is set separately.
- Unexpected failures are HTTP 500 `internal_error` with no detail (a redacted line is logged server-side). There is no correlation id in the error reply (the public-errors helper has none; the audit event of a write stores one, see below).
- Money crosses the wire only as `{ "minor": "1999", "currency": "EUR" }` (`minor` a decimal STRING, never a number; not negative; known currency; fits int64). Dates are ISO 8601 strings. Compute with `@marketplace/domain` (`moneyFromJSON`, `formatMoney`, `parseMoney`); never `Number()` a `minor`.
- `version` counts CONTENT edits (every field of `ProductPatch`, and image add/delete/reorder/set-primary). Stock and status changes never bump it. Send the version you loaded as `expectedVersion`.
- Validation errors from the input schemas arrive as an error whose message is Start's validation text (not a stable code): validate in the form first. The stable codes are the ones listed per function.
- Lists are server-side: search, filters, sort and pages run in PostgreSQL over the whole workspace; never filter a page in the browser.

## Server functions (`apps/web/src/server/products.ts`)

| Function | Method | Input | Output | Error codes (HTTP) |
|---|---|---|---|---|
| `getWorkspaceInfo` | GET | none | `{ id, name, defaultCurrency: string\|null, timezone: string\|null }` | 401 |
| `listProducts` | GET | `ListProductsInput` (all optional) | `ProductListDto` | 401 |
| `getProductFacets` | GET | none | `{ categories: string[], conditions: string[] }` (distinct, sorted; filter choices) | 401 |
| `getProduct` | GET | `{ id }` | `ProductDetailDto` = `{ product: ProductDto, images: ProductImageDto[] }` | 401, `not_found` (404) |
| `createProduct` | POST | `CreateProductInput` | `ProductDetailDto` (UNLISTED, review `draft`, version 1, images `[]`) | 401, `sku_taken` (409), `currency_required` (422), `currency_mismatch` (422), `stock_rejected` (422) |
| `updateProduct` | POST | `{ id, expectedVersion, patch }` | `UpdateProductResultDto` (below) | 401, `not_found` (404) |
| `listProductAudit` | GET | `{ productId, page?, pageSize? (default 25, max 100) }` | `ProductAuditDto` (newest first) | 401, `not_found` (404) |
| `listProductImages` | GET | `{ productId }` | `{ images: ProductImageDto[], productVersion }` | 401, `not_found` (404) |
| `reorderProductImages` | POST | `{ productId, orderedImageIds: uuid[] }` (exactly the current ids) | `{ images, productVersion }` | 401, `not_found`, `image_set_mismatch` (409: reload the list) |
| `setPrimaryProductImage` | POST | `{ productId, imageId }` | `{ images, productVersion }` | 401, `not_found` |
| `deleteProductImage` | POST | `{ productId, imageId }` | `{ images, productVersion }` (positions renumbered, next image becomes primary) | 401, `not_found`, `image_in_use` (409) |

### `ListProductsInput`

`search` (words, all must appear case-insensitively in SKU, title, original title or keywords; `%` and `_` are literal; max 200 chars, 8 words), `statuses` (`UNLISTED|LISTED|SOLD`)[], `categories` string[], `conditions` string[], `reviewStatuses` (`draft|needs_review|approved`)[], `archived` (`exclude` default | `only` | `include`), `sort` (`created` default | `updated` | `sku` | `title` | `price` | `stock`), `direction` (`desc` default | `asc`), `page` (1-based), `pageSize` (default 25, max 100). `sku` sorts naturally (`P-2` before `P-10`); `title` sorts by `coalesce(title, originalTitle)` ignoring case; `price` puts products without a price last in both directions; `stock` is available units. The order is total (sort key, then id), so pages never repeat or skip a row.

### `ProductListDto`

`{ items: ProductListItemDto[], total, page, pageSize, pageCount }`. `ProductListItemDto` = `ProductDto` without `description` and `attributes`, plus `primaryImageId: string|null` and `imageCount`. A thumbnail is `GET /api/images/<primaryImageId>/thumb-320`.

### `ProductDto`

`id, sku, originalTitle, title|null, description|null, keywords[], category|null, condition|null, attributes (object), cost: Money|null, defaultPrice: Money|null, currency, location|null, onHand, reserved, available, status, reviewStatus, archivedAt|null, version, createdAt, updatedAt`. `title` is the edited/approved title; `originalTitle` is what the user or Telegram first supplied.

### `CreateProductInput`

`originalTitle` (required, 1-200 after trimming), optional: `sku` (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`; generated when absent), `title` (200), `description` (10 000), `keywords` (up to 50 x 60, de-duplicated), `category` (100), `condition` (60), `location` (100), `attributes` (object, at most 50 keys, 16 KiB, only strings, booleans, SAFE INTEGERS, null, arrays and objects: no floats, so write `"12.5"` as a string), `cost` and `defaultPrice` (Money), `currency` (ISO; defaults to the prices' currency, then the workspace default; with none of them `currency_required`), `initialStock` (integer 0 to 1 000 000; enters the inventory ledger as an `initial_stock` movement, so `onHand` equals it). Blank text becomes `null`. Status is always UNLISTED and review status `draft`; neither stock nor status can be set directly. Any other key is refused.

SKUs are `P-<n>` from a per-workspace counter (`settings` row `product.sku_sequence`, one atomic upsert, rolled back with a failed create); a hand-typed `P-5` is skipped by the counter.

### `updateProduct`

`patch` holds any of `originalTitle, title, description, keywords, category, condition, attributes, cost, defaultPrice, currency, location` (nullable ones accept `null` or blank to clear); at least one key; no other key. Result:

- `{ ok: true, unchanged: false, product, changedFields: string[], editImpact: { kind: 'material'|'non_material'|'state_only'|'none', invalidatesApproval } }`: the version moved by one. A `material` edit (title, description, keywords, category, condition, attributes, price, currency) is what invalidates an approved listing revision once approvals exist (M-series): show the warning from `editImpact`.
- `{ ok: true, unchanged: true, product, ... }`: nothing differed, nothing was written (no version, no audit event).
- `{ ok: false, code: 'version_conflict', latest: ProductDto }`: someone else changed the product (or an image) since `expectedVersion`; nothing was written. Show the difference and let the user retry on `latest.version`. The collections throw `ProductConflictError` (with `latest`) for this so TanStack DB rolls the optimistic edit back.
- Changing `currency` requires `cost` and `defaultPrice` in the same patch (each given in the new currency or `null`), otherwise `currency_mismatch`: amounts are never reinterpreted.

### `ProductAuditDto`

`{ items, total, page, pageSize, pageCount }`; item `{ id, occurredAt, actor: { type: 'user'|'system'|'worker', userId|null, name|null }, action, change, correlationId|null }`. Actions: `product.create` (change: the created values, `initialStock`), `product.update` (change: `{ fields: { <field>: { from, to } }, versionFrom, versionTo, editKind, invalidatesApproval }`, money as `{minor,currency}`), `product.image.add | .delete | .reorder | .set_primary` (image ids, sizes, hashes, never storage keys or paths). Credential-looking keys are masked and the log cannot be edited or deleted. One event per write, committed in the same transaction as the change.

### `ProductImageDto`

`{ id, productId, position, isPrimary, kind: 'image'|'video', mime, bytes, sha256, state: 'processing'|'ready'|'derivatives_failed', variants: [{ variant, width, height, bytes, mime }], urls: { original, 'thumb-320'?, 'web-1600'? }, createdAt }`. `derivatives_failed` means the original is stored but thumbnails could not be made: show `urls.original` and a notice (the variants are absent from `urls`). The first PHOTO of a product is primary (a video is never primary: `video_not_primary`, 422); order and primary changes bump the product version. A `video` (task C09) has `variants: []` and only `urls.original`, is `ready` as soon as the original is stored (never `processing`), is shown as a video tile (icon, no thumbnail) and played with a native `<video controls preload="metadata">` on `urls.original`; photos and videos together are limited to 24 per product.

## AI suggestion review (task C05, `apps/web/src/server/suggestions.ts`)

Reads `ai_generations` rows (C04 writes them; nothing here calls an AI provider or creates a generation). Same rules as above (requireAuth, requireWorkspace, strict inputs, stable error codes). `raw_response` is never sent; usage and cost are display-safe numbers; a free-text `error` becomes a code only when it is snake_case (`provider_timeout`), else null.

| Function | Method | Input | Output | Errors |
|---|---|---|---|---|
| `getProductSuggestion` | GET | `{ productId }` | `SuggestionPanelDto`: `ai` (`enabled`, `reason` enabled/disabled/not_configured), `productVersion`, `suggestion` (newest readable, not dismissed: provenance, usage, cost, per-field `status/current/suggested/after/added/changed/unknown/changedSince/note`, `defects`, `verificationItems`, `appliedFields`), `attempt` (a newer pending or failed/unreadable generation), `dismissedAt`, `requestedAt`, `regenerate` (`allowed`, `reason`, `lastCost`) | 401, `not_found` |
| `applySuggestionFields` | POST | `{ productId, generationId, expectedVersion, fields[1..6], confirmStale? }` | `{ ok: true, unchanged, product, appliedFields, skippedFields, replacedStale, editImpact }` or `{ ok: false, code: 'version_conflict' \| 'stale_fields', latest, fields? }` | 401, `not_found`, `suggestion_unavailable` (409), `field_not_suggested` (422) |
| `dismissSuggestion` | POST | `{ productId, generationId }` | `{ ok: true, alreadyDismissed }` | 401, `not_found`, `suggestion_unavailable` |
| `requestSuggestionRegeneration` | POST | `{ productId }` | `{ ok: true, reason, requestedAt }` or `{ ok: false, reason }` | 401, `not_found` |
| `withdrawSuggestionRegeneration` | POST | `{ productId }` | `{ ok: true, withdrawn }` (withdraws an open request; harmless when none) | 401, `not_found` |

- Payload (`ai_generations.validated_suggestions`, written by C04): optional `title`, `description`, `category`, `condition`, `keywords[]`, `attributes{}` (string, boolean, safe integer or null = unknown), `defects[]`, `verificationItems[]`, `uncertainty{ <field>: note }`. `suggestionPayloadSchema` (`packages/db/src/ai-suggestions.ts`) is the strict shape C04 must produce; the READER (`parseSuggestionPayload(value, schema_version)`) is lenient per field: a blank, over-length, float, over-count or `constructor`/`prototype` attribute value drops only that field (shown as unknown), unknown keys are ignored, lists are de-duplicated. Only a non-object payload or an unsupported `schema_version` (supported: 1) makes the whole result unreadable (shown as failed; none of it used). `raw_response` is never selected.
- Field statuses (`packages/domain/src/suggestions.ts`): `unavailable` (not suggested, shown as unknown), `same`, `adds` (empty field or additive keywords/attributes), `replaces`, `stale`. Keywords and attributes are ADDITIVE: apply keeps every existing entry; null (unknown) attributes and prototype-reaching names are never written. `replaces` is confirmed in the UI only; `stale` is enforced by the server.
- Only the NEWEST SUCCEEDED generation is reviewable and applicable. Dismissing it shows `suggestion: null` with `dismissedAt` (an older undismissed suggestion does not come back); an older generation is `suggestion_unavailable`. A newer pending or failed attempt does not supersede it. The overview reads the newest 20 generations of a product.
- Stale-field rule: a field is `stale` when a `product.update` audit event touched it after the generation's `created_at` and did not come from applying that same generation (matched by correlation id). Applying a stale field needs it in `confirmStale`, else `{ ok: false, code: 'stale_fields' }` and nothing is written. FAIL CLOSED: if `products.version` is not explained by the audited chain (1 + the version steps of every `product.update` + one per image event), EVERY field counts as edited-since. Timestamps: `created_at` is read with millisecond precision, audit events have microseconds, so truncation can only make an edit count too early (extra flag), never be missed; an event at exactly the generation instant is not after it. A base snapshot stored by C04 (issue #33) would replace this inference.
- Apply is ONE transaction (generation and product rows locked): version check (`version_conflict` returns `latest`), `updateProduct` with `source: 'ai'` and the user as actor (audit `product.update` holds each field's before and after), plus audit `product.ai.apply` with only `generationId`, `fields` and `replacedStale`. Apply and dismiss stay possible when AI is switched off; only a new request is refused.
- Dismiss, applied, requested and withdrawn state live in the audit log (`product.ai.dismiss`, `product.ai.apply`, `product.ai.regenerate_requested`, `product.ai.regenerate_withdrawn`), not in a column.
- Failure reasons: only the codes in `AI_FAILURE_CODES` (`suggestion-schemas.ts`) reach the browser; anything else is a generic "The request failed."
- AI switch: setting `ai.enabled` = `{ "enabled": true|false }`. No row or an unreadable one = `not_configured` (off). There is no settings screen yet.
- Regeneration (`decideRegeneration`): refused when AI is off, a generation is pending, a request is already open, or (interim, until C04 has `input_hash`) the photos and title are unchanged since the newest successful suggestion (the saved result is reused at no cost); allowed when none exists, the last failed, the owner dismissed it, or photos (add, delete, reorder, primary) or the title changed. Allowed = ONE audit event `product.ai.regenerate_requested` (no generation row, no provider call). Until C04 exists NOTHING consumes it: the UI says "Recorded. Nothing will run until AI generation is switched on." and offers "Withdraw request" (`product.ai.regenerate_withdrawn`). C04 reads it: a request newer than the newest `ai_generations` row and not withdrawn means wanted. `lastCost` is the newest recorded cost, a hint only.
- UI: the product page tab "AI suggestions" (badge with the count of fields to review). Arrow keys activate tabs (automatic); the details form keeps its draft because tab panels stay mounted, and the comparison uses SAVED values only. While the suggestion is refetched for a new product version the panel is read-only (`aria-busy`); the owner's ticks survive except for fields whose status changed; an open confirm dialog stays open.

## Raw HTTP routes

| Route | Purpose |
|---|---|
| `POST /api/products/<productId>/images` | Upload. PHOTO: `multipart/form-data`, ONE file in the field `file`. VIDEO (task C09): the RAW body is the file, with `Content-Type` `video/mp4`, `video/quicktime`, `video/webm` or `application/octet-stream`; it is streamed to storage, capped by `MEDIA_VIDEO_MAX_MB` (default 200 MiB, at most 1024), the type is decided from the container bytes (mp4, mov, webm), and the errors are `video_empty` 400, `video_too_large` 413 (also from a declared `Content-Length` before any byte is read), `video_unsupported_type` 415; its own one-slot limiter (a second video is 503 `busy`; photos are unaffected), a 60 s idle timeout and an overall deadline (5 to 30 minutes), both 408 `video_timeout`; same `too_many_images`; the 201 body is the same. Photos: ONE file in the field `file`, same-origin (the `Origin` header must equal `BETTER_AUTH_URL`; browsers send it for form posts). `201 { image: ProductImageDto, productVersion }`. The client file name and declared type are ignored: the bytes decide (JPEG, PNG, WebP only; at most 20 MiB, 12 000 px a side, 12.5 million pixels on this path). Errors, as `{ "error": code }`: 401 `unauthenticated`, 403 `forbidden_origin`, 404 `not_found`, 400 `image_empty`, 413 `image_too_large`, 415 `image_unsupported_type` (SVG, GIF, HTML, animated WebP, wrong content type), 422 `image_dimensions_too_large` / `image_truncated` / `image_corrupt`, 409 `too_many_images` (24 per product), 503 `busy` (3 uploads are already in flight in this process, decided before the body is read; retry), 500 `internal_error`. After a successful upload refetch the images collection and use `productVersion` for the editor. |
| `GET /api/images/<imageId>/<variant>` | `variant` is `original`, `thumb-320` or `web-1600`. Cookie-authenticated, workspace-scoped; unknown, malformed or other-workspace ids are the same `404 { error: 'not_found' }`. Headers: `Content-Type` from the stored type, `nosniff`, `Content-Disposition: inline` (or, with `?download=1`, `attachment; filename="yyyy-MM-dd-HHmmss-<product-slug>[-n].<ext>"`: upload time in UTC, current title else original title else SKU, ASCII, collisions in one second get `-2`, `-3`; computed server-side, not in `ProductImageDto`; the gallery's Download link uses it on the `original` url), `Cache-Control: private, max-age=0, must-revalidate`, a strict CSP, `ETag` = the file's sha256 (send `If-None-Match` for a 304). A VIDEO (task C09) is served only as `original` (other variants 404) with `Accept-Ranges: bytes` and one `Range` honoured (206 with `Content-Range`, each answer at most 8 MiB; 416 with `Content-Range: bytes */<size>` for an unsatisfiable or multiple range); photos have no range support. The original keeps its EXIF (it is private to the signed-in owner); derivatives have none. |

## Canonical write path

The product editor (`ProductEditor`) saves with the `updateProduct` server function directly, with `expectedVersion` and the changed fields as `patch`, and handles `{ ok: false, code: 'version_conflict' }` itself (merge/copy-and-reapply). The collection `onUpdate` path (optimistic, rolls back by throwing `ProductConflictError`) exists for field-level apply in C05 (per-field apply of AI suggestions) and for inline edits in the table; do not use both for the same edit. Creating a product and uploading images are plain calls.

## Deferred rows of `docs/product-design.md` section 6 (offline and stale)

- "Disconnected browser: stale indicator; no offline operational writes": the data layer refuses nothing offline by itself (writes fail and roll back); the stale/reconnect indicator is UI work in the frontend phase of I05, and the global 401 handler is `createAppQueryClient`.
- "Product edited after approval: approval invalidated; show changed fields": the server reports `editImpact` and the changed fields now; actual invalidation and the display of approved vs changed fields belong to M-series (listing revisions) and C05 (review UI).
- "AI unavailable/invalid" and "Album partially uploaded": C03 to C05 (no AI or Telegram data exists yet). "Two sales for one unit", "Marketplace rejects", "API timeout after write", "Restored database": S02, M05, OPS01 and the recovery tasks.

## Collections (`apps/web/src/collections.ts`)

`createProductSession({ api, onUnauthenticated })` builds a QueryClient and memoised collections for ONE signed-in session: `list(params)` (the page the server returned for those params; total via `listTotals(queryClient, params)`), `detail(id)`, `images(id)`, `audit(id, page, pageSize)`, and `dispose()` and `size()` (the session keeps ONE list collection: asking for new list params cleans up the previous one; at most 5 detail, 5 images and 3 audit collections; call `dispose()` on sign-out and from `onUnauthenticated`; creates nothing at import time). `api` is the set of server functions above. Optimistic updates: `collection.update(...)` shows at once; the `onUpdate` handler calls the version-checked function and, on any failure (conflict, validation, network), throws so TanStack DB rolls the state back; on success it refetches and invalidates `['products']`. Images: `update(id, d => { d.isPrimary = true })` sets the primary image; one batch `update([...ids], drafts => drafts.forEach((d, i) => d.position = i))` reorders; `delete(id)` removes the row. `createAppQueryClient(onUnauthenticated)` reports a 401 (message `unauthenticated`) from any query or mutation once. Creating a product and uploading are plain calls (not collection inserts); refetch afterwards.

## Settings and operations (task OPS02)

Server functions in `apps/web/src/server/operations.ts` (cores in `operations.core.ts`, tested on real PostgreSQL in `test/operations.core.test.ts`; DTOs in `operations-dto.ts`, input schema in `operations-schemas.ts`; reads in `packages/db/src/operations-status.ts`). Each lists `requireAuth` and `requireWorkspace`; the workspace is `context.workspace`. Screen: `/settings` (`components/screens/settings-view.tsx`), banner: `components/app/attention-banner.tsx`, shown by the signed-in layout on every screen (health polled once a minute by `useHealth`).

- `getHealth()` -> `HealthDto`: `worker` (`ok` | `stale` | `none`; stale after 3 minutes without a heartbeat, database clock), `telegram` (`not_configured` | `running` | `backoff` | `conflict` | `unauthorized` | `stopped` | `stale`; counters and the allowlist COUNT only), `backup` (`not_reported` | `ok` | `old` | `failed`), `recovery`, and `reasons` (the banner's list).
- `getOperationsStatus()` -> `OperationsStatusDto` = health plus `notifications` (`enabled`, `chatIdMasked` like `•••789`, never the id), `ai` (`state` not_configured | disabled | enabled, `providerConfigured: false`, counts, `costs` per currency from `ai_generations.cost_micros`), `storage` (counts and bytes from `product_images` and the `variants` sizes, no filesystem walk) and `jobs` (last finished, queued and failed from `job_records`).
- `saveNotificationSettings({ enabled, chatId? })`: validates `^-?\d{1,20}$` (`chat_id_invalid`), enabling needs a stored or new id (`chat_id_required`), upserts `notifications.telegram`, writes ONE audit event `settings.notifications.update` (`change` holds `enabled`, `chatIdChanged`, `chatIdSet`; never the id) and answers the masked id. An absent or blank `chatId` keeps the stored one; disabling keeps it too. Last write wins (single owner, no version check).
- Banner reasons: `recovery_mode` (setting `recovery.mode` `{active:true}`, reserved for the recovery task H03; nothing writes it yet), `worker_stale`, `telegram_unauthorized`, `telegram_conflict`, `backup_failed`, `backup_old` (more than 48 hours). A never-reported backup, a worker that has never beaten and a stale Telegram status are shown on the Settings screen but do not raise the banner.
- Not built: changing the password (Better Auth's `/change-password` route is deliberately disabled over HTTP, `DISABLED_AUTH_PATHS`; a server-side `auth.api` wrapper would need its own rate limit), editing the Telegram allowlist or token (worker environment only), an AI provider, key or budget (C04), a verification message before enabling notifications (docs/notifications.md trust note), triggering a backup or a restore from the UI (host scripts only), a real recovery mode (H03: external writes off, reconcile, resume).

## Not built here (and why)

- Approving a revision and the invalidation of approvals: approval is bound to `listing_revisions`, which belong to a listing on a marketplace account (M-series). I05 gives the rule's inputs: `updateProduct` classifies every edit with the domain's `classifyEdit` and reports `editImpact`; nothing is approved or invalidated yet. `review_status` cannot be set from the UI yet (filtering by it works).
- Stock adjustment UI/function (a `manual_adjustment` ledger movement), archive/unarchive, saved views (R23), retrying a failed derivation, S3 storage, range requests for photos (videos support one bounded Range, task C09).
- Workspace settings (default currency, SKU prefix, time zone): the workspace has no default currency until settings exist, so the create form must ask for one.

## Frontend phase notes (gaps found while building the screens; no server behaviour changed)

- Photo `alt` text is not in `ProductImageDto`. The gallery writes alt text from the product title and the photo position.
- READINESS RULE (single definition, task C03): an image is `ready` ONLY when `upload_state = 'uploaded'` AND its `variants` hold at least one valid variant. `pending` (original stored, derivatives not made yet, the Telegram path) and `uploaded` without variants are `processing`: the gallery shows a plain "Processing" state, no thumbnail and no `<img>`. `failed` is `derivatives_failed`. The web upload path inserts rows already `uploaded` with variants, so it is `ready` at once.
- `ProductImageDto.state === 'derivatives_failed'` has no retry call. The UI says so and shows the original.
- `listProducts` has no time-zone or currency conversion; the Products list shows each product in its own currency (one currency per product, so this is exact).
- `getWorkspaceInfo.defaultCurrency` is `null` for every workspace until settings exist, so the Add product form requires a currency choice.
- Audit actors of user changes carry `name: null` in the current data, so History shows "You" for the signed-in owner.
- `updateProduct` `editImpact` is shown before save as a preview (`previewEditImpact` in `src/lib/product-form.ts`, the same domain classifier), so the owner sees material edits before they happen.
