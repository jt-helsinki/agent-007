---
name: x-backlog-management
description: Maintain the GitHub task and milestone tracker (task issues on milestones P0–P7) and evidence-backed progress without inventing completion.
---

# Backlog and progress management

The tracker is GitHub, not markdown. Tasks are issues labelled `task` on the milestones `P0`–`P7`; decisions are issues labelled `decision`. Read the policy's *Tracker* and *Status vocabulary* sections first. The Kanban board is GitHub Project #1; change a task's state only with `scripts/board.sh status <n> <state>` and post evidence with `scripts/board.sh comment <n> <file>`; run `scripts/board.sh sync` at the start and end of a run (see the policy, *Tracker*). Read state with `gh issue list --label task --state all`, `gh issue view <n>` and `gh api repos/{owner}/{repo}/milestones?state=all`; never infer status from a file.

Preserve existing IDs, dependency and decision references, accepted decisions and user edits. Identify readiness from the issue's `Depends on` and `Decisions` lines and their current open/closed and label state, and check the code for what already exists. Record only real checks and results, as comments on the task issue (command, exit code, changed files, commit, next action). A task is Done only when its pull request, which carries `Closes #<n>`, has been merged; do not close task issues by hand and do not mark Done without acceptance criteria and review evidence. Milestones close only when their task issues are all closed. On interruption, comment the state, blocker and the commands to retry. When a task becomes Done, the main session makes its task commit (shared policy, *Task commits*) and comments the hash. Never invent approvals, commits, timestamps or tool output.

## Required connected-tool workflow

Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md` automatically. Discover MCP/LSP tools; recall relevant agentmemory context; use codebase-memory-mcp for impact/structure and relevant LSP diagnostics for source changes; verify against real files; store non-sensitive verified handoff knowledge after completing work. Do not require additional user instructions or alter this skill's invocation syntax. Missing integrations must not cause fabricated results.
