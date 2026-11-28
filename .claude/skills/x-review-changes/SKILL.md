---
name: x-review-changes
description: Review the working-tree diff for bugs, security, accessibility, i18n and missing tests without editing.
---

# Review Changes

Read project docs and `git status --short`, inspect diff and related code. Delegate independent read-only specialist reviews per the risk mapping in `.claude/workflows/WORKFLOW_POLICY.md`. The reviewers cannot run Git or `gh`: run `scripts/check.sh` and `scripts/board.sh packet <ID>` (or, with no task, `git diff` into a scratch file) and tell each reviewer to `Read` that packet instead of pasting the diff. Report findings ordered by severity with file/line references and fixes, followed by gaps in test evidence. Do not edit. If none found, state what was reviewed and limitations.

## UI review with Impeccable

When frontend visuals or interaction change, run `/impeccable critique <target>` and `/impeccable audit <target>` in the main session, and `/impeccable harden <target>` for i18n and edge cases. Pass the output to `x-frontend-reviewer`, which independently inspects the code against Impeccable's criteria. Do not silently skip the design review. If Impeccable is unavailable, say so and still review accessibility, responsive behaviour, content hierarchy, focus, and locale completeness. Never claim browser-verified results from code inspection alone.

## Connected tools
Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md`; verify every graph, memory or LSP result against source.
