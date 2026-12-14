# Mutation testing (task C10)

StrykerJS mutates the source of a workspace (flips a comparison, drops a branch, changes a string) and re-runs the tests. A mutant that no test notices is a **survivor**: either a missing assertion (write the test) or an **equivalent** mutant (the change cannot alter behaviour; say so in a narrowly scoped, documented ignore). The score is `killed / (killed + survived + no coverage)`; ignored mutants and runtime errors do not count.

This is a manual, slow tool. It is **not** part of `scripts/check.sh` (only the fast config validation is). There is no hosted CI (decision #76).

## Commands

| Command | What it does |
|---|---|
| `pnpm mutate` | All workspaces, one after the other (domain, integrations, storage, db, worker, web). Slow: run it deliberately. |
| `pnpm mutate:domain` / `:integrations` / `:storage` / `:db` / `:web` / `:worker` | One workspace. Extra Stryker options can follow, for example `pnpm mutate:domain --mutate src/money.ts` or `--force`. |
| `pnpm check:mutation-config` | Offline, about 0.2 s, part of `check.sh`: validates every config (see below). |

Incremental mode is on: the first run is a full run, later runs only re-test mutants whose source or covering tests changed (a no-change domain run takes about 6 s). Use `--force` to ignore the incremental file.

Output (all git-ignored): `<repo>/.stryker/<workspace>/incremental.json`, `<repo>/.stryker/<workspace>/reports/mutation.html` (open it; per-file, per-line survivors) and `mutation.json`; the clear-text table prints to the terminal. Sandboxes (copies of the workspace Stryker mutates) live in `<repo>/.stryker-tmp-<workspace>/`, also git-ignored, in `.dockerignore` and in the oxlint ignore list. Both sit at the repository root, outside `apps/` and `packages/`, on purpose: the reports and the incremental file embed copies of the source, and the worker's `TELEGRAM_BOT_TOKEN` guard (and any similar source-scanning test) must not find them (the first version kept them in `<workspace>/.stryker/` and that guard failed). The sandbox is two levels above the workspace for a second reason: several tests read repo files by a relative path (for example `docs/architecture.md`), and the sandbox keeps the same depth as the real tree.

## Setup and versions

- `@stryker-mutator/core` and `@stryker-mutator/vitest-runner`, both **10.1.1** (Apache-2.0, Node >= 22), exact-pinned as **root devDependencies** (one install, one version; workspaces only call the `stryker` binary through `pnpm --filter <ws> exec`). The lockfile has no `requiresBuild` entry for them or their dependencies: no install script runs (the repository already blocks builds through `allowBuilds` in `pnpm-workspace.yaml`). They are dev-only, so `pnpm licenses:inventory` (production dependencies) is unchanged: 183 packages, denied 0.
- `@stryker-mutator/typescript-checker` was tried and **dropped**: it needs the TypeScript JavaScript API (`createProgram` and friends), and TypeScript 7.0.2 (the native compiler) exports only `version`. Without it, mutants that do not compile are not filtered out by a checker; vitest (oxc/esbuild) transpiles without type checking, so such a mutant simply runs, and is killed or survives like any other. Revisit when Stryker supports the TypeScript 7 API.
- Stryker core also calls `ts.parseConfigFileTextToJson` to rewrite `extends`/`references` in the sandbox tsconfig, which crashes on TypeScript 7 (`TypeError: ts.parseConfigFileTextToJson is not a function`). The shared config sets `tsconfigFile: 'stryker-no-tsconfig.json'` (a file that does not exist) so the rewrite is skipped. Vitest still reads the copied `tsconfig.json` itself. If you ever see that error, this setting was lost.
- Layout: `stryker.base.mjs` (shared options, one function `strykerConfig`) and `<workspace>/stryker.config.mjs` (`mutate` globs, exclusions, concurrency, thresholds). Only `src` is mutated; tests, test-support, `drizzle/` migrations, generated files and `*.d.ts` are never in `mutate` (the check enforces this).
- Run per workspace from its own directory (`pnpm mutate:<ws>` does), because the sandbox path and the vitest config are relative to it.

## Database-backed workspaces (db, web, worker)

Stryker copies the workspace into a sandbox per test runner process and runs them in parallel. Two runners on one test database would truncate each other's tables, so:

1. **Default: concurrency 1.** The db, web and worker configs run one runner. `check:mutation-config` fails if a database-backed config defaults to more.
2. **Per-runner databases (proven, opt-in).** `MUTATE_CONCURRENCY=n pnpm mutate:db` runs `n` runners and sets `MARKETPLACE_TEST_DB_PER_WORKER=1`. Each runner process loads `packages/db/test/test-env.ts` (through `vitest.config.ts`), which calls `applyPerWorkerTestDatabase()` (`packages/db/src/testing.ts`): it rewrites `MARKETPLACE_TEST_DB` to `<base>w<n>` (Stryker sets `STRYKER_MUTATOR_WORKER`, starting at 0) and consumes the opt-in, so the vitest workers it spawns inherit the final name and tests that set `MARKETPLACE_TEST_DB` themselves are unaffected. With `MARKETPLACE_TEST_DB=marketplace_test_c10` the runners use `marketplace_test_c10w0`, `marketplace_test_c10w1`, ... (default base: `marketplace_test_w0`). The name still matches `marketplace_test(_[a-z0-9]{1,24})?`, so the existing guards, the per-database app role (`marketplace_app_test_c10w0`) and `scripts/drop-test-db.sh` all work; the base id plus `w<n>` must fit the 24 character suffix limit. **Each runner starts from a freshly created database** (`packages/db/test/global-setup.ts` drops its own `...w<n>` database first when it runs under Stryker): Stryker kills a runner that times out, and a test that had dropped `workspaces_single` and restores it in `afterAll` (several existing tests do) then leaves that database drifted, which made every later run fail with `drifted: drop it and rerun`. Runner ids grow when Stryker restarts a runner, so a long run can leave more than `n` databases: drop them afterwards with `scripts/drop-test-db.sh marketplace_test_<id>w<k>` for each (list with `psql ... -c "\l"`), and the base one as before.
3. The opt-in only affects the database name. The web tests also create a temporary storage directory per vitest config load (`MM_TEST_STORAGE_ROOT` in `apps/web/test/test-env.ts`); each runner process loads its own config, so they should not share one, but verify that in phase 3 before raising web concurrency.

`DATABASE_URL` comes from the environment or `apps/web/.env`; export the placeholder from `apps/web/.env.example` for local runs. Never use a real Telegram token (the tests use fakes).

## The worker (node:test)

There is no Stryker runner for `node:test` (the tap runner needs TAP output and its own plugin setup; not tried). The generic **command runner** works: `commandRunner.command = node --test --test-concurrency=1 <files>`, `coverageAnalysis: 'off'` (no per-test coverage, so every mutant runs every listed test file). Proven on `apps/worker/src/config.ts` with `test/telegram-config.test.ts`: 184 mutants, 25 s, 126 killed (68 percent with that one file; the other config tests live elsewhere). Node 26 has no `--test-bail`, so a failing mutant still runs its whole file list: **always scope the command to the tests of the module under mutation**. The worker config reads two environment variables for that:

```
MUTATE_SCOPE=src/config.ts MUTATE_TESTS=test/telegram-config.test.ts pnpm mutate:worker
```

(`MUTATE_SCOPE`: comma-separated globs for `mutate`; `MUTATE_TESTS`: the files after `node --test`; the defaults are all of `src` and all of `test/*.test.ts`, which is far too slow for one run). Node runs the `.ts` sources directly (type stripping), and Stryker's instrumentation is plain JavaScript-valid, so no build step is needed. Worker tests use real PostgreSQL and a real filesystem: keep concurrency 1, or set per-runner databases (`MUTATE_CONCURRENCY`, which the worker config honours) (`apps/worker/test-support/helpers.ts` takes the name from `testDatabaseName()`, so it follows the per-runner suffix; unverified: how the worker tests create and migrate that database, since node:test has no global setup. Prove it on a small scope first.)

## Domain (`packages/domain`): baseline and result

Measured on arm64 macOS, concurrency 4, Node 26.13.1, Stryker 10.1.1.

| | Before (existing tests) | After |
|---|---|---|
| Mutants instrumented | 2576 | 2549 (162 of them ignored as equivalent, 18 runtime errors that Stryker excludes) |
| Killed (including 2 timeouts) | 2169 | 2351 |
| Survived / no coverage | 327 / 60 | 18 / 0 |
| **Mutation score** | **84.86** | **99.24** |
| Full run time (concurrency 4) | 2 min 24 s | 2 min 34 s (the earlier full run of the same state took 3 min 9 s while other work ran) |

`thresholds.break` is **99** (`packages/domain/stryker.config.mjs`): a run below it exits non-zero. Raise it when the score rises; never lower it to make a run pass.

What was added: seven test files named `*-boundaries.test.ts` in `packages/domain/test/` (caption, commands and submission keys; notifications; download names; suggestions; inventory; money; revision, product status, listing display, canonical JSON and idempotency messages). They pin exact error codes and messages, boundaries (`<` against `<=` at 0, 1, the limit and the limit plus one), every alias and key, ordering and tie rules, and the fallback branches. No existing test was changed or removed; the `purity` test still passes.

### Ignored (equivalent) mutants

Comments of the form `// Stryker disable next-line <Mutators>: <reason>` (or a `disable` ... `restore` pair around a multi-line statement) in `packages/domain/src`, 162 mutants in total, each with the reason on the comment. Categories:

- **Redundant code:** a guard that another check already makes true or false (`isSafeInteger` already rejects non-numbers; a SOLD product with no stock takes `move(SOLD, SOLD)` which equals `stay`; `delta < 0 &&` when `-delta > room` already implies it; a `case` with the same body as the next one).
- **Defensive code that cannot fire:** `planMovement produced an impossible state`, the rethrow in `renderNotification`'s link `catch`, the partial-invalid return in `conflict`.
- **Same result by arithmetic:** dividing by 1n/-1n equals multiplying; the parity of -q equals the parity of q; `String(-0)` is `'0'`; `Uint32Array(64)` drops a write to index 64; the high word of the SHA-256 length only differs from 512 MiB up.
- **Performance fast paths and defaults:** `Intl.Segmenter`'s default granularity, `truncateGraphemes`' early return, a placeholder in a default list.
- **Trim/regex redundancy:** callers already pass trimmed text, so a second `trim()` or `\s+` against `\s` changes nothing.

### Known survivors (18, not ignored)

Left visible on purpose, because Stryker cannot ignore one sub-expression of a line and ignoring the whole line would hide mutants that tests do kill. All 18 are equivalent or engine-specific:

- `download-name.ts` L22/L23 (3): `/^-+|-+$/` against `/^-|-+$/` and `/-$/`; the slug never holds a double hyphen, so the quantifier is moot. L57 (5): `<=` against `<` on the id tie-break only differs for equal ids, and the `>` side returns `1` or `0`, which V8's sort treats alike. L67 (1): `input.index !== undefined` forced true; `Number.isInteger(undefined)` is false anyway.
- `money.ts` L184 (3): tie order in `allocateMoney`'s sort (V8's sort of this size is stable, so an inconsistent tie comparator returns the same order; `>=` after the equality branch is unreachable).
- `notifications.ts` L73/L77 (2): `typeof count !== 'number'` forced false; `Number.isInteger` already rejects non-numbers.
- `suggestions.ts` L160 (2): the `unavailable` half of `after: status === 'unavailable' || status === 'same' ? current : after`; when unavailable, `after` already equals the current value.
- `telegram-submission.ts` L89 (1): `typeof value === 'number'` forced true; `Number.isFinite` does not coerce strings.
- `telegram-caption.ts` L45 (1): the `$` after `(.*)` in the key-line regex (`.*` already runs to the end of a single line).

## Storage (`packages/storage`): baseline and result (phase 2)

Real temporary directories, no database, 4 runners, Node 26.13.1, arm64 macOS. The jSquash codecs did not need a longer timeout (a full run takes about 80 s).

| | Before (existing tests) | After |
|---|---|---|
| Mutants (counted) | 1408 | 1337 (72 ignored as equivalent) |
| Killed + timeout | 952 | 1233 |
| Survived / no coverage | 408 / 48 | 88 / 16 |
| **Mutation score** | **67.61** | **92.22** |
| Full run | 1 min 40 s | 1 min 21 s |

`thresholds.break` is **91**. Seven test files `packages/storage/test/*-boundaries.test.ts` were added: `keys` (every part, every length limit), `serve` (every header and every branch of the Range parser), `orphans` (sort order, the age cut-off, idempotent writes, error messages), `filesystem` (constructor, `put` limits and cleanup, ranges, listing, sweeping, symlink handling), `inspect` (synthetic PNG, JPEG and WebP headers for every branch and limit), `video` (every brand, the EBML walk) and `derive` (exact pixel arithmetic of `boxResize`, recipe strings, limits). 72 mutants are ignored with reasons in the source (`serve.ts` Range parser redundancies, `derive.ts` post-decode pixel check, `filesystem.ts` best-effort cleanups and the root cache).

Known survivors (88 plus 16 not covered), none ignored: tie and engine-specific sort comparators (`orphans.ts`, `filesystem.ts list`), error branches of the file system that need a failing disk (`io_error` paths, `ENOTDIR`), the regex anchors and arithmetic of `inspect.ts` that only differ for files the earlier checks already refuse, `derive.ts` encoder option objects (`{}` against `{ quality }` produce a different encoder setting but the same decodable image), the `ImageData` shim guard, and the file `mode` constants.

## Database (`packages/db`): baseline and result (phase 2)

Real PostgreSQL, `MUTATE_CONCURRENCY=3` (three runners, three databases `marketplace_test_<id>w0..w2`), Node 26.13.1, arm64 macOS, a busy shared machine (load average 20 to 30 during most runs).

**The full run is split per file, on purpose.** One `pnpm mutate:db` over all of `src` (3498 mutants, 232 of them static) was started first: its estimate was over an hour. The per-file runs below add up to about 33 minutes on a quiet machine and 45 to 60 minutes under load, so they are documented as the way to run it: `cd packages/db && MUTATE_CONCURRENCY=3 pnpm exec stryker run --force --mutate src/<file>.ts` per file (the incremental file in `.stryker/db/` then accumulates one report for all of them). `--force` matters: incremental mode keeps an old verdict for a mutant whose covering tests did not change, so a test added afterwards is not tried against it. Two settings keep the runtime sane: `ignoreStatic: true` (module-level constants such as regexes and message tables, each of which would re-run the whole suite, about 30 s; they are the one class of mutants not tried here: run them once in a while with `--ignoreStatic=false`), and per-file scoping while triaging (the dry run costs about 30 s).

Before (existing tests, first pass) and after (final), score = killed or timed out / (killed + timed out + survived + not covered), ignored mutants (comment ignores and static ones) excluded:

| File | Before | After | Notes |
|---|---|---|---|
| `workspace.ts` | 52.0 | 88.9 | owner bootstrap |
| `audit.ts` | 77.0 | 95.7 | secret keys, redaction, envelope, paging |
| `products.ts` | 75.5 | 98.6 | every patch field, versions, SKUs, list sorts, search, filters |
| `product-images.ts` | 79.4 | 97.4 | audit envelopes, primary, order, delete |
| `inventory.ts` | 84.8 | 96.0 | replays, messages, SOLD rule, processing order |
| `jobs/enqueue.ts` | 82.9 | 98.0 | every validation message, key modes, ledger row |
| `jobs/catalogue.ts` | n/a (the first run hit the flaky test below) | 99.0 | payload safety, parse messages |
| `jobs/ledger.ts`, `jobs/heartbeat.ts`, `locks.ts`, `tx.ts` | 96 to 100 | 100 | already well covered |
| `jobs/reconcile.ts` | 86.5 | 98.8 | lost, exhausted, adopted, last attempt |
| `jobs/redact.ts` | 77.1 | 100.0 | scrubber length rules |
| `notifications.ts` | 81.9 | 98.8 | refusals, leases, truncation, settings parsing |
| `telegram-media.ts` | 16.1 (no db-level tests) | 97.9 | ids, attach, failures, counts, retries, reconcile |
| `telegram-offset.ts` | 0.0 (no db-level tests) | 92.6 | offset, ring, seed |
| `telegram-submissions.ts` | 83.2 | 88.4 | intake limits, title replies, late parts, commands |
| `client.ts` | 4.3 | 81.2 | lazy shared client |
| `image-variants.ts` | n/a | 83.3 | |
| **Total (18 files)** | **70.8** (1762 / 2490) | **94.6** (2276 / 2405) | 386 ignored (including the static ones) |

`thresholds.break` is **93** in `packages/db/stryker.config.mjs`. `src/ai-suggestions.ts` (460 mutants) was excluded in phase 2 because the database package had no test of its own for it; phase 3 added one and it is mutated now (below). The 94.6 above is the phase 2 figure without it.

Run times of the final per-file runs (3 runners, loaded machine): workspace 72 s, audit 89 s, products 115 s, product-images 91 s, inventory 91 s, enqueue 114 s, catalogue 82 s, ledger 56 s, reconcile 77 s, redact 70 s, notifications 84 s, telegram-media 91 s, telegram-offset 63 s, client 52 s, telegram-submissions 277 s (the largest module: 733 mutants).

Tests added (`packages/db/test/*-boundaries.test.ts`, 14 files): `workspace`, `audit`, `products`, `product-images`, `inventory`, `enqueue`, `catalogue`, `reconcile`, `redact`, `notifications`, `telegram-media`, `telegram-offset`, `telegram-submissions`, `client`. They use the real database and the existing helpers; every file restores `workspaces_single` if it had to drop it. `test/test-db-name.test.ts` got one new test (the per-runner name), and `test/global-setup.ts` now starts each Stryker runner from a fresh database (see above). No existing assertion was changed or removed.

Ignored (equivalent) mutants, comments with a named mutator and a reason in `packages/db/src` (grep `Stryker disable`): fast paths that the next step makes redundant (`ensureWorkspaceForOwner`'s early returns, `createProduct`'s SKU pre-check against the unique index, `updateProduct`'s version pre-check against the UPDATE's version condition, `reconcileJobLedger`'s `missing.length > 0`), defensive branches that cannot fire (a vanished row after a lock, `add_job` returning no job, `image_in_use` when only a detached Telegram file points at the image, `could not find a free SKU`), race-only branches (the unique-index catch in `createProduct`, a conflict result after the row lock), defaults that a placeholder cannot change (`extraSecrets = []`), sort tie comparators that the engine treats alike, and `moneyChanged` (rewriting unchanged money columns stores the same values).

Known survivors (101 plus 28 not covered, not ignored): the idempotency-key race branches of `applyInventoryMovement` (needs two real concurrent transactions; `inventory.test.ts` has such a test, but it kills only some variants), the advisory-lock string literals (`telegram-offset.ts`, `telegram-submissions.ts`, `workspace.ts`: the lock only matters under concurrency), regex and arithmetic variants of `isSecretKey` that no key can tell apart, message and notification parameters of `telegram-submissions.ts` hooks (video counts, held-back notifications of duplicate files), and the query-builder object literals (`select({ id })` against `select({})`).

Pre-existing flake found while doing this: `packages/db/test/telegram-submissions.test.ts` ("persists the timer as a job") asserts `JSON.stringify(job)` does not contain `'111'` (the chat id), and the JSON holds random UUIDs and timestamps, so it fails by chance (roughly one run in ten, and it makes a Stryker dry run abort). Re-run when it happens; the assertion should check for the chat id as a field instead. I did not change that test.

## Phase 3: db `ai-suggestions`, web and worker

A Docker/Postgres outage interrupted this phase once; everything below was measured after Postgres came back (the earlier partial numbers were re-measured). Scores are (killed + timeout) / (killed + timeout + survived + no coverage).

### The flaky db test (fixed)

`packages/db/test/telegram-submissions.test.ts` "persists the timer as a job" no longer does `JSON.stringify(job)` ... `not.toContain('111')`. It now asserts that no payload value equals the chat id (`Object.values(job.payload).map(String)` does not contain `String(CHAT)`) and that the payload keys are exactly `submissionId` and `workspaceId`. Proof that it still fails when the chat id is put in the payload: with `payload: { ..., chat: String(row.chatId) }` temporarily added in `packages/db/src/telegram-submissions.ts`, the test failed (the pre-existing exact `toEqual` on the payload fails first, and the new key assertion would too); the source change was reverted.

### db `ai-suggestions.ts` (now mutated in the db workspace)

`packages/db/test/ai-suggestions-boundaries.test.ts` (27 tests, real PostgreSQL, generations seeded directly, no provider): payload parsing limits, AI availability, the overview states, apply (stale, conflict, unavailable, unchanged), dismiss, request and withdraw, the audited version chain and fail-closed behaviour. Score 0 (no db-level test) to **88.1** (408 of 463); the db aggregate with this file included was **93.58**, still above `thresholds.break` 93. The file is in the db per-file list: `MUTATE_CONCURRENCY=3 pnpm exec stryker run --force --mutate src/ai-suggestions.ts` (about 2 min).

### Clerk gate and mirror (task H12)

New code, scored on its own: `packages/db/src/clerk-users.ts` **100.00** (66 killed, 0 survived; `pnpm mutate:db --mutate src/clerk-users.ts`) and `apps/web/src/server/session-user.ts` plus `clerk-identity.ts` **100.00** (66 killed, 0 survived). Three equivalent mutants in `clerk-users.ts` (existence-only selects) are ignored with a named mutator and a reason. The web files are run against their own tests only, with a scoped Vitest config: `MUTATE_VITEST_CONFIG=vitest.gate.config.ts pnpm mutate:web --mutate src/server/session-user.ts,src/server/clerk-identity.ts` (`stryker.base.mjs` reads `MUTATE_VITEST_CONFIG`; unset means the workspace's `vitest.config.ts`). **The full web mutation run does not start today**: older tests read repository files by relative paths that do not exist in Stryker's sandbox (`security-guard.test.ts` was one, fixed here; a code-to-sentence test that reads `apps/worker` is another), so the aggregate figure below predates them.

### Web (`apps/web`)

Mutated: `src/server/**` and `src/lib/**`. **Not mutated, documented exclusion:** components, hooks, routes, collections and the generated route tree (not in `mutate`): the jsdom DOM tests there assert rendering, not rules, and each one is slow. `ignoreStatic: true`, as for db.

Isolation at concurrency 2, proven: `apps/web/test/test-env.ts` calls `applyPerWorkerTestDatabase()`, and `test/global-setup.ts` drops the runner's own `...w<n>` database first. A run with `MUTATE_CONCURRENCY=2` creates `marketplace_test_<id>webw0` and `...w1` and runs the whole web suite in each; `MM_TEST_STORAGE_ROOT` is set with `??=` inside each runner process, so every runner has its own storage directory. The default stays 1; use `MUTATE_CONCURRENCY=2` and a distinct `MARKETPLACE_TEST_DB` base per workspace when running web and db together. A web dry run takes about 30 s.

Run it per file (a full run is long): `cd apps/web && MARKETPLACE_TEST_DB=marketplace_test_<id>web MUTATE_CONCURRENCY=2 pnpm exec stryker run --force --ignoreStatic --mutate src/lib/upload.ts`. Incremental mode keeps each file's last result, so the final report holds all files.

**Aggregate 88.01 (1761 of 2001 mutants, 345 ignored). `thresholds.break` is 87.**

| File | Before | After | Run time |
|---|---|---|---|
| `server/products.core.ts` | 84.3 | 100.0 | 89 s |
| `server/images.core.ts` | 76.1 | 82.4 | 310 s |
| `server/suggestions.core.ts` | 100.0 | 100.0 | |
| `server/product-schemas.ts` | 56.4 | 87.2 | 57 s |
| `server/product-dto.ts` | 92.9 | 92.9 | 137 s |
| `server/suggestion-dto.ts` | 78.1 | 78.1 | 36 s |
| `server/suggestion-schemas.ts` | 100.0 | 100.0 | |
| `server/read-body.ts` | 77.4 | 100.0 | 23 s |
| `server/upload-limiter.ts` | 85.7 | 100.0 | 29 s |
| `server/video-stream.ts` | 80.4 | 80.4 | 133 s |
| `server/route-auth.ts` | 82.8 | 82.8 | 33 s |
| `server/public-errors.ts` | 79.4 | 79.4 | 63 s |
| `server/fn-errors.ts` | 31.2 | 100.0 | 26 s |
| `server/session-user.ts` | 91.7 | 91.7 | 29 s |
| `server/workspace.ts` | 87.5 | 87.5 | 23 s |
| `server/storage.ts` | 75.0 | 75.0 | 15 s |
| `server/image-derive.ts` | 93.3 | 93.3 | 63 s |
| `lib/format.ts` | 21.1 | 82.9 | 40 s |
| `lib/audit.ts` | 29.3 | 94.8 | 21 s |
| `lib/product-form.ts` | 44.3 | 79.6 | 34 s |
| `lib/messages.ts` | 51.5 | 100.0 | 18 s |
| `lib/limits.ts` | 87.5 | 87.5 | 17 s |
| `lib/upload.ts` | 50.9 (first run) | 92.6 | 69 s |
| `lib/theme.ts` | 64.4 | 89.8 | 25 s |
| `lib/products-search.ts` | 58.7 | 92.3 | 25 s |
| `lib/suggestions.ts` | 72.9 | 93.1 | about 220 s |
| `lib/gallery.ts` | 78.5 | 78.5 | 59 s |
| `lib/list-memory.ts` | 72.7 | 72.7 | 3 s |

No mutants (Stryker: "No tests were executed" with `--ignoreStatic`, because everything in them is static or declarative): `server/auth-middleware.ts`, `workspace-middleware.ts`, `ctx.ts` and the server-function wrappers `products.ts`, `suggestions.ts`, `auth.fns.ts`. They are covered by `test/server-fn-guard.test.ts` and the core tests, not by mutation.

Tests added: `products-core-boundaries`, `images-core-boundaries` (serve: 404s, variants, ETag and 304, downloads, video Range and If-Range, storage failures; upload refusals; serve streams are always closed, because Node 26 treats a garbage-collected open file handle as an error), `product-schemas-boundaries`, `server-helpers-boundaries`, `lib-format-audit-boundaries`, `lib-form-messages-boundaries` (form validation wording, patches, conflicts, public error sentences, upload limits), `lib-upload-theme-search-boundaries` (the browser upload helper with a fake XHR, theme preference, Products URL state, server error mapping) and `lib-suggestions-boundaries`, all under `apps/web/test/`.

Known gaps and bugs found (not fixed here, outside the C10 scope): `messageForCode` in `src/lib/messages.ts` looks the code up on a plain object, so a code such as `toString` returns an inherited function instead of the generic sentence (use `Object.hasOwn`); the keyword limit message in `product-form.ts` `issueMessage` is the generic "Use at most N characters" (the keyword-specific sentence is unreachable for `too_big`). Remaining weak files (`images.core`, `video-stream`, `public-errors`, `suggestion-dto`, `lib/gallery`, `lib/list-memory`, `lib/product-form`, `server/storage`) are the next place to add tests.

### Worker (`apps/worker`)

How the worker tests create their database: every database test file calls `prepare()` in `before`, which runs `prepareTestDatabase()` (migrate, Graphile schema, test role, truncate), and `test-support/helpers.ts` takes the name from `testDatabaseName()` (so `MARKETPLACE_TEST_DB` works). **Pitfall:** `helpers.ts` first checks that the database is reachable and otherwise SKIPS every database test silently (a green run with nothing executed, so every mutant "survived"); `CI=1` turns the skip into a failure, so the command runner sets it. The per-runner databases (`<base>w0`, `<base>w1`) must exist beforehand (create them with `scripts/drop-test-db.sh`'s sibling `createdb`, or run the worker suite once with `MARKETPLACE_TEST_DB=<base>w<n>`).

Run one module (the command runner has no per-test coverage: every mutant runs every listed file, so always scope): `cd apps/worker && MARKETPLACE_TEST_DB=marketplace_test_<id>wk MUTATE_CONCURRENCY=2 MUTATE_SCOPE=src/config.ts MUTATE_TESTS="test/telegram-config.test.ts test/guard.test.ts test/config-boundaries.test.ts" pnpm exec stryker run --force`. A mutant that hangs a child (a loop in the poller) costs the 120 s timeout once, so modules with many timeouts are slow.

| Module | Test files | Before | After | Run time |
|---|---|---|---|---|
| `telegram/updates.ts` | `telegram-updates`, `telegram-updates-boundaries` | 83.0 | 97.0 | about 1 min |
| `telegram/replies.ts` | same | 85.0 | 100.0 | |
| `telegram/api.ts` | `telegram-file-client`, `telegram-sender`, `telegram-poller`, `telegram-api-boundaries` | 63.5 | 95.6 | 60 min (23 timeouts of 120 s) |
| `notifications/send.ts`, `sender.ts`, `app-url.ts` | `notifications`, `telegram-e2e` | not measured | 100.0 (140 mutants) | 23 min |
| `tasks/storage-sweep.ts` | `media-hardening` | not measured | 93.5 | 6 min |
| `config.ts` | `telegram-config`, `guard`, `config-boundaries` | 80.4 | 98.4 | 2.5 min |
| `tasks/media-download.ts` | `media-download`, `media-hardening`, `media-video` | not measured | 98.5 | 68 min |

Survivors left: `api.ts` 8, `updates.ts` 10, `storage-sweep.ts` 4 (interval arithmetic, two "storage is not configured" guards, a `.filter` condition), `media-download.ts` 4 (two `.catch(() => undefined)` calls, a `finally` block, the declared-size pre-check that the streaming check repeats), `config.ts` 3.

**Not run (time):** `telegram/poller.ts` (603 mutants; stopped at 25% after 41 minutes with 21 survivors and 14 timeouts, projected 3 hours), `telegram/real-file-client.ts`, `file-client.ts`, `real-sender.ts`, `tasks/media-derive.ts`, `media/derive-pool.ts`, `wrap.ts`, `worker.ts`, `tasks/index.ts`. Split them per module as above; the map is: poller `telegram-poller.test.ts`; real clients `telegram-file-client.test.ts telegram-sender.test.ts`; media-derive and derive-pool `media-derive.test.ts process.test.ts`; wrap, worker and tasks index `queue.test.ts worker.test.ts`. A poller run needs a plan of its own (a lower `timeoutMS` for that module would cut most of the cost).

**`thresholds.break` is 90** in `apps/worker/stryker.config.mjs`: it applies to each scoped run (the lowest scored module is 93.5), not to an aggregate, because the worker is never run as a whole. Use `pnpm mutate:worker` only with `MUTATE_SCOPE`/`MUTATE_TESTS` set.

### What remains

1. Web: raise the weak files listed above; worker: score the modules listed as not run.
2. Optional: an aggregate worker run once `poller.ts` has a cheaper timeout.

## What `check:mutation-config` validates

`scripts/check-stryker-configs.mjs`: every `stryker.config.mjs` loads; validates against Stryker's own JSON schema (the `ajv` that ships with Stryker core, so a bad option name or value fails in 0.2 s instead of an hour in); `mutate` globs match source only and at least one file each; the incremental file, reports and sandbox directory are git-ignored; db, web and worker default to concurrency 1; the domain `thresholds.break` is set (>= 90); the Stryker packages are exact-pinned at one version; the `mutate` and `mutate:<workspace>` scripts exist. It cannot prove that a run passes: that is what the manual run is for. A full `--dryRunOnly` is too slow for a check (it runs the whole test suite in a sandbox).

## Triage rules

1. Open `.stryker/<workspace>/reports/mutation.html`; start with the files that matter (telegram grouping, commands and captions, notifications, download names, suggestions, stock and money rules, db invariants, storage keys and Range serving, worker handlers).
2. A survivor that changes behaviour: add an assertion to a test of the same workspace (a `*-boundaries.test.ts` file or the existing file). Never weaken or delete a test to move a number.
3. A true equivalent: add `// Stryker disable next-line <Mutator>: <why it cannot change behaviour>` on that line (or a `disable`/`restore` pair for a multi-line statement). Name the mutators; never use `all` for more than one line, never a blanket `excludedMutations`, never an ignore in config.
4. Record the score and the run time here when a workspace finishes, and set `thresholds.break` just under it.
5. Test names matter to Stryker's per-test coverage: unusual characters in a test name did not break anything in the domain run, but keep names plain.

## Status and plan

- Phase 1: tooling, configs for every workspace, check step, docs, **domain done** (99.24).
- Phase 2: **db** (94.6, split per-file run) and **storage** (92.22) done; see their sections. 
- Phase 3: done as far as time allowed. Flaky test fixed, db `ai-suggestions` mutated (88.1), web **88.01** (break 87), worker per module 93.5 to 100 on the eight modules run (break 90 per scoped run); `poller.ts`, the real clients, media-derive and the wrap/worker/tasks index are not run (see Worker).

## Integrations (`packages/integrations`, tasks M01 and M02)

Pure package (no database, network or clock), so parallel sandboxes are safe. First baseline recorded with M02, arm64 macOS, Node 26, `MUTATE_CONCURRENCY=2` (a shared, busy machine), a full run from an empty incremental file took 7 min 24 s (4343 mutants before the exclusion below, 3048 instrumented after it).

| | Result |
|---|---|
| Mutants counted | 2974 (killed 2599, timeout 8, survived 357, no coverage 10; 64 ignored, 10 runtime errors) |
| **Mutation score** | **87.66** |
| First measurement (M01 tests plus the mock and its suite, `suite/tests.ts` mutated) | 71.76 |

`thresholds.break` is **87** (`packages/integrations/stryker.config.mjs`; `scripts/check-stryker-configs.mjs` now requires a number for this workspace, at least 80 because the M01 files below pull the aggregate down; domain still needs 90). Raise it when the score rises; never lower it to make a run pass.

M06 (second mock `mock_ledger`, `src/mock/ledger*.ts`): the aggregate score rose to **87.90** (`ledger.ts` 91.6, `ledger-manifest.ts` 100, `ledger-harness.ts` 64.1: the survivors are the optional `providerMessage` spreads of the fault wiring). The break threshold stays 87. `examples/sample-adapter.ts` is outside `src` and not mutated; its test runs the contract suite.

Per area (final run): mock provider 92.1 (`provider.ts` 92.4, `scenarios.ts` 94.2, `clock.ts` 89.4, `harness.ts` 92.2, `taxonomy-data.ts` 88.1, `manifest.ts` 90.9), suite probe and index 93.1, M01 contract: `adapter.ts` 98.4, `orders.ts` 97.8, `auth.ts` 94.3, `common.ts` 93.9, `account.ts` 93.3, `draft.ts` 92.7, `taxonomy.ts` 90.4, `redact.ts` 90.2, `registry.ts` 88.9, `listings.ts` 88.2, `operations.ts` 87.5, `errors.ts` 86.0, `validation.ts` 84.0, `contract.ts` 66.3, `manifest.ts` 67.9.

**Excluded on purpose: `src/suite/tests.ts`.** The behavioural test bodies of the contract suite are test code (assertion texts, expectations, fixtures of calls); mutating them produced about 600 survivors that are mostly message strings and array literals, and the suite is proven the right way for test code: `test/contract-suite.test.ts` runs it against adapters that throw, leak a token or email, forge a flag, hide an unknown outcome, ignore idempotency, lose an order per page, never advance a cursor, accept a stale revision or return a raw payload, and the suite must fail each time. The rest of `src/suite/` (the recording probe and the registration helpers, which hold real logic) is mutated. A stale incremental file keeps the old `tests.ts` entries in the report: after changing `exclude`, delete `.stryker/integrations/incremental.json` once.

Tests added for the baseline: `mock-provider`, `mock-boundaries` (exact messages, edges, scenario matching, auth, paging, drift, probe behaviour) and `contract-boundaries` (regex anchors, length limits, every redaction rule, error texts of the registry and the check, the gate's context messages).

Ignored (equivalent) mutants, all in `src/mock/provider.ts`, each with its reason on the comment: the empty `catch` of the cursor parser (an empty block also returns `undefined`), the `?.` on `MOCK_POLICIES[kind]` (both visited kinds exist), the cursor age check when no TTL is set (NaN comparison), the cursor's order always existing (an order cannot be deleted), and the `<=` of the category sort (ids are unique, no tie).

Known survivors, not ignored (357): `manifest.ts` (109, refinement message strings, a few array literals and regexes of the manifest schema; M01 never pinned the texts), `contract.ts` (22 plus 8 uncovered: the strings and defaults of the static checker, and the `try`/`catch` around `callOperation` that cannot throw), `errors.ts` (41, default message texts), `validation.ts` (29, issue message texts), and the remaining mock strings (error messages of the mock). Message text is the dominant category; behaviour survivors are few.

Found while doing this (not fixed, outside M02): `redactText` is not idempotent for key=value text that ends in punctuation (`{"token":"abc"}` becomes `{"token=[redacted]}`, a second pass gives `{"token=[redacted]`): the closing brace is swallowed on the second pass. Still masked, but `docs/marketplace-adapters.md` says redaction is idempotent; `contract-boundaries.test.ts` skips that one case with a comment.

