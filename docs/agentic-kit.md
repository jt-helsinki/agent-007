# Claude Code Agentic Kit

This repository contains a Claude Code project kit: three execution modes, ten `x-` agents and sixteen `x-` skills, governed by `.claude/workflows/WORKFLOW_POLICY.md`. All project-owned skill and agent names start with `x-`. Third-party skills (`impeccable`, tracked outside `skills-lock.json`, and the skills from `addyosmani/agent-skills` listed in `skills-lock.json`) keep their upstream names.

## Execution modes

Task IDs and milestones are the implementation plan's: tasks such as `F01`, `I01`, `C01`, and phases `P0`–`P7`. They are tracked as **GitHub Issues and Milestones** in this repo, not markdown files: each task is an issue labelled `task` on a `P0`–`P7` milestone, each decision is an issue labelled `decision`. Status evidence goes in comments on the issue (see `.claude/workflows/WORKFLOW_POLICY.md` for the full tracker model).

The modes are mutually exclusive. Start `claude` at the repository root and enter one command.

### Supervised — one task

```text
/x-supervised F01
```

Claude reads the task and docs, verifies the repository and asks every decision, including the task scope. It creates a branch `task/F01-<slug>`, then implements, tests and reviews that task, updates progress and asks you to approve the completion checklist. It commits, pushes the branch, opens a pull request and stops.

### Milestone — one milestone

```text
/x-milestone P0
```

Claude identifies the milestone's tasks, checks dependencies and existing code, and asks every decision, including the milestone scope. It creates a branch `milestone/P0-<slug>` and completes eligible tasks, running independent tasks in parallel git worktrees (one branch per task). Each task has a completion checklist approval and one commit. Finished task branches are merged into the milestone branch one at a time, with the repository's configured checks run after each merge. At the end Claude pushes the milestone branch, opens one pull request and stops at the milestone boundary.

### Autonomous — all remaining work

```text
/x-autonomous
```

Claude starts immediately on dependency-ready work and continues until the backlog is complete, you stop it, it reaches a blocker or a specific approval gate, or the session ends. At the start it presents all open decisions in one batch.

In every mode, decisions are asked as selectable options in the Claude Code session (the `AskUserQuestion` tool), with the recommended option first and "Other" for a free-text answer. `/x-supervised` and `/x-milestone` follow one order: decisions, then work, then checklist, then approval. They ask every decision first (scope, open decisions, implementation choices and approval gates such as a push), do the work without a separate approval step, verify the checklist themselves, and ask for approval only when everything is done. `/x-autonomous` asks once at the start. To hear a sound when Claude asks, add a `PreToolUse` hook with matcher `AskUserQuestion` to your own `.claude/settings.local.json` (git-ignored), for example `afplay /System/Library/Sounds/Glass.aiff` on macOS.

Autonomous mode does not bypass Claude Code permissions or approve architecture/product decisions, major UI direction, authentication policy, production operations, secrets, destructive actions, pushes to `main`, pull request merges or deployments. It works on a milestone branch per milestone, runs independent tasks in parallel git worktrees, commits each task once when the task is Done, and merges the task branches into the milestone branch. It pushes the milestone branch and opens a pull request per milestone. Independent safe tasks may continue while another task is blocked.

Parallel worktrees, branch names, merging and pull requests follow *Branches, worktrees and pull requests* in `.claude/workflows/WORKFLOW_POLICY.md`. Worktrees are created in `../<repo-name>-worktrees/`, need their own dependency install (`pnpm install --frozen-lockfile`), and do not contain ignored files such as `.env*` or other locally gitignored assets. Each worktree should also use its own test database, otherwise parallel runs collide on the shared `marketplace_test` (truncation races, "drifted: drop it and rerun"): in the worktree shell run `export MARKETPLACE_TEST_DB=marketplace_test_<id lowercased>` (for example `marketplace_test_i07`; allowed pattern `marketplace_test_[a-z0-9]{1,24}`; `gitflow.sh worktree` prints this hint, it exports nothing). The database is created on the first test run; remove it with `scripts/drop-test-db.sh marketplace_test_i07` (refuses any other name; `--default` is needed for `marketplace_test`). The role `marketplace_app_test` stays shared, its grants are per database.

### Resume

Run the same command again. Claude continues from the open GitHub issues and milestones. A session is not a background daemon.

### Single features outside the backlog

`/x-feature-workflow` runs one feature end to end without the backlog modes. Use it for work that is not a tracked task; it still follows the shared policy. Add it as a GitHub issue first if it should be tracked.

## Tracker and Kanban board

Work is tracked on GitHub, not in markdown. Everything is in `jt-helsinki/agent-007` (private).

| Thing | Where | How to see it |
|---|---|---|
| Tasks (`F01`…`H07`, 48) | Issues labelled `task`, one per plan ID | `gh issue list --label task --state open` |
| Phases (`P0`–`P7`) | GitHub Milestones | `gh api repos/jt-helsinki/agent-007/milestones` |
| Decisions (`A01`–`A12` and open gaps) | Issues labelled `decision` plus one `decision:*` label | `gh issue list --label decision` |
| Kanban board | Project #1 "Marketplace Manager": https://github.com/users/jt-helsinki/projects/1 | Open the link; tasks only |

**Reading the board.** Columns are the task states: Proposed, Ready, In progress, In review, Blocked, Done. Each card is a task issue; open it for the acceptance text, its `Depends on` and `Decisions` references, and the evidence comments (commands run, results, commit, PR). Group or filter by Milestone to see one phase.

**Who moves cards.** The agent workflows manage the board themselves through the scripts below; you only drag a card if you want to override one. `/x-supervised`, `/x-milestone` and `/x-autonomous` each run `scripts/board.sh sync` first and last, move cards as work progresses (Ready once scope is confirmed, In progress when work starts, In review at the checklist or when the PR opens, Blocked with a reason comment), post evidence as issue comments, and open a decision issue for any new decision.

**The one thing only you do: merge.** Claude never merges a pull request. Merging the PR that carries `Closes #<n>` closes the task issue, but GitHub cannot move the card, so the next run's `sync` (or `scripts/board.sh sync` run by you) moves it to Done and unlocks dependent tasks. With `/x-autonomous`, tasks whose PRs are open stay In review until you merge them; merge, run it again, and it carries on. The `status:*` label is the authority if label and card disagree; `sync` repairs the card.

## Scripts that save turns and tokens

The workflows call these instead of composing several `gh`/`git` commands each time. Each prints compact output; `BOARD_DRY=1` and `GITFLOW_DRY=1` show what would change without changing it. Full table: `.claude/workflows/WORKFLOW_POLICY.md` (*Toolbox*).

| Script | What it replaces |
|---|---|
| `scripts/board.sh task <ID>` | Finding the issue, reading its body, checking each dependency and decision, reading comments: one call |
| `scripts/board.sh next [--phase P0] [--all]` | Listing issues and computing which are ready: one call, with the reason each other task waits |
| `scripts/board.sh decisions [--for <ID>]`, `decide` | Finding undecided decisions and the tasks they block; recording a selected answer (comment, relabel, close) in one call |
| `scripts/board.sh status`, `sync`, `evidence`, `comment`, `overview`, `add` | Label swaps plus card moves; reconciling the board in 3 seconds (not 2 minutes); composing the evidence comment from the diff and last check results |
| `scripts/board.sh packet <ID>` | Pasting diffs into reviewer prompts: writes `temp/review-packet-<ID>.md`, reviewers `Read` it |
| `scripts/check.sh` | Raw build and test logs: one `PASS`/`FAIL` line per step, only the tail of a failing log, full logs in `temp/logs/` |
| `scripts/gitflow.sh start, milestone, worktree, commit, merge, pr, cleanup` | Naming branches, creating worktrees, staging only task paths, assembling the PR body with `Closes #n`, commenting the PR URL, moving the card |

`scripts/tracker.py` is the implementation behind `board.sh`. The `temp/` directory (git-ignored) holds the latest check summary, logs and review packets.

**Permissions for unattended runs.** Every script call is a shell command, so Claude Code asks before each one unless you allow it. To let `/x-autonomous` run without prompts, add this to `.claude/settings.json` (or `settings.local.json`):

```json
{ "permissions": { "allow": [
  "Bash(bash scripts/board.sh:*)", "Bash(bash scripts/gitflow.sh:*)", "Bash(bash scripts/check.sh:*)",
  "Bash(scripts/board.sh:*)", "Bash(scripts/gitflow.sh:*)", "Bash(scripts/check.sh:*)"
] } }
```

Other commands the workflows still use (`gh issue create`, `gh api` for milestone descriptions, `git` reads, `pnpm`) will prompt unless allowed; `/fewer-permission-prompts` can build that list from your history.

## Agents and skills

The main session coordinates work using the `x-orchestrator` skill and the chosen mode skill.

| Agent | Role | Writes files |
|---|---|---|
| `x-ux-designer`, `x-ui-designer` | Journeys and design proposals | No |
| `x-frontend-developer` | UI implementation, accessibility, i18n where applicable | Yes, bounded scope |
| `x-backend-developer` | Server/data-access implementation, API, server validation | Yes, bounded scope |
| `x-test-engineer` | Automated tests | Yes, bounded scope |
| `x-devops-engineer` | CI and deployment configuration | Yes; no production actions |
| `x-architecture-reviewer`, `x-security-reviewer`, `x-frontend-reviewer`, `x-test-reviewer` | Independent review | No |

Subagents have only the tools in their frontmatter. They cannot call MCP servers or LSP tools, and reviewers cannot run Git. The main session gathers the diff, graph, memory and diagnostic results and passes them in the prompt.

## Approval boundaries

All modes require explicit approval for consequential architecture choices, major UX/UI direction, authentication policy changes, destructive or production data operations, deployments, credentials and production release. Every mode makes one commit per task, on its own non-default branch: `/x-supervised` and `/x-milestone` after you approve every item on the task's completion checklist; `/x-autonomous` after each task is Done, without waiting for approval. Each mode then pushes its own `task/*` or `milestone/*` branch and opens a pull request. You merge it.

**Completion checklist** (`/x-supervised` and `/x-milestone`): when a task's work is finished, Claude asks about each checklist item as a separate selectable question, with one line of evidence, so you do not need to read the docs. The items are the task's acceptance criteria plus tests, checks run, review findings, all locales the project actually supports, and Impeccable for UI work, and documentation. Choose **Approve**, **Rework** (type your comment in "Other"; Claude fixes the item and asks again) or **Deny** (the task is Blocked and not committed). The task is Done and committed only when every item is approved. Milestone mode pauses for this at the end of each task. Each commit stages only that task's files (see *Task commits* in `.claude/workflows/WORKFLOW_POLICY.md`). No mode pushes to `main`, force-pushes, merges a pull request or deploys on its own. Do not use `--dangerously-skip-permissions`.

Safety net: `.claude/settings.json` is owned by the repository owner and currently denies nothing beyond Claude Code's own permission prompts and classifier; add explicit deny rules there for any deployment or production tool the project adopts (for example a hosting provider's CLI or MCP write tools). It does not deny `git push`; the policy limits pushes to a mode's own branches. Task commits are made by the main session, never by subagents.

## Impeccable

The upstream Impeccable skill (https://github.com/pbakaus/impeccable) is tracked at `.claude/skills/impeccable/`. It is not currently recorded in `skills-lock.json` (that file only covers the `addyosmani/agent-skills` skills); track its source commit separately if you want reproducible updates. Do not edit or rename it; update it with its upstream tooling. `PRODUCT.md` exists with product context taken from the specs; keep it reconciled with `docs/requirements.md` and `docs/product-design.md` if Impeccable regenerates it.

Invoke it from the main session (`/impeccable shape`, `craft`, `critique`, `audit`, `harden`, `polish`). Hand its results to agents. If it is unavailable, say so and use a conventional accessibility/responsive review; never claim it ran. Review any hooks it proposes before enabling them.

## Connected integrations

The workflow uses these when installed, and reports when they are missing:

- **codebase-memory-mcp** (https://github.com/DeusData/codebase-memory-mcp): code graph navigation. Check index status and coverage before relying on results.
- **agentmemory** (https://github.com/rohitg00/agentmemory): recall and handoff of non-sensitive lessons. Never store credentials or personal data.
- **LSP:** TypeScript for `.ts`/`.tsx`. Add another language server only if that language is actually in use. LSP diagnostics complement, and do not replace, tests, type checks and CI.

The kit does not modify `.mcp.json`, `.claude/settings.json` or installed plugins. `.mcp.json` is git-ignored; keep tokens out of it by using environment variable expansion (for example `${GITHUB_TOKEN}`).

Source code and project docs override stale memory or graph results.

## Structure check

```bash
bash scripts/check-agentic-kit.sh
```

Checks that the policy file exists and that each `x-` skill and agent has a matching `name:`. It does not run application tests or verify that Claude Code, MCP servers or Impeccable are working.
