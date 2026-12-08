---
name: x-supervised
description: Execute a single task by its ID (for example F01) tracked as a GitHub issue. Invoke as /x-supervised F01; ask every decision first, implement and verify that task, then obtain approval through the completion checklist.
argument-hint: F01
disable-model-invocation: true
---

# Supervised task workflow

**Invocation:** `/x-supervised F01`. `$ARGUMENTS` is the task ID; if omitted, ask only for it. Use the scripts in the policy's *Toolbox* for every tracker and git step; do not compose `gh`/`git` sequences by hand.

1. `scripts/board.sh sync`, then `scripts/board.sh task <ID>` (status, dependency and decision state, acceptance, last comments). Read `.claude/workflows/WORKFLOW_POLICY.md`, `AGENTS.md` and the spec sections the task cites. Dependencies must be done and decisions `accepted`. Inspect the code before assuming the task is unfinished.
2. **Ask every decision first** with `AskUserQuestion` (policy, *Open decisions*): the task scope (approach, UX/UI and Impeccable steps, acceptance criteria, risks, verification plan), each undecided decision from `scripts/board.sh decisions --for <ID>`, implementation choices, and foreseeable approval gates. Open a decision issue (`x-write-decision`) for any untracked decision. Record each selection with `scripts/board.sh decide ... --user-selected`. Post the agreed plan with `scripts/board.sh comment`, then `scripts/board.sh status <n> ready`. If the task is already implemented, ask whether to verify only or change code. There is no separate approval before implementation.
3. `scripts/gitflow.sh start <ID>` (cuts `task/<ID>-<slug>`, marks In progress).
4. Execute within the chosen scope with the right `x-` specialists: implement, test, `scripts/check.sh`, give reviewers `scripts/board.sh packet <ID>`, fix, repeat. Ask any new decision when it appears.
5. Verify every checklist item yourself, run `scripts/board.sh status <n> in-review`, and present the completion checklist, one `AskUserQuestion` item each (Approve, Rework, Deny; policy, *Completion checklist*). Rework until approved. On Deny: `scripts/board.sh status <n> blocked`, comment the reason, stop without committing. When all are approved: `scripts/board.sh evidence <n> --notes <checklist file>`, `scripts/gitflow.sh commit <ID> -- <paths>`, `scripts/gitflow.sh pr <ID> [--notes <review findings file>]`, then `scripts/board.sh sync`. Report the commit hash and PR URL and **stop**. Never start another task automatically.

If blocked: comment the missing decision or prerequisite, `scripts/board.sh status <n> blocked`, and stop. Never invent approval or mark unverified work done.

## Ponytail

Apply the `ponytail` skill's discipline when writing or reviewing code here: the smallest change that fully solves the task, no speculative options or abstractions with one use, reuse a helper or the standard library before adding code or a dependency. When review is the job, `ponytail-review` is the lens (correct, safe, holds under load, tested, lean) and `ponytail-debt` lists deferred `shortcut:` comments. The project's hard rules (`AGENTS.md`, the policy's gates, tests for changed behaviour) always win over leanness.

## Connected tools
Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md`; verify every graph, memory or LSP result against source.
