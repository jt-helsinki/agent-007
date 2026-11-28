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
| The authenticated image route and the web upload route (`apps/web`: `POST /api/products/<id>/images`, `GET /api/images/<id>/<variant>`), web-side derivation (mutex of 1, 12.5 MP cap) | built in I05 (`docs/ui-data-contract.md`); the Telegram path, worker derivation and the cleanup job are C03 and later (no worker task was added) |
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

### Memory (measured, does NOT fit 256 MB for ordinary photos)

Peak resident set size of one `deriveImage` call on a synthetic JPEG, in a fresh Node 26 process on arm64 macOS (`/usr/bin/time -l`; a Linux container may differ; re-measured after the fix pass). Loading the module alone costs about 96 MB.

| Input | Peak RSS |
|---|---|
| 1600x1200 (1.9 MP) | 180 MB |
| 4000x3000 (12 MP) | 329 MB |
| 6000x4000 (24 MP) | 491 MB |

Roughly 96 MB plus 16 to 19 bytes per input pixel (the decoder's WebAssembly memory is not returned). `@jsquash/resize` made it worse (12 MP: 682 MB) and was replaced. The worker service has `mem_limit: 256m` and also holds Graphile Worker and `pg`, so only inputs of about 4 MP or less fit today; a 12 MP phone photo does not. Before C03 enables derivation, raise the worker `mem_limit` (about 768m covers 24 MP with margin) or lower `maxPixels`, and re-measure on Linux. The limit change is recorded on C03/I05/I06; nothing was changed here.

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
4. streams `storage.get(key)` and sets the headers from `imageResponseHeaders(row)`: `Content-Type` from the stored mime, `X-Content-Type-Options: nosniff`, `Content-Disposition: inline` (no client file name is ever echoed), `Cache-Control: private`, a strict `Content-Security-Policy`, `ETag` from sha256. The helper returns null for any mime outside jpeg/png/webp (so SVG is never served); the route answers 404 then.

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
- Temp files: `FilesystemStorage.sweepTmp(maxAgeMs)` removes `tmp/*.part` older than the limit (recommend 6 hours; an in-flight upload keeps its temp file for seconds). The worker should run it daily (C03/OPS01; not scheduled yet).
- Orphans: `storage.list()` returns `{ key, bytes, mtimeMs }` for every stored object; `findOrphans(entries, knownKeys)` is pure and reports only; `knownKeys` must contain every `storage_key` AND every derivative key from `variants`. `deleteOrphans(storage, orphans, knownKeys, { olderThanMs })` deletes only on explicit call; `olderThanMs` is required and positive (no default), and a file whose CURRENT modification time (fresh `stat`, not the listing) is younger is kept, because an upload writes its file before its row. Each key is also re-checked against `knownKeys`. Recommended age: 24 hours. Never run it on a restored, not yet reconciled volume.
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

Images are served with `Cache-Control: private, max-age=0, must-revalidate` (from `imageResponseHeaders`). `private` keeps shared caches out, but the browser may keep the bytes after sign-out on a shared machine. Accepted for a single-owner tool; revisit (`no-store`) if the app is ever used on shared devices.
