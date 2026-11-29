# Storage (task I03)

Code: `packages/storage` (`@marketplace/storage`). It imports neither `@marketplace/db` nor `better-auth`. Two entry points: the root `@marketplace/storage` (storage, keys, `inspectImage`, orphans, serving headers; no WebAssembly, no globals) and `@marketplace/storage/derive` (`deriveImage`; loads the codecs and defines `globalThis.ImageData` when missing). A test checks the root reaches neither. Decision A06: private filesystem storage first, an S3 adapter later (not built; the `Storage` interface in `src/types.ts` is the seam).

## What is built and what is not

| Part | State |
|---|---|
| `Storage` interface and the filesystem adapter (`FilesystemStorage`) | built, tested with real temp directories |
| Key scheme and validation (`keys.ts`) | built, tested |
| Atomic, immutable write with sha256 and size cap; idempotent `putIfAbsentVerified`; hard-link self-test `assertHardLinkSupport`; temp sweep; orphan listing and explicit, age-limited orphan deletion | built, tested |
| Image header inspection (`inspectImage`: type by magic bytes, dimensions, pixel limit, truncation, SVG rejection) | built, tested |
| Response header helper for the image route (`imageResponseHeaders`) | built, tested |
| Derivative generation (`deriveImage`: thumbnail and web variant, EXIF/GPS stripping, orientation applied) | built, tested on fixtures; memory limit open (below) |
| The authenticated image route and the web upload route (`apps/web`: `POST /api/products/<id>/images`, `GET /api/images/<id>/<variant>`), web-side derivation (mutex of 1, 12.5 MP cap) | built in I05 (`docs/ui-data-contract.md`); the Telegram path (download, worker derivation in a thread, tmp sweep schedule, report-only orphan listing) is built in C03, see *Media pipeline* below |
| S3 adapter | not built, optional later |

## S3 adapter notes (not built)

An S3 (or compatible) adapter must keep the same guarantees: `put` uses a conditional create (`If-None-Match: *`) so an existing key is never overwritten and a concurrent second writer gets `already_exists`; the sha256 is computed while streaming and sent as the checksum so the service rejects a corrupted upload; `get` needs `Range` support for the image route (partial responses) and `verifySha256` re-reads the object; `list` is a paginated list by prefix (`originals/`, `derivatives/`) returning size and last-modified for the orphan rules; the bucket is private (no public ACL, no website hosting), and the temp directory, sweep and hard-link check have no S3 equivalent (multipart uploads that never complete need a bucket lifecycle rule instead).

## Image processing library and licences (decision #85)

Sharp is NOT used: its prebuilt libvips packages are LGPL and the licence deny list refuses LGPL (owner decision #85: no allowlist). Derivatives use jSquash, WebAssembly builds of the Squoosh codecs, pinned exactly in `packages/storage`: `@jsquash/jpeg` 1.6.0, `@jsquash/png` 3.1.1, `@jsquash/webp` 1.5.0 (all Apache-2.0; `wasm-feature-detect` 1.10.1, Apache-2.0, comes with webp). No native binaries and no install scripts; the `.wasm` files ship inside the packages and are the same on arm64 and amd64. `@jsquash/resize` was tried and dropped (see memory); resizing is `boxResize` in `src/derive.ts` (area average, plain TypeScript). `scripts/license-inventory.py` now scans `packages/storage` as well as `apps/web` (web does not import storage until I05, so the codecs would otherwise escape the check); `pnpm licenses:inventory` reports 0 denied, and `bash scripts/check.sh` runs `pnpm licenses:check` (fails on a denied licence or a stale `docs/licenses.md`, writes nothing). The inventory sees only npm metadata. The licences of the code compiled into the `.wasm` files, read from each package's `codec/LICENSE.codec.md`: libjpeg-turbo/mozjpeg (IJG, BSD-3-Clause, zlib), libwebp (BSD-3-Clause), the Rust `png` crate (MIT/Apache-2.0). None is copyleft. The IJG and BSD terms require the copyright notices to be kept with distributed binaries: the packages carry them, and they stay in `node_modules` (not stripped) in the worker image.

## Derivatives (`deriveImage`, `src/derive.ts`)

Pure function: bytes in, variants out; it does not touch storage or the database (the worker, C03, will call it and `put` the results; no worker task exists yet).

- `inspectImage` runs FIRST with `DEFAULT_IMAGE_LIMITS` (the one limit set for uploads and derivation: 25 MiB, 12000 px a side, 24 million pixels), so type, size and pixel count are refused from the header before any decoder allocates. After decoding, the pixel count is checked again. Animated WebP (VP8X animation flag) is refused as `unsupported_type` by `inspectImage`, before decoding: one frame would otherwise stand for the whole file.
- JPEG, PNG and WebP only; the output type equals the input type. Variants: `thumb-320` and `web-1600` (longest edge, aspect kept, never upscaled; a smaller image gets both variants at its own size, still re-encoded). Quality: JPEG 82, WebP 80. Output is deterministic (non-SIMD WebP encoder, own resizer; tests compare two runs for JPEG, PNG and WebP) and each variant carries its sha256 and a `recipe`, for example `v1|@jsquash/jpeg@1.6.0|box|q82` (recipe version, codec package and version, resizer, quality or `lossless`). A codec upgrade changes the recipe, so stale derivatives can be found and regenerated. An encoder failure (including the WebP encoder returning nothing) is `ImageRejectedError('corrupt')`.
- Every variant is a full decode and re-encode, so EXIF, GPS, ICC profiles and comments are dropped (tests check the JPEG fixture's EXIF, GPS text and comment are absent in the output). JPEG EXIF orientation is applied to the pixels first (`@jsquash/jpeg` names its `preserveOrientation` option backwards: `true` applies the rotation; a test checks direction). PNG and WebP orientation or metadata chunks are not read, only dropped.
- Colour profiles: an embedded ICC profile is dropped WITHOUT converting the pixels to sRGB. Photos in a wide-gamut profile (for example Display P3 from a phone) look slightly less saturated in the derivative. Accepted: marketplaces and browsers assume sRGB for untagged images, and phone JPEGs are usually sRGB already. Originals keep their profile.
- Resizing (`boxResize`): area averaging, weighted by alpha, in plain TypeScript. It allocates only the output bitmap (the WebAssembly resizer needed about 30 extra bytes per source pixel), has no ringing, and is the right filter for shrinking; it is softer than Lanczos and is not meant for enlarging (never used to enlarge). Cost is one pass over the source pixels (a 24 MP input takes about one second in total with encoding, measured below).
- The caller must treat `ImageRejectedError` (reasons `unsupported_type`, `truncated`, `corrupt`, `dimensions_too_large`, ...) as a permanent failure, not a retry.
- Importing `@marketplace/storage/derive` defines a minimal `globalThis.ImageData` if Node has none (the codecs need it). The package root does not.
- Writing the results: use `putIfAbsentVerified(storage, key, bytes, sha256)` so a retried job is idempotent (an existing key with the same sha256 is success, a different one is `checksum_mismatch`).

### Memory (measured; the worker limit is now 768m, task C03)

Peak resident set size of one `deriveImage` call on a synthetic JPEG, in a fresh Node 26 process on arm64 macOS (`/usr/bin/time -l`; a Linux container may differ; re-measured after the fix pass). Loading the module alone costs about 96 MB.

| Input | Peak RSS |
|---|---|
| 1600x1200 (1.9 MP) | 180 MB |
| 4000x3000 (12 MP) | 329 MB |
| 6000x4000 (24 MP) | 491 MB |

Roughly 96 MB plus 16 to 19 bytes per input pixel (the decoder's WebAssembly memory is not returned). `@jsquash/resize` made it worse (12 MP: 682 MB) and was replaced. The worker service has `mem_limit: 256m` and also holds Graphile Worker and `pg`, so only inputs of about 4 MP or less fit today; a 12 MP phone photo does not. C03 raised the worker `mem_limit` to 768m (owner-approved default; `scripts/check-compose.sh` refuses a lower value) and re-measured INSIDE the worker-thread setup (below). Not re-measured on Linux in a container (H01).

C03 measurement (arm64 macOS, Node 26, `/usr/bin/time -l`, one `createThreadDeriver` call from a fresh process, JPEG inputs; the main process only loads the pool, the codecs and the bitmap live in the thread): 12 MP (4000x3000) 278 MB peak RSS, 24 MP (6000x4000) 377 MB; the process with only the pool module loaded is 97 MB. The thread is terminated after each derivation, so the WebAssembly heap is returned (a long-lived process never gave it back). Graphile Worker, `pg` and a 25 MiB download buffer come on top: downloads run on the serial queue `media:download` and derivations on `media:derive`, so at most ONE of each is in memory at a time whatever the worker concurrency (default 2, clamped to 4 in `config.ts`; the 768m budget assumes that).

**Per-format worst cases (fix pass M1; the first table above was a smooth image).** Noisy synthetic inputs through the thread deriver, whole-process peak RSS, arm64 macOS only (`/usr/bin/time -l`): 24 MP (6000x4000) baseline JPEG 416 MB, progressive JPEG 509 MB, lossless WebP 477 MB; 12000x2000 (24 MP) progressive JPEG 485 MB, lossless WebP 454 MB; 12 MP (4000x3000) progressive JPEG 352 MB, interlaced PNG 336 MB, lossless WebP 338 MB. 24 MP interlaced and plain PNG samples were above the 25 MiB upload cap at the encoder settings used (deflate level 1, noisy data), so they were not measured at 24 MP; the 12 MP interlaced PNG is the largest measured. Progressive JPEG, interlaced PNG (Adam7) and lossless WebP (VP8L, also inside VP8X) decode with much more memory per pixel, so `inspectImage` limits them to `maxPixelsHeavy` = 16 MP (`DEFAULT_IMAGE_LIMITS`), read from the header (JPEG SOF2, PNG IHDR interlace byte, WebP VP8L chunk) and refused as `dimensions_too_large` before anything is stored or decoded. At that cap the peaks are 399 MiB (progressive JPEG 4000x4000), 385 (interlaced PNG), 378 (lossless WebP), and 398 for a 24 MP baseline JPEG: `test/media-memory.test.ts` measures these in a child process and asserts less than 640 MiB (768 minus about 128 for the rest of the worker). Honest limits: uncapped 24 MP progressive JPEG would still have fitted (509 MB) but with under 25% margin once Graphile, pg and a download buffer are added, hence the cap; macOS only, not measured in a Linux container (H01); the numbers move with image content.

## Layout and ownership

One root, `STORAGE_ROOT` (default `/data/storage` in Docker), on ONE filesystem:

```
<root>/originals/<workspaceId>/<productId>/<imageId>.<ext>
<root>/derivatives/<workspaceId>/<productId>/<imageId>/<variant>.<ext>
<root>/tmp/<uuid>.part        temp files only
```

The compose volume `app_storage` is mounted at `/data/storage` on web AND worker (same volume, read-write; the root filesystem of both stays read-only). Both run as the `node` user; both Dockerfile targets create `/data/storage` owned by `node` so a fresh volume inherits that. Files are created 0600, directories 0700. The proxy and Postgres never mount it. Web writes originals (upload), the worker writes derivatives and reads originals (C03). Host dev: set `STORAGE_ROOT` to an absolute directory outside the repository (nothing reads it yet).

Hard links are required: finalising a write links the temp file into place. Named Docker volumes and local disks (APFS, ext4, xfs) support them; some bind mounts and network filesystems (NFS, SMB, some Docker Desktop file sharing setups) do not. Call `assertHardLinkSupport(STORAGE_ROOT)` at process start (web and worker, when they start using storage in I05/C03); it links a file inside `tmp/` and removes both names, and fails with `io_error` otherwise. `tmp/` must be inside the root, on the same filesystem, never a separate mount.

## Keys

- `imageId` is a random UUID chosen with `crypto.randomUUID()` before the write; the key is therefore not guessable. Workspace and product ids are UUIDs too.
- A key is immutable: it is stored in `product_images.storage_key` (database trigger forbids changing it) and `put` never overwrites. A replaced or edited image gets a new image id and key.
- `validateKey` accepts only `originals/...` or `derivatives/...` with segments `[A-Za-z0-9][A-Za-z0-9._-]*`: no `..`, `.`, empty segments, leading dots, backslashes, null bytes, absolute paths, or `tmp/`. Keys are never built from client input; ids come from database rows.
- Symlinks. Every call walks the key's directories one level at a time with `lstat` and refuses a symlinked directory (`escape_attempt`) before creating or opening anything through it. The file itself is opened with `O_NOFOLLOW` and checked on the open descriptor (`fstat`, regular file), and `get` streams from that descriptor, so a leaf swapped to a symlink after the check is refused (`not_found`, tested). `list` and `stat` use `lstat` and skip symlinks; `put` links with `link()`, which does not follow an existing final name, and creates temp files with `O_EXCL`.
- Residual race (accepted): a DIRECTORY swapped for a symlink between the `lstat` walk and the `open`/`link` that follows could redirect that one call outside the root. Doing that requires running code as the `node` user with write access to the volume, that is, code execution in web or worker (or another container mounting the volume), which is already the same trust boundary as the storage itself. Fully closing it needs `openat`-style directory descriptors, which Node does not expose.
- Error messages carry a code (`invalid_key`, `already_exists`, `not_found`, `too_large`, `checksum_mismatch`, `escape_attempt`, `io_error`), never file contents or absolute paths.

## Atomic write

`put(key, body, { maxBytes, expectedSha256? })`: write to `tmp/<uuid>.part` (mode 0600, exclusive create) on the same filesystem, hashing and counting while streaming and aborting past `maxBytes`; compare the optional expected checksum; `fsync` the file; `link()` it to the final name (fails with `EEXIST` instead of replacing, so an existing key is never overwritten, and a reader never sees a partial file); unlink the temp name; `fsync` the directory. Any failure removes the temp file. A crash (process killed) leaves only a `.part` file in `tmp/`, never a partial final file. `get(key, { verifySha256 })` re-hashes the file first (from the same open descriptor) and fails with `checksum_mismatch` on corruption; use it for backup verification and for the first read of an image, not on every request. The returned stream owns the descriptor: read it to the end or call `destroy()`. Two concurrent `put`s of one key: exactly one succeeds, the other gets `already_exists`, no temp file is left and the stored bytes are one input intact (tested).

The order for an upload is: write the file, then insert the `product_images` row in a transaction (`upload_state` moves on from there). A crash between the two leaves an orphan FILE, never a row pointing at nothing. If the row insert fails after a successful write, delete that one key (it was just created by this request).

## Authorisation contract

Storage is never served directly: no static mount, no directory listing, Caddy has no route to it. A file is served only by an authenticated server route (I05) that:

1. runs behind `requireAuth` (the route file must be added to the allowlist in `apps/web/test/server-fn-guard.test.ts` with review) and checks the caller's workspace membership;
2. looks up `product_images` by the id in the URL AND the caller's `workspace_id`; no row means 404 (the same answer as for another workspace's row);
3. reads `storage_key`, `mime`, `bytes`, `sha256` from the ROW only, never a key or path from the request;
4. streams `storage.get(key)` and sets the headers from `imageResponseHeaders(row)`: `Content-Type` from the stored mime, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline` (no client file name is ever echoed; with `?download=1` it is `attachment; filename="yyyy-MM-dd-HHmmss-<product-slug>[-n].<ext>"`, see *Download names* below), `Cache-Control: private`, a strict `Content-Security-Policy`, `ETag` from sha256. The helper returns null for any mime outside jpeg/png/webp (so SVG is never served); the route answers 404 then.

The route exists since I05 (`apps/web/src/routes/api.images.$id.$variant.ts`, logic in `src/server/images.core.ts`); it also requires the derivative key to lie under the image's own prefix.

Web upload (I05): same limits as above except `maxPixels` is 12.5 million on the web path and `maxBytes` is 20 MiB (the web container has 768m; a 12.2 MP JPEG measured 342 MB peak, see AGENTS.md *Product data layer*); the upload route admits 3 uploads in flight and answers 503 `busy` before reading a body; the file is written before the row, and when derivation fails the original and row are kept with `upload_state = 'failed'`.

## Uploads and image processing rules (for I05 and C03)

- Validate with `inspectImage(bytes, limits, declaredExt?)` before storing: type from magic bytes (JPEG, PNG, WebP only; SVG, GIF, HTML and animated WebP refused), complete file, `maxBytes` 25 MiB, 12000 px per side, 24 million pixels (`DEFAULT_IMAGE_LIMITS`, the same set `deriveImage` uses, so nothing is accepted on upload that cannot be processed). The stored `mime` and `ext` come from the detected type.
- Accepted strictness: the JPEG EOI or PNG IEND marker must be the last bytes of the file (only zero padding after a JPEG EOI is tolerated). Files with trailing data (some cameras and editors append a second image or vendor data) are refused as `truncated`; re-saving the photo fixes it. Revisit if real uploads hit this.
- Originals are stored unchanged (privately, EXIF kept). Derivatives must be re-encoded with metadata dropped (no EXIF, GPS or ICC; `deriveImage` does this); derivative keys use `derivativeKey` with the variant name (`thumb-320`, `web-1600`). Each derivative is one element of `product_images.variants` (jsonb array). Shape (Zod schema `imageVariantsSchema` in `packages/db/src/image-variants.ts`, built in I05; an invalid stored value is treated as no variants):

  ```json
  { "variant": "thumb-320", "key": "derivatives/<ws>/<product>/<imageId>/thumb-320.jpg", "mime": "image/jpeg",
    "width": 320, "height": 213, "bytes": 7801, "sha256": "<64 hex>", "recipe": "v1|@jsquash/jpeg@1.6.0|box|q82" }
  ```

  `bytes` here is the size in bytes (as in `product_images.bytes`), not the content; the other fields come from `DerivedVariant` and the key from `derivativeKey`.
- Duplicate-image policy: duplicates are ALLOWED. There is no unique `(product_id, sha256)` and none is added (no migration). A seller can legitimately attach the same photo twice (for example a front view reused as a detail), and Telegram retries are deduplicated by update and message ids (`telegram_files`, C03), not by hash. The sha256 is still stored for integrity and for a later, non-blocking "possible duplicate" hint in the UI. Revisit if C03 shows retries slipping through.

## Cleanup and retention

- Originals are NEVER deleted automatically. Products are archived, never deleted, and images follow them. Removing an image from a product is a user action that deletes the row's file only after the row is gone and only on explicit request; there is no scheduled deletion of originals or derivatives.
- Temp files: `FilesystemStorage.sweepTmp(maxAgeMs)` removes `tmp/*.part` older than the limit. Since C03 the worker runs it every 6 hours with a 1 hour age limit (task `storage.sweep_tmp`, a self-rescheduling application schedule, see `docs/worker.md`).
- Orphans: `storage.list()` returns `{ key, bytes, mtimeMs }` for every stored object; `findOrphans(entries, knownKeys)` is pure and reports only; `knownKeys` must contain every `storage_key` AND every derivative key from `variants`. `deleteOrphans(storage, orphans, knownKeys, { olderThanMs })` deletes only on explicit call; `olderThanMs` is required and positive (no default), and a file whose CURRENT modification time (fresh `stat`, not the listing) is younger is kept, because an upload writes its file before its row. Each key is also re-checked against `knownKeys`. Recommended age: 24 hours. Never run it on a restored, not yet reconciled volume. Since C03 the task `storage.report_orphans` (payload `{ olderThanMs }`, required, at least one hour) runs the REPORT for you: it logs counts and bytes only and deletes nothing; it is not scheduled, enqueue it by hand; it runs at most once per hour (a second run in that hour logs `skipped`; accepted residual: enqueues are cheap no-ops). Deletion stays an explicit `deleteOrphans` call by a person.
- Derivatives are reproducible from originals; originals are not reproducible and are the data to protect.

## Backups (I06)

The `app_storage` volume must be in the Restic backup together with the database dump.

- Order: dump the database FIRST, then back up the volume. Files are written before their rows, so every row in the dump then has its file in the volume snapshot; the reverse order can capture rows whose files are missing. Extra files in the snapshot are orphans and harmless.
- Exclude `tmp/` (temp files only). Include `originals/` and `derivatives/` (derivatives can be regenerated, but restoring them is faster).
- Files are 0600 and directories 0700, owned by uid 1000 (`node`). The backup container must run as that uid or have read access some other way; verify in I06 (the current restic skeleton has not read this volume).
- Restore together: restore the database dump and the volume snapshot from the SAME backup run, never one without the other. Then: run the orphan listing (report only), `stat` every `storage_key` and derivative key from the rows (and `get(..., { verifySha256 })` for a sample or all) and fix or report missing files before turning the worker and any marketplace sync back on.

Status (I06): the volume is in the local Restic backup (`scripts/backup.sh`, tmp/ excluded, read by uid 1000 in a `cap_drop: ALL` container) and one synthetic restore drill passed (storage reconcile, orphans reported only); see `docs/backup.md`. Nothing in this task is verified on Linux or Intel (H01).

## Ownership of `variants` and `upload_state` (decision, I05 fix pass)

`product_images.variants` and `upload_state` are written by exactly two parties: the web upload path (I05) and the derivative worker (C03). Both use `storeDerivatives` / `deriveAndStore` (`@marketplace/storage/derive`, storage is a parameter) to write the files and `setImageDerivatives` (`packages/db`, no version bump, no audit: derivatives are not content) to record them; an upload may insert the row as `pending` with no variants first. `packages/db` owns the value shape (`imageVariantsSchema`, validated on every write; an invalid stored value reads as no variants) because the domain package may not depend on Zod and storage must not import the database. `upload_state = 'failed'` means derivation failed (original kept).

## Accepted risk: image cache headers

### Download names (task C08)

`GET /api/images/<id>/<variant>?download=1` (exactly `1`; anything else is inline) changes only the browser's save name. The name is computed per request from the row and its product, never stored, and no file or key is renamed (keys stay random and immutable). Rules (pure helpers in `@marketplace/domain`, `download-name.ts`):

- Date and time: the image row's `created_at` (upload time) in UTC, `yyyy-MM-dd-HHmmss`.
- Slug: the product's current `title`, else `original_title`, else SKU (the first that leaves something after sanitising), else `product`. ASCII only: accents folded (NFKD), everything else non-alphanumeric (quotes, CR/LF, slashes, dots, non-Latin scripts, emoji) becomes one hyphen, lower case, at most 60 characters. Because the slug is ASCII there is no RFC 6266 `filename*`; `attachmentDisposition` throws on any name outside `[A-Za-z0-9._-]`.
- Extension from the served file's mime (`jpg`, `png`, `webp`); the original keeps its type, a derivative its own.
- Collisions: images of one product whose `created_at` falls in the same UTC second are numbered by `created_at`, then id: the first has no suffix, then `-2`, `-3` before the extension. The number can change if an image is deleted or the product renamed (the name is a save-dialog hint only).

Images are served with `Cache-Control: private, max-age=0, must-revalidate` (from `imageResponseHeaders`). `private` keeps shared caches out, but the browser may keep the bytes after sign-out on a shared machine. Accepted for a single-owner tool; revisit (`no-store`) if the app is ever used on shared devices.

## Media pipeline (task C03)

Code: `apps/worker/src/tasks/media-download.ts`, `media-derive.ts`, `storage-sweep.ts`, `apps/worker/src/media/` (derivation thread), `apps/worker/src/telegram/` (client interface and fake), `packages/db/src/telegram-media.ts` (the transaction and queries). Tasks are listed in `docs/worker.md`.

**Flow.** C02 finalises a submission into a product and, through its default `onFilesPending` hook, enqueues `media.download_file` `{ workspaceId, fileRowId }` for each `telegram_files` row. The handler checks the late-arrival rule (below), downloads through the `TelegramFileClient` interface (size cap before AND while streaming, 25 MiB), runs `inspectImage` (magic bytes, completeness, pixel limit, so SVG, GIF, animated WebP, bombs and wrong types are refused for good before anything is stored), writes the original with `putIfAbsentVerified`, and then ONE transaction inserts the `product_images` row (`pending`), links and acknowledges the file row (`download_state = downloaded`), bumps the product version, audits (actor `worker`, source `telegram`) and enqueues `media.derive_image` (jobKey = the image id, named queue `media:derive`). `media.derive_image` derives `thumb-320` and `web-1600` in a worker thread and sets `upload_state` `uploaded` (with variants) or `failed` (original kept).

**Decision: file first, row second, with a deterministic image id.** The earlier recommendation (row first, `pending`) cannot be built: `product_images` needs `sha256` and `bytes` (NOT NULL, checked) and the storage columns are immutable, so no row can exist before the bytes do. Instead the image id is `uuidV5('telegram_file:<telegram_files.id>')` (`imageIdForTelegramFile`), so the key is a pure function of the file row: a retry, a duplicate delivery or a concurrent run writes the SAME key and `putIfAbsentVerified` turns the second write into a hash-verified no-op. A crash after the file and before the transaction leaves a file the retry adopts, never a second original; a row never exists without its file; and "downloaded" is only ever written in the same transaction that creates the row. The id is not guessable (the file row id is a random v4 UUID that is never exposed), so keys stay unguessable. A file that is never adopted (its job failed for good, for example the late-arrival refusal after the download) stays on disk until the report-only orphan listing shows it.

**Readiness.** An image is ready (gallery, listings, serving of derivatives) exactly when `upload_state = 'uploaded'` AND `variants` is non-empty (`ProductImageDto.state` is `ready` only then; see `docs/ui-data-contract.md`); `pending` = processing (DTO `processing`); `failed` = derivatives failed, the original is kept and served. No separate state is needed.

**Derivation runs off the event loop.** `createThreadDeriver` (`apps/worker/src/media/derive-pool.ts`) starts one `worker_threads` Worker per call (`derive-thread.ts`, built as `dist/derive-thread.js` next to the entry), terminates it afterwards (WebAssembly memory freed), caps its V8 heap (`resourceLimits`), times out after 120 s and honours the job abort signal. Calls are serialised in-process (a promise chain) AND by the Graphile named queue `media:derive`: concurrency 1. A test measures the worst gap between two 10 ms timer ticks during a 12 MP derivation (about 11 ms in the thread against about 330 ms on the main thread). A thread crash, out-of-memory or timeout is a retryable failure; the last attempt marks the image `failed`.

**Failure handling.** Permanent (`NonRetryableError`, ledger `failed` at once, the file row `failed` with a fixed reason code such as `too_large`, `unsupported_type`, `dimensions_too_large`, or one of the decision codes `late_needs_confirmation`, `product_closed`, `submission_cancelled`, `image_deleted`; table in `docs/telegram-grouping.md`, *File error codes*): size over the cap, not an image, bomb, Telegram "not found" or "forbidden", a stored original whose hash differs, the product at 24 images. Retryable (plain error, Graphile backoff 2.7 s, 7.4 s, 20 s, ..., `maxAttempts` 8 for download and 5 for derive): network, rate limit, 5xx, storage I/O, no product yet. The last attempt of a retryable failure marks the file row `failed` (`retries_exhausted:<code>`). Telegram errors are classified by `TelegramFileError.retryable` and are never copied into messages: no file id, URL or token reaches the ledger, a log line or an error. File ids and chat ids are personal data; nothing here logs them.

**Late arrival (decision, conservative).** Images attach AUTOMATICALLY only while the product is a draft: `UNLISTED`, not archived, review status not `approved`. For a `LISTED`, approved, `SOLD` or archived product the pipeline downloads nothing, changes nothing and fails the file row with `late_needs_confirmation` or `product_closed`; the seller is notified (`late_needs_confirmation` notification, one per submission, written in the same transaction as the failed state) and confirms through the Telegram flow or adds the photo in the web gallery. The rule is re-checked on the locked rows in the attach transaction (a product approved mid-download is refused, the file stays unattached). Reason: images are part of the approved and published listing content; an automatic change would invalidate an approval or leave a live listing stale. A late image on a draft appends at the last position (never primary unless first). More than 24 images is refused. `attachRefusal` is NOT a second rule: it maps the answer of `latePartPolicy` (`@marketplace/domain`, the one source also used by the C02 intake) to a code (`attach_pending` attaches, `ignore` is `submission_cancelled`, `needs_confirmation` is `product_closed` for an archived or sold product and `late_needs_confirmation` otherwise); agreement is tested over every product and submission state. If the submission has no product yet the job retries with backoff; C02 enqueues the jobs after the product exists, so this is only a race.

**Photo count.** There is no stored counter: `telegramPhotoCounts(db, workspaceId, submissionId)` counts the submission's file rows by `download_state` and joins the images by `upload_state`, and the product's `imageCount` already counts `product_images`. A "N photos saved" message must use `downloaded` (durable file AND row), never the number of updates received.

**Time and memory bounds of a download.** One overall deadline (default 90 s, `AbortSignal.any([job abort, AbortSignal.timeout])`) covers `getFile` and the whole body, plus an idle timeout (30 s without a chunk); either destroys the stream and fails the attempt as a retryable `timeout`; a client that ignores the signal is cut off by a race. The body goes into ONE buffer (sized from the declared length, grown by doubling, never above 25 MiB). `TelegramFileClient` documents the MUST list for the real client (implemented by C01 in `real-file-client.ts`, tested against a local fake Bot API; the 20 MB Bot API cap is a permanent `too_large`, 401/403 a permanent alert-worthy `unauthorized`): no secrets or URLs in errors, `file_path` validation, fixed host, `redirect: 'error'`, `maxBytes` enforced by the client, signal honoured, classification. Downloads use the serial queue `media:download` at `low` priority so they cannot occupy slots critical jobs need. While the client is the unconfigured placeholder (no bot token configured) the job finishes WITHOUT touching the file row and enqueues itself again 1 h later on the same key (no attempt burned, no terminal failure). A rate limit with `retryAfterMs` finishes the job and enqueues the follow-up at that time (at most 1 h; attempts are counted on the file row so a stuck 429 still ends as `retries_exhausted`).

**Submission state (decision L6).** A file of a `discarded` submission never attaches, even when its product is still a draft (`submission_cancelled`), nor one of a `failed` submission (`product_closed`): a cancel stays a cancel. `collecting`, `finalised` and `product_created` submissions attach under the draft rule above (the submission state is read, not locked, at attach time).

**Seams for C02 and operations (`packages/db/src/telegram-media.ts`).**
- `enqueueFileDownloads(tx, workspaceId, submissionId, { onlyFileIds? })` enqueues one `media.download_file` job (jobKey = file row id, queue `media:download`) per `pending` file of a submission that has a product, on the caller's transaction, and returns the ids. The default `onFilesPending` hook of C02 calls it from `finaliseSubmission` when the result is `created` and when a session closes (`session_closed`), and from `recordIncomingMessage` for `late_attached` with `onlyFileIds` = the rows it just inserted. Repeats update the pending job (same key).
- `retryTelegramFile(db, workspaceId, fileRowId)`: only from `failed` with a transient-class reason (`retries_exhausted:*`, `network`, `timeout`, `rate_limited`, `server_error`, `internal`, `storage_*`); never `late_needs_confirmation`, `product_closed`, `too_many_images`, `image_deleted`, `submission_cancelled` or an image rejection. Resets to `pending` and enqueues with a new jobKey suffix (`<id>:r<version>`).
- `reconcileStrandedMedia(db, { minAgeMs })`: re-enqueues `pending` files of finalised submissions and `pending` images with no queued or running job in `job_records` (default minimum age 60 s). OPS01 is the caller (on a schedule and after a restore). It exists because a hard kill of the whole worker by the container's out-of-memory killer ends the attempt without any bookkeeping: Graphile retries the job after the lock is released at the next start, but a job lost with a database restore is only found by this reconcile.
- A seller deleting a Telegram photo in the web UI (`deleteProductImage`) detaches the file row and marks it `failed` / `image_deleted`; the RESTRICT foreign key no longer blocks the delete (it used to answer `image_in_use`), and neither a duplicate job nor `retryTelegramFile` brings the photo back.

**Not built here.** Reading the counts for the seller's messages, the "confirm a late image" action, retention of finished ledger rows (H04).

