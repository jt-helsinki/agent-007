---
name: x-write-decision
description: Draft or record an architecture or product decision as a GitHub issue labelled `decision`, with its status as a label.
---

# Write Decision

Decisions are GitHub issues labelled `decision` with one status label: `decision:open` (question), `decision:proposed` (recommendation awaiting approval), `decision:accepted`, `decision:superseded`, `decision:rejected`. Only a human accepts a decision; the agent never does.

Before writing, read `docs/architecture.md`, `AGENTS.md` and the relevant code, and check for an existing issue with `scripts/board.sh decisions` and `gh issue list --label decision --state all --search "<topic>"`. Never duplicate. Use the next free ID for an architecture decision (seeded A01–A12; continue at A13) or a short topic title for a requirements gap.

Create it from a body file kept outside the repo (the session scratchpad):

```bash
gh issue create --repo jt-helsinki/agent-007 --label decision,decision:proposed --title "A13: <decision>" --body-file <file>
```

Body sections: Status, Context, Options with the impact of each, Recommendation (only if proposed), Decision (empty until a human selects), Consequences, Scaffold state (if code already implements an option, describe it, do not treat it as approved). After the user selects an option: `scripts/board.sh decide <n> accepted|rejected|superseded <comment file> --user-selected` (comments with the date from `date -u`, relabels, closes). For a superseded decision, link the replacing issue in the comment.

## Connected tools
Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md`; verify every graph, memory or LSP result against source.
