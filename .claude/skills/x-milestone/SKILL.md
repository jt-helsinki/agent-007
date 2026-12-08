---
name: x-milestone
description: Execute a single milestone (a GitHub milestone P0–P7). Invoke as /x-milestone P0; ask every decision first, complete eligible tasks with a per-task completion checklist approval, and stop at the milestone boundary.
argument-hint: P0
disable-model-invocation: true
---

# Milestone-based workflow

**Invocation:** `/x-milestone P0` (phase P0–P7); if omitted, ask only for it. Use the policy's *Toolbox* scripts for every tracker and git step.

1. `scripts/board.sh sync`, then `scripts/board.sh next --phase P0 --all` (ready, active and waiting tasks with reasons). Read `.claude/workflows/WORKFLOW_POLICY.md`, `AGENTS.md` and the specs. A task depending on an unfinished task in another milestone is not eligible: report it.
2. **Ask every decision first** with `AskUserQuestion` (policy, *Open decisions*): the milestone scope (task list, order, one-line plan each), the undecided decisions from `scripts/board.sh decisions`, implementation choices, foreseeable gates. Record selections with `scripts/board.sh decide ... --user-selected`. Record the approved scope in the milestone description (`gh api -X PATCH repos/jt-helsinki/agent-007/milestones/<n> -f description=...`) and run `scripts/board.sh status <n> ready` for each in-scope task. Invocation alone does not confirm scope.
3. `scripts/gitflow.sh milestone P0`, then for each dependency-ready task `scripts/gitflow.sh worktree <ID> --base milestone/P0-<slug>` (parallel where the policy allows).
4. Per task, in its worktree: implement, `scripts/check.sh`, `scripts/board.sh packet <ID>` for reviewers, fix. Then `scripts/board.sh status <n> in-review` and present its completion checklist (Approve, Rework, Deny). On Deny: `status blocked`, comment, keep the worktree, stop before its dependants. When approved: `scripts/board.sh evidence <n> --notes <checklist file>`, `scripts/gitflow.sh commit <ID> -- <paths>` in the worktree, then from the milestone branch `scripts/gitflow.sh merge <ID>` (merges and runs the checks) before the next task, then `scripts/gitflow.sh cleanup <ID>`. One commit per task. Ask any new decision when it appears.
5. On blockers or repeated failures, comment a recoverable handoff and stop rather than skipping dependants. At completion: `scripts/gitflow.sh pr P0 [--notes <file>]` (`Closes #n` for every finished task), report the PR URL, and **stop before the next milestone**. After you merge it, `scripts/board.sh sync` moves the cards to Done; close the milestone once every task is closed.

Never invent completed checks or imply execution continues after the session ends.

## Ponytail

Apply the `ponytail` skill's discipline when writing or reviewing code here: the smallest change that fully solves the task, no speculative options or abstractions with one use, reuse a helper or the standard library before adding code or a dependency. When review is the job, `ponytail-review` is the lens (correct, safe, holds under load, tested, lean) and `ponytail-debt` lists deferred `shortcut:` comments. The project's hard rules (`AGENTS.md`, the policy's gates, tests for changed behaviour) always win over leanness.

## Connected tools
Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md`; verify every graph, memory or LSP result against source.
