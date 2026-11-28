---
name: x-backlog-management
description: Maintain the GitHub task and milestone tracker (task issues on milestones P0–P7, Kanban board) and evidence-backed progress without inventing completion.
---

# Backlog and progress management

The tracker is GitHub, not markdown: tasks are `task` issues on milestones `P0`–`P7` (Kanban board = Project #1), decisions are `decision` issues. Read the policy's *Tracker* and *Toolbox* first.

Read state with `scripts/board.sh overview`, `next` and `task <ID>`; never infer status from a file. Change state only with `scripts/board.sh status`; post evidence with `scripts/board.sh evidence` or `comment`; run `scripts/board.sh sync` at the start and end of every run. Preserve existing IDs, dependency and decision references, accepted decisions and user edits. A task is Done only when its pull request (`Closes #<n>`) is merged: never close task issues by hand or mark Done without acceptance criteria and review evidence. Close a milestone only when all its tasks are closed. On interruption comment the state, blocker and retry commands. Record only real checks and results; never invent approvals, commits, timestamps or tool output.

## Connected tools
Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md`; verify every graph, memory or LSP result against source.
