# CLAUDE.md

Read `AGENTS.md` first; it holds the project summary, hard rules and sources of truth.

## Workflow

Use the kit in `.claude/` (see `docs/agentic-kit.md`): `/x-supervised <task ID>`, `/x-milestone <phase>` or `/x-autonomous`. Task IDs and phases come from `docs/implementation-plan.md` (for example `/x-supervised F01`, `/x-milestone P0`). The policy is `.claude/workflows/WORKFLOW_POLICY.md`. Tasks, milestones and decisions are GitHub Issues and Milestones, shown on the Kanban board at https://github.com/users/jt-helsinki/projects/1; how to read and update it is in `docs/agentic-kit.md` (*Tracker and Kanban board*).

For substantial UI work use the `impeccable` skill from the main session, with Untitled UI React as the component foundation (`docs/product-design.md` §3).

## Tracker

Use the scripts, not hand-built `gh`/`git` sequences: `scripts/board.sh` (tracker), `scripts/gitflow.sh` (branch, commit, PR) and `scripts/check.sh` (checks). See `docs/agentic-kit.md` and the policy's *Toolbox*.

## Commands

pnpm workspace (`apps/web`). From the repo root: `pnpm install`, `pnpm db:up` (Postgres in Docker, host port 5433), `pnpm db:migrate`, `pnpm dev`, `pnpm test`, `pnpm build`, `pnpm smoke` (builds and runs the production server). Tooling is pinned: Node 26 LTS (`.node-version`, `engines`), pnpm 12.23.0 (`packageManager`), exact dependency versions. There is no hosted CI (decision #76): run all checks with `bash scripts/check.sh` and `pnpm smoke` locally; regenerate the licence inventory with `pnpm licenses:inventory` (fails on a denied licence); kit structure check: `bash scripts/check-agentic-kit.sh`. Docker Compose must be given `--env-file apps/web/.env` (the `db:*` scripts do) because the repo-root `.env` is local tooling config that Compose must not read.

## Local environment

`.env` is git-ignored and holds local tooling configuration. Never commit it, print its values or copy it into worktrees.
