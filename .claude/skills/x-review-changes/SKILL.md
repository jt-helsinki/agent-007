---
name: x-review-changes
description: Review the working-tree diff for bugs, security, accessibility, i18n and missing tests without editing.
---

# Review Changes

Read project docs and `git status --short`, inspect diff and related code. Delegate independent read-only specialist reviews per the risk mapping in `.claude/workflows/WORKFLOW_POLICY.md`. The reviewers cannot run Git, so include the output of `git diff` (and `git diff --staged` if relevant), the changed-file list and the checks already run in each delegation prompt. Report findings ordered by severity with file/line references and fixes, followed by gaps in test evidence. Do not edit. If none found, state what was reviewed and limitations.

## UI review with Impeccable

When frontend visuals or interaction change, run `/impeccable critique <target>` and `/impeccable audit <target>` in the main session, and `/impeccable harden <target>` for i18n and edge cases. Pass the output to `x-frontend-reviewer`, which independently inspects the code against Impeccable's criteria. Do not silently skip the design review. If Impeccable is unavailable, say so and still review accessibility, responsive behaviour, content hierarchy, focus, and locale completeness. Never claim browser-verified results from code inspection alone.

## Required connected-tool workflow

Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md` automatically. Discover MCP/LSP tools; recall relevant agentmemory context; use codebase-memory-mcp for impact/structure and relevant LSP diagnostics for source changes; verify against real files; store non-sensitive verified handoff knowledge after completing work. Do not require additional user instructions or alter this skill's invocation syntax. Missing integrations must not cause fabricated results.
