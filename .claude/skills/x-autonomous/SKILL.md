---
name: x-autonomous
description: Start or resume all remaining dependency-ready task issues across every open milestone, planning, implementing, testing, reviewing and updating the GitHub tracker until finished, blocked, stopped by the user, or the session ends.
disable-model-invocation: true
---

# Autonomous project build

**Invocation:** `/x-autonomous`, no arguments. This is the standing request to start or resume the remaining open tasks; do not ask for task IDs, a task count, a time budget or blanket scope approval. Use the policy's *Toolbox* scripts for every tracker and git step. Follow the policy's safety and approval gates.

1. `scripts/board.sh sync` (reconciles anything merged since the last run), `scripts/board.sh overview`, `scripts/board.sh next --all`. Read `.claude/workflows/WORKFLOW_POLICY.md`, `AGENTS.md`, the specs and Git status; check the code against the issues rather than assuming tasks are missing.
2. Identify contradictions, dependency cycles, unavailable integrations and decisions not yet tracked (open an issue for each via `x-write-decision`). Present every undecided decision that blocks remaining tasks **in one batch** (`scripts/board.sh decisions`) as `AskUserQuestion` options, record selections with `decide ... --user-selected`, and start on unblocked work without waiting.
3. Work milestone by milestone on `scripts/gitflow.sh milestone P<n>`. Take the earliest dependency-ready tasks from `scripts/board.sh next` across all milestones; run independent ones in parallel with `scripts/gitflow.sh worktree <ID> --base <milestone branch>`, within the policy's parallel-task conditions. Per task: `scripts/board.sh status <n> ready` → `in-progress` (worktree creation does the latter), implement with the right `x-` specialists and Impeccable for substantial UI, `scripts/check.sh`, reviewers read `scripts/board.sh packet <ID>`, fix, `scripts/board.sh evidence <n>`, `scripts/gitflow.sh commit <ID> -- <paths>`, then `scripts/gitflow.sh merge <ID>` and `cleanup <ID>`. One commit per task. Continue immediately to the next eligible task and milestone without routine approval prompts or task-count limits.
4. When a milestone is finished, or the run stops with merged tasks, `scripts/gitflow.sh pr P<n>` (`--draft` if tasks remain; stack it on the previous milestone branch if that is unmerged). Tasks whose PRs are open stay In review until the human merges them.
5. Stop and ask for the specific approval the policy requires at: architecture/product choices, major UI direction, auth policy, production operations, destructive changes, secrets, pushes to `main`, PR merges, deployments. After the user resolves a gate, resume from tracker state. A blocked task that does not hold up others: comment the blocker, `scripts/board.sh status <n> blocked`, continue other ready work; never bypass a dependency. After two failed substantive fixes to the same issue, block it and move on.
6. Before stopping for any reason run `scripts/board.sh sync` and leave a handoff comment on each task in progress. Stop if the user says so, the run is interrupted, a gate cannot be resolved, or no open task remains.

**Autonomy means task and milestone selection and execution during this run.** It does not authorize permission bypasses or a background daemon, and it never merges a PR.

## Connected tools
Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md`; verify every graph, memory or LSP result against source.
