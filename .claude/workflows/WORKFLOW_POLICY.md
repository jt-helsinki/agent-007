# Agentic development policy — agent-007

## Tracker

Tasks, milestones and decisions are **GitHub Issues**, not markdown files, in `jt-helsinki/agent-007` (private repo). This is a deliberate choice: do not propose moving them back to `docs/backlog.md`, `docs/decisions.md` or a `BUILD_STATUS.md`-style file.

- **Task** = an issue labelled `task`, attached to a milestone (`P0`–`P7`). Title `<ID>: <short title>` (ID from `docs/implementation-plan.md` §4, e.g. `F01`, `I01`, `C04`, `M05`, `S02`, `E01`, `RPT01`, `OPS01`, `H07`). Body: Phase, Requirements, Depends on (issue references), Decisions (issue references), the deliverable/acceptance text, and a "Verification evidence" section that stays empty until work starts — evidence goes in **comments**, not in the body.
- **Milestone** = a GitHub milestone, one per implementation-plan phase (`P0 Foundation and compatibility spike` … `P7 Hardening, cross-platform and controlled pilot`). Its description holds the phase's requirement IDs and exit criteria.
- **Decision** = an issue labelled `decision`, plus exactly one of `decision:open`, `decision:proposed`, `decision:accepted`, `decision:superseded`, `decision:rejected`. Title `<ADR-ID or short title>: <decision>` for architecture ADRs (`A01`–`A12`, seeded from `docs/architecture.md` §1), or `Open decision: <title>` for a requirements/product gap (`docs/requirements.md` §6). Only a human may apply `decision:accepted`.
- **Board** = GitHub Project #1 "Marketplace Manager" (https://github.com/users/jt-helsinki/projects/1), holding every task issue; its Status column mirrors the task state (Proposed, Ready, In progress, In review, Blocked, Done). The `status:*` label is the authority and `sync` repairs the card.
- **Toolbox: use these scripts instead of composing `gh`/`git` sequences by hand.** Each replaces several calls and prints compact output; nothing in a workflow needs a raw `gh issue edit`, `gh project item-edit`, branch-name construction or PR-body assembly. `BOARD_DRY=1` / `GITFLOW_DRY=1` print instead of changing anything.

| Need | Command |
|---|---|
| Where are we | `scripts/board.sh overview` |
| What can start now (and why the rest waits) | `scripts/board.sh next [--phase P0] [--all]` |
| One task: status, dependency and decision state, acceptance, last comments | `scripts/board.sh task <ID>` |
| Undecided decisions, with the tasks needing them | `scripts/board.sh decisions [--for <ID>]` (`--full <n>` for one body) |
| Record a decision **the user selected** | `scripts/board.sh decide <n> <accepted\|rejected\|superseded> <file> --user-selected` |
| Change a task's state (label + card) | `scripts/board.sh status <n> <proposed\|ready\|in-progress\|in-review\|blocked>` |
| Reconcile cards (closed issue = Done); run first and last | `scripts/board.sh sync` |
| Post evidence (branch, diff stat, last checks, notes) | `scripts/board.sh evidence <n> [--notes <file>]`; free text: `scripts/board.sh comment <n> <file>` |
| Hand reviewers the diff without pasting it | `scripts/board.sh packet <ID>` writes `temp/review-packet-<ID>.md` |
| Run the checks, compact output | `scripts/check.sh [--only lint,build]` (writes `temp/check-last.md`) |
| Branch / worktree / commit / merge / PR / cleanup | `scripts/gitflow.sh` with `start`, `milestone`, `worktree`, `commit`, `merge`, `pr` or `cleanup` |

- **Project-ID and milestone IDs** used elsewhere in this policy or a skill (`T-XXX`, `M<n>`) mean the plan's task ID and phase: branch `task/F01-<slug>`, `milestone/P0-<slug>`, commit subject `F01: <title>`, PR title `F01: <title>` or `P0: <title>`.

Read `AGENTS.md`, `CLAUDE.md`, `PRODUCT.md`, `docs/requirements.md`, `docs/architecture.md`, `docs/product-design.md`, and `docs/implementation-plan.md`. Inspect the repository, Git status, and the tracker (`gh issue list`, `gh api repos/{owner}/{repo}/milestones`) before planning or estimating anything. If a source is missing, report it; do not silently replace the user's documentation with templates or recreate markdown task files.

When sources conflict, apply this order and report the conflict:

1. Explicit current instructions from the user.
2. Safety constraints and the approval gates in this policy.
3. Decision issues labelled `decision:accepted`.
4. `docs/requirements.md` and `AGENTS.md`.
5. `docs/architecture.md`.
6. `PRODUCT.md`.
7. `docs/product-design.md`, `docs/implementation-plan.md`, open task issues.
8. Agent memory and code-graph results (historical context only; always verify against source).

Live code shows what exists, not what is required. If code contradicts an Accepted decision or requirement, report it rather than changing either silently.

## Status vocabulary

- **Decision** (GitHub issue, label `decision`): `Open` → `Proposed` → `Accepted`; or `Superseded`, `Rejected`. State = the `decision:*` label; `Accepted`/`Superseded`/`Rejected` also close the issue. Only a human may apply `decision:accepted`; record who approved it and when in a comment before relabelling.
- **Task** (GitHub issue, label `task`): see the state machine below. State = the `status:*` label while the issue is open; **`Done` = the issue is closed** (normally by the pull request that implements it, via `Closes #<n>` in the PR body, merged by a human).
- **Milestone** (GitHub milestone): see the state machine below. State = open (not yet complete) or closed (`Complete`); use the milestone description to record the approved scope and date.

## Shared state machine

Task: `Proposed` → `Ready` → `In progress` → `In review` → `Done` (issue closed); or `Blocked` (label `status:blocked`, with the reason in a comment). Move between states only with `scripts/board.sh status <n> <state>`. Preserve task IDs and their `Depends on`/`Decisions` references in the body; edit the body only through `gh issue edit --body` or a comment, never by hand-editing a local file. A task may become `Ready` only when every task it depends on is closed, every decision it depends on is `decision:accepted` (or the task is explicitly scoped to proceed without one), and scope is confirmed. `Done` requires acceptance criteria, automated tests for changed behaviour, applicable checks with results, independent review where relevant, and updated specs. A failed or unrun check must be disclosed in a comment, not omitted.

Milestone: `Proposed` → `Approved` → `In progress` → `In review` → `Complete` (milestone closed); or `Blocked`. In **milestone mode**, record the scope the user chose in the decision round as a milestone-description update (`gh api -X PATCH repos/{owner}/{repo}/milestones/{n} -f description=...`) and each task's checklist approval as a comment on that task's issue. In **autonomous mode**, `/x-autonomous` authorizes safe local work across open tasks without separate task/milestone approvals, but does not authorize high-risk gated actions or accepting unresolved product/architecture decisions. Do not invent approvals.

## Open decisions

List them with `scripts/board.sh decisions [--for <ID>]`, then present every `Open` or `Proposed` decision issue that blocks in-scope tasks as selectable options with the `AskUserQuestion` tool, not as prose to answer in free text:

- One question per decision; name the issue number and a short ID in the question and in the header (for example `#2 (A02)` or `#13`).
- Two to four options per question, each describing its impact. Put the recommended option first and end its label with "(Recommended)". The tool adds "Other" for free-text answers such as an email address.
- At most four questions per call; use consecutive calls for larger batches.
- Record an answer only after the user has selected it, with `scripts/board.sh decide <n> <accepted|rejected|superseded> <comment file> --user-selected` (comments, relabels and closes in one call). Only the user's selection makes a decision `Accepted`; the agent never runs `decide` on its own.

When to ask depends on the mode:

- **Supervised and milestone:** the order is decisions, then work, then checklist, then approval. While planning, collect everything the user needs to decide: the scope (which task issues are included, with a one-line plan each), `Open` or `Proposed` decision issues that block them, implementation choices with more than one reasonable answer (for example how strict a check should be), and the approval gates the work will reach (for example a production deploy). Ask them all, record the answers and resolve any follow-ups, then start the work without a separate approval step. The user's scope answer confirms the scope; invocation alone does not. If a new decision appears during the work, ask it when it appears (open a new decision issue first if it isn't tracked yet). Approval comes only at the end, through the completion checklist.
- **Autonomous:** once at the start of the run, then continue with tasks that are not blocked.

Do not re-ask a decision whose issue already carries `decision:accepted`, `decision:rejected` or `decision:superseded`. An optional local hook in `.claude/settings.local.json` can play a sound when `AskUserQuestion` runs; it is per user and not required.

## Completion checklist

In `/x-supervised` and `/x-milestone`, a task becomes `Done` only after the user has approved every item on its completion checklist. `/x-autonomous` does not use the checklist; it records the same evidence as issue comments without waiting for approval.

1. **Build the checklist** when implementation, checks and reviews are finished. Items:
   - each acceptance criterion in the task issue's "Deliverable and acceptance" text;
   - automated tests added or updated for every changed behaviour (or "no behaviour change");
   - repository checks run, with the actual commands and results;
   - review findings resolved (or "no review required" with the risk category);
   - for user-facing changes: every locale the project supports is covered, and Impeccable steps used (or why not);
   - the task issue, its milestone and any decision issues it touched are updated.
2. **Verify each item yourself first.** Ask for checklist approval only when every decision the task needs is `decision:accepted` and every action is finished, including approved gate actions such as an observed CI run. Present only items with evidence; fix anything that is not met before asking. If an item cannot be met, say so in that item rather than asking early.
3. **Run `scripts/board.sh status <n> in-review`** and present the checklist with `AskUserQuestion`: one question per item, at most four per call, consecutive calls for more. The question names the task and item and gives the evidence in one line (for example "`npm run build`: PASS (exit 0)"), so the user does not need to open any file. Options, in this order:
   - **Approve** — the item is accepted.
   - **Rework** — the user types a comment in "Other" or the notes. Fix the item, re-verify it, and present only that item again.
   - **Deny** — the item is rejected. The task is not `Done` and is not committed. Record the reason as a comment, run `scripts/board.sh status <n> blocked` and stop.
4. **When every item is approved,** post the checklist and evidence with `scripts/board.sh evidence <n> --notes <checklist file>`, commit with `scripts/gitflow.sh commit <ID> -- <paths>`, open the PR with `scripts/gitflow.sh pr <ID>` (it runs the checks, pushes, writes `Closes #<n>`, comments the PR URL and sets In review), and leave the task at `In review` until the human merges the PR. The merge closes the issue; `scripts/board.sh sync` then moves the card to Done.

## Shared task loop

1. Run `scripts/board.sh sync`, then read state with `scripts/board.sh next` and `scripts/board.sh task <ID>` (one call each) and `git status --short`. Inspect current implementation. Avoid duplicating existing features.
2. Select the next dependency-ready task from `scripts/board.sh next` (open, `Depends on` issues closed, `Decisions` issues `decision:accepted`) within the selected mode's scope. Supervised and milestone modes work only within the scope the user chose in the decision round; autonomous mode may execute ordinary safe tasks across all open milestones without further routine approvals. Milestone and autonomous modes run independent ready tasks in parallel git worktrees (*Branches, worktrees and pull requests*).
3. Write a compact task plan and acceptance criteria as a comment on the issue; identify affected files and one editing owner per file.
4. For substantial UX/UI work: request UX/UI proposals and approval at the applicable gate. Use Impeccable from the parent session when available. Keep i18n and accessibility in scope.
5. Implement in a bounded change, add or update tests and every supported locale's coverage where relevant.
6. Run `scripts/check.sh` (actual configured typecheck, lint, test and build; one line per step, failing logs trimmed); it records the commands and exit status that `scripts/board.sh evidence` posts.
7. Delegate read-only reviews per the risk mapping below, giving each reviewer the path from `scripts/board.sh packet <ID>`; resolve blocking findings, rerun `scripts/check.sh` and inspect the diff.
8. Run `scripts/board.sh status <n> <state>` for any state change and post evidence/decisions/next-step with `scripts/board.sh comment <n> <file>` (body file kept outside the repo); update the milestone description if scope changed.
9. Stop at the selected mode boundary, a required approval, an unresolved blocker, user stop request or session interruption. Autonomous mode has no arbitrary task-count or milestone limit; continue other independent eligible tasks when one is blocked.

## Git baseline between tasks

- Record `git status --short` at the start of each task as a comment on its issue. For a task in a worktree, record the status of that worktree.
- Files changed by earlier tasks in the same run, recorded on their own issues, are expected. Any other modification is unrelated user work: preserve it, and stop if the task would overwrite it.
- Never push, merge, amend, rebase, reset or rewrite history without a separate explicit request, except the branch, worktree, merge, push and pull-request actions that *Branches, worktrees and pull requests* pre-approves.

## Task commits

**Not yet confirmed for this project.** The paragraph below and *Branches, worktrees and pull requests* describe a standing-approval model carried over from the kit this policy was copied from; record the actual date the owner confirms it here (and below) before relying on it, especially in `/x-autonomous`. Until then, treat each commit/branch/push action as needing an explicit go-ahead. Once confirmed: the repository owner has given standing approval for one local commit per task, at the point each mode defines below, and for the branch, worktree and pull-request model in the next section. Every mode follows this rule:

1. **When:**
   - `/x-supervised`: after the user has approved every item on the task's completion checklist.
   - `/x-milestone`: the same, for each task, in the task's worktree as soon as that task is approved. One commit per task; never batch tasks.
   - `/x-autonomous`: after each task's acceptance criteria and checks pass, in the task's worktree, without waiting for approval. One commit per task; never batch tasks.
   - `/x-feature-workflow`: after the user approves the feature.
   - Never commit a task whose issue is labelled `status:in-progress`, `status:blocked`, or otherwise not ready.
2. **Before committing:** the task issue carries its evidence comment, and the checks recorded for the task were run with the reported results.
3. **Where:** on the branch the mode defines in *Branches, worktrees and pull requests*, and never on the default branch (`main`). `/x-feature-workflow` commits on the current branch if it is not `main`. On `main`, stop and ask for a branch name.
4. **What:** stage only the files the task changed, by explicit path (never `git add -A` or `git add .`). Unrelated user changes stay unstaged. If one file mixes task changes and unrelated user edits, stop and ask.
5. **Message:** `scripts/gitflow.sh commit <ID> -- <paths>` stages only those paths, refuses on `main`, and writes the subject `<ID>: <task title>` (e.g. `F01: Stack spike`, or a short feature summary), then a body with the changes and the checks run.
6. **Hooks:** never use `--no-verify`. If a commit hook fails, fix the cause and commit again; after two failed attempts, report the task as not committed.
7. **Record:** report the commit hash to the user and as a comment on the task issue. Do not amend a commit to add its own hash.

The main session makes the commit. Subagents never commit.

## Branches, worktrees and pull requests

Assumes the same not-yet-confirmed owner decision referenced under *Task commits*. Every backlog mode works on its own branches and ends with a pull request whose body has `Closes #<task issue>` (a milestone PR closes every task it finishes). A human merges it, which closes the issue(s) and makes the task(s) `Done`. `scripts/gitflow.sh` performs every step below.

| Mode | Integration branch | Task work | Pull request |
|---|---|---|---|
| `/x-supervised F01` | `task/F01-<slug>` | Same branch, main working tree | One per task, after the task commit |
| `/x-milestone P0` | `milestone/P0-<slug>` | One worktree and branch `task/F01-<slug>` per task, parallel where possible | One per milestone, when finished |
| `/x-autonomous` | `milestone/P<n>-<slug>` per milestone | As milestone mode, without checklist approvals | One per milestone when finished, or a draft if the run stops early |

**Base.** Cut from `main` after `git fetch`; `gitflow.sh start|milestone` refuses a stale `origin/main` (local commits not pushed). If work depends on unmerged tasks, cut from the branch that holds them and open a stacked PR, saying so in the PR. `start` records the base so evidence and review packets diff only this branch's work.

**Worktrees** live in `../agent-007-worktrees/<ID>`, outside the repo, with their own `pnpm install --frozen-lockfile` (done by `gitflow.sh worktree`). They lack ignored files (`.env*` and other local assets): never copy secrets or personal data into one, and a task that needs them runs alone in the main working tree. Do not run dev servers on the same port in several worktrees. A blocked task keeps its worktree and branch (comment both on its issue). `gitflow.sh cleanup <ID>` removes them after the merge; never use `--force` or `-D` without looking at what would be lost.

**Parallel tasks.** A task may start in a worktree only when: its dependencies are closed and merged into the integration branch; its decisions are `decision:accepted` and scope is confirmed; its planned file set does not overlap another running task's (apart from shared files below); and fewer than three worktrees are running (a default the user may change). Otherwise run it after the tasks it overlaps or depends on.

**In a worktree.** Brief each implementer with the worktree's absolute path and one editing owner per file. Implementers edit only inside it and never commit. The main session runs the checks, builds the review packet, posts evidence, runs the checklist (milestone mode) and commits there.

**Merging (milestone and autonomous).** `gitflow.sh merge <ID>` merges one task branch at a time into the integration branch in dependency order (`--no-ff`, one commit per task plus the merge) and runs the full checks; do not merge the next task while they fail. Fix on the task branch or, if the cause is the combination, in a commit `<ID>: integration fix` on the integration branch, reported as an issue comment. Expect conflicts in generated files (regenerate with the repo's own command, never by hand) and the lockfile (`pnpm install`); resolve, rerun the checks, comment the resolution.

**Pull request.** `gitflow.sh pr <ID|P0> [--notes <file>] [--draft]` runs the checks, pushes `git push -u origin <branch>`, opens the PR (`<ID>: <title>` or `P<n>: <title>`; body: notes, `Closes #n` lines, commits, check results, attribution line, no personal data), comments the PR URL on each task issue and sets In review.

**Pre-approved by the owner:** creating local branches and worktrees; merging task branches into the run's own integration branch; pushing the run's own `task/*` and `milestone/*` branches with a plain `git push -u`; opening the pull request. **Still gated:** pushing to `main` or any branch the run did not create; force-pushing; deleting remote branches; merging a pull request; rebasing or amending pushed commits; any deployment, including a command-line preview deploy. A push to a branch with an open PR may trigger the host's own deploy preview if one is configured; that is the expected effect and not a separate deployment.

## Non-negotiable approval gates (all modes)

- Changing accepted architecture or resolving open architectural/product decisions with significant consequences.
- Final UX/UI direction for substantial public page designs before broad implementation.
- Production deployment, DNS changes, production migrations, access to production user data, destructive data operations.
- Authentication/authorization policy changes and new secret/credential permissions.
- Publishing personal data, especially about minors, or any content not approved by the team.
- Public release and external communication.
- Git push, merge or history rewrite, and any commit other than the task commits above, when not explicitly requested by the user. The only exceptions are the actions that *Branches, worktrees and pull requests* lists as pre-approved.
- Changing or creating GitHub labels, milestones or the repository's issue taxonomy itself outside what this policy already defines.

A gate is not satisfied by a previous unrelated approval. Ask for the specific action and its impact. Read-only investigation and safe local prototypes may proceed if within scope.

## Failure and recovery

- Never conceal a failing test or alter tests to suppress failures.
- After **two substantive repair attempts** at the same failing check without progress, run `scripts/board.sh status <n> blocked`, comment the diagnosis/options, and report it. In autonomous mode, continue other independent ready tasks if safe; otherwise stop and request guidance.
- If task scope expands materially, re-plan and ask the change as a decision (*Open decisions*; open a new decision issue if needed) before continuing.
- Stop if Git contains unexpected modifications in files the task would overwrite; preserve user changes.
- On interruption, post an accurate handoff comment (state, next action) on the task issue(s) in progress.

## Risk categories and required reviews

| Risk | Examples | Required reviewers |
|---|---|---|
| **Low** | Docs, copy, styles, local nonprivileged UI with no data contract changes | None required; `x-frontend-reviewer` for visible UI |
| **Medium** | New public pages, nonprivileged APIs, tests, CI changes, local DB schema proposals | `x-test-reviewer`; plus `x-frontend-reviewer` for UI, `x-architecture-reviewer` for APIs, schema or CI |
| **High** | Auth/permissions, personal-data handling, migrations, infra config, deployment, destructive actions | `x-security-reviewer` and `x-architecture-reviewer`; plus `x-test-reviewer` |

Autonomous invocation authorizes ordinary safe local work across remaining open tasks and milestones; it **does not** waive the specific approval gates above. For high-risk work, prepare a proposal or safe local non-destructive work where appropriate, then seek the required specific approval. If that task blocks others, continue independent ready tasks; otherwise pause.

## Evidence format

`scripts/board.sh evidence <n> [--notes <file>]` posts this automatically (branch, diff stat, last check results, notes). For each completed task the issue's comments must show: changed files, acceptance criteria met, commands actually run with pass/fail/not run, reviewer findings and disposition, relevant commit/PR reference, and remaining risks. Take timestamps from `date -u`; do not fabricate run logs.

## Connected intelligence and memory protocol (all modes)

Use these in proportion to the task: a small docs or copy change needs no graph indexing or memory recall. Before planning code work, **discover the tools actually available**; do not assume a named MCP tool or LSP command exists because this policy mentions a server.

1. **codebase-memory-mcp**: check index coverage, refresh if needed, then use graph exploration for symbol ownership, call chains, references and dependency impact before broad text searches. Graph results can be stale: confirm against source and Git. Do not delete indexes or projects without approval.
2. **agentmemory**: recall prior decisions, pitfalls and handoffs at task start; cross-check with `AGENTS.md`, decision issues, live code and current instructions (memory is history, never authority). After verified tasks save concise, durable, non-sensitive lessons and handoff pointers. Never save secrets, tokens, personal or contact data, or raw user submissions. No destructive forget/reset without approval.
3. **TypeScript LSP** (`.ts/.tsx/.js/.jsx`): definitions, references, diagnostics, safe refactors when exposed; it does not replace the repository's checks or CI.
4. **Python LSP**: only if the task touches `.py` files (none today); detect the server, do not assume one.
5. **Impeccable** (`.claude/skills/impeccable/`): invoke from the parent session for substantial frontend UX/UI; graph and LSP complement but do not replace browser/visual review.

**Order of work:** discover integrations → recall memory → graph-inspect → source and LSP diagnostics → plan/implement → `scripts/check.sh` → review → evidence on the issue → store safe memory/handoff. Avoid repeated broad full-repo reads when graph navigation answers the question. If an integration is unavailable, use normal repository tools, state the limitation in the report and keep moving unless it truly blocks.

**Subagents** have only the tools in their frontmatter; none of the `x-` agents can call MCP or LSP tools, and the read-only ones cannot run shell, Git or `gh`. Give each the review packet (`scripts/board.sh packet <ID>` writes `temp/review-packet-<ID>.md` with the task text, status, check results and diff; they `Read` it, so the diff is never pasted into a prompt or the parent's context) plus any graph, LSP, memory or Impeccable findings. A subagent must not claim a tool ran unless its output is in the packet or prompt or it ran it itself. Memory writes, issue and milestone edits and comments are made only by the main session.

