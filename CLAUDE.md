# CLAUDE.md

Read `AGENTS.md` first; it holds the project summary, hard rules and sources of truth.

## Workflow

Use the kit in `.claude/` (see `docs/agentic-kit.md`): `/x-supervised <task ID>`, `/x-milestone <phase>` or `/x-autonomous`. Task IDs and phases come from `docs/implementation-plan.md` (for example `/x-supervised F01`, `/x-milestone P0`). The policy is `.claude/workflows/WORKFLOW_POLICY.md`. Tasks, milestones and decisions are GitHub Issues and Milestones, shown on the Kanban board at https://github.com/users/jt-helsinki/projects/1; how to read and update it is in `docs/agentic-kit.md` (*Tracker and Kanban board*).

For substantial UI work use the `impeccable` skill from the main session, with Untitled UI React as the component foundation (`docs/product-design.md` §3).

## Tracker

Use the scripts, not hand-built `gh`/`git` sequences: `scripts/board.sh` (tracker), `scripts/gitflow.sh` (branch, commit, PR) and `scripts/check.sh` (checks). See `docs/agentic-kit.md` and the policy's *Toolbox*.

## Commands

pnpm workspace (`apps/web`, `apps/worker`). From the repo root: `pnpm install`, `pnpm db:up` (Postgres only, runs stack-init first, via `compose.yaml` + `compose.dev.yaml`, host port 5433), `pnpm db:migrate`, `pnpm stack:up` / `pnpm stack:down` (full Docker stack on http://127.0.0.1:8088; `stack:init` creates `infrastructure/docker/stack.env`; `stack:down` refuses `-v`/`--volumes`/`--rmi` unless `CONFIRM_DELETE_DATA=yes`), `pnpm stack:prod-preflight <env file>`, `pnpm check:stack` and `pnpm test:stack-init` (in `scripts/check.sh`), `bash scripts/stack-smoke.sh` (manual, needs Docker), `pnpm backup:version` (restic skeleton, needs `RESTIC_*`), `pnpm dev`, `pnpm test`, `pnpm build`, `pnpm smoke` (builds and runs the production server). Tooling is pinned: Node 26 LTS (`.node-version`, `engines`), pnpm 12.23.0 (`packageManager`), exact dependency versions. There is no hosted CI (decision #76): run all checks with `bash scripts/check.sh` and `pnpm smoke` locally; regenerate the licence inventory with `pnpm licenses:inventory` (fails on a denied licence); kit structure check: `bash scripts/check-agentic-kit.sh`. Docker Compose must be given `--env-file infrastructure/docker/stack.env` (the `db:*`, `stack:*` and `backup:*` scripts do) because the repo-root `.env` is local tooling config that Compose must not read.

## Auth (task F04)

Better Auth (decision #74), single owner, email + password, database sessions in PostgreSQL. `apps/web/src/auth.ts` builds two instances: `auth` (HTTP route and sessions, sign-up refused) and `bootstrapAuth` (sign-up enabled, imported only by `setupOwner` in `src/server/auth.fns.ts`). Every server function lists `requireAuth` (`src/server/auth-middleware.ts`) except the allowlist in `test/server-fn-guard.test.ts`. The unique index `user_single_owner` (migration `0002_single_owner.sql`) makes the database enforce one owner. Needs `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` in `apps/web/.env` (placeholders in `.env.example`); tests use fixed fake values. Do not create `src/start.ts` casually: without it Start applies its server-function CSRF middleware automatically.

## Local environment

`.env` is git-ignored and holds local tooling configuration. Never commit it, print its values or copy it into worktrees.
