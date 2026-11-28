---
name: x-write-decision
description: Draft or record an architecture or product decision as a GitHub issue labelled `decision`, with its status as a label.
---

# Write Decision

Decisions are GitHub issues labelled `decision` (policy, *Tracker*). Their status is one label: `decision:open` (question, no recommendation), `decision:proposed` (recommendation awaiting approval), `decision:accepted`, `decision:superseded`, `decision:rejected`. Only a human may apply `decision:accepted`; the agent never applies it on its own.

Before writing, read `docs/architecture.md`, `AGENTS.md` and the relevant code, and search for an existing issue: `gh issue list --label decision --state all --search "<topic>"`. Never duplicate a decision. Use the next free ID for an architecture decision (the seeded ADRs are A01–A12; continue at A13) or a short topic title for a requirements or product gap.

Create the issue from a body file kept **outside the repository** (for example in the session scratchpad), so the draft is not committed:

```bash
gh issue create --repo jt-helsinki/agent-007 --label decision,decision:proposed --title "A13: <decision>" --body-file <scratch file>
```

Body sections: Status, Context, Options with impact on each, Recommendation (only for `decision:proposed`), Decision (empty until a human selects it), Consequences, Scaffold state (if existing code already implements an option, describe it here rather than treating it as approved), Approved by and Date (only after a human selects an option; date from `date -u`). Record the user's selection as a comment, then change the labels and close the issue for Accepted, Rejected and Superseded. For a superseded decision, link the replacing issue in the old issue's comment before closing it.

## Connected tools
Follow the shared connected intelligence protocol in `.claude/workflows/WORKFLOW_POLICY.md`; prioritise agentmemory recall for earlier tradeoffs, checked against accepted decision issues. Do not treat memory or graph output as definitive without source verification.
