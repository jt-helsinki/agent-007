---
name: x-supervised
description: Execute a single task by its ID (for example F01) tracked as a GitHub issue. Invoke as /x-supervised F01; inspect scope, dependencies, decisions and tests, ask every decision first, implement and verify that task, then obtain approval through the completion checklist.
argument-hint: F01
disable-model-invocation: true
---

# Supervised task workflow

**Invocation:** `/x-supervised F01` (replace with a real task ID). Treat `$ARGUMENTS` as the task ID and find its issue with `gh issue list --label task --state all --search "F01 in:title" --json number,title,state,body`. If the ID is omitted, ask only for it. Do not require the user to restate workflow instructions.

1. Read `.claude/workflows/WORKFLOW_POLICY.md`, `AGENTS.md`, `CLAUDE.md`, the spec sections the task cites in `docs/implementation-plan.md` and `docs/requirements.md`, and Git status. Read the issue body: its `Depends on` issues must be closed, its `Decisions` issues must carry `decision:accepted` (or be explicitly out of scope for this task), and its acceptance text is the contract. Inspect current implementation rather than assuming the task is unfinished.
2. Identify missing decisions, conflicting requirements, unavailable services or credentials, and the repository's real check commands. **Ask every decision first**, as selectable options with `AskUserQuestion` (shared policy, *Open decisions*), recommended option first: the task scope (concise approach, UX/UI and Impeccable steps, acceptance criteria, risks and verification plan, summarised in the question), each `decision:open` or `decision:proposed` issue this task needs, implementation choices and foreseeable approval gates. Open a new decision issue for any decision not yet tracked. If the task is already implemented, ask whether to verify only or change code. Record each answer as a comment on the relevant decision issue, then update its labels. Post the agreed plan as a comment on the task issue. Set the label to `status:ready` once scope is confirmed, then `status:in-progress` when work starts. There is no separate approval before implementation.
3. Create the task branch `task/F01-<slug>` from the base after `git fetch` (shared policy, *Branches, worktrees and pull requests*). Execute the task within the chosen scope without asking the user to repeat instructions: select appropriate `x-` specialists, implement, test, independently review, fix and verify, and finish every action, including approved gate actions. Ask any new decision when it appears.
4. Post truthful evidence as comments on the task issue: commands run with exit codes, changed files, reviewer findings and disposition, and the next action. Never mark anything Done in a comment; only the merged pull request closes the issue.
5. Verify every checklist item yourself, then set the label to `status:in-review` and present the completion checklist as the task's approval, one `AskUserQuestion` item each with Approve, Rework or Deny (shared policy, *Completion checklist*). Rework an item until it is approved. On Deny, set `status:blocked`, comment the reason and stop without committing. Once every item is approved, post the full checklist as one comment, make the task commit `F01: <title>` (shared policy, *Task commits*), run the repository's configured checks, push the task branch and open the pull request with `Closes #<issue number>` in its body (shared policy, *Pushing and the pull request*). Comment the PR URL on the task issue. Report the commit hash and the PR URL, and **stop**. Never start another task automatically.

If blocked, comment the specific decision or missing prerequisite on the task issue, set `status:blocked`, and stop. Do not invent approval or mark unverified work done.

## Required connected-tool workflow

Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md` automatically. Discover MCP/LSP tools; recall relevant agentmemory context; use codebase-memory-mcp for impact/structure and relevant LSP diagnostics for source changes; verify against real files; store non-sensitive verified handoff knowledge after completing work. Do not require additional user instructions or alter this skill's invocation syntax. Missing integrations must not cause fabricated results.
