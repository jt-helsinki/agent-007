---
name: x-feature-workflow
description: Plan, implement, test and review an agent-007 feature end-to-end. Use for non-trivial feature work that is not run through the backlog modes (/x-supervised, /x-milestone, /x-autonomous).
---

# Feature Workflow

1. Read `CLAUDE.md`, `AGENTS.md`, relevant docs, implementation, tests, and Git status.
2. Define scope, acceptance criteria, affected boundaries, unknowns, and a concise implementation plan. Ask for decisions if they affect security, schema, deployment or core UX.
3. Implement the requested behaviour in small steps. Use existing patterns, and avoid unrelated refactoring.
4. Add or update automated tests for every changed behaviour.
5. Delegate bounded read-only reviews per the risk mapping in `.claude/workflows/WORKFLOW_POLICY.md`: x-architecture-reviewer, x-security-reviewer, x-frontend-reviewer, x-test-reviewer. Pass each reviewer the diff and file list; they cannot run Git. Keep implementation ownership in the main session.
6. Discover and run actual configured test/lint/typecheck/build commands (`package.json` scripts and `README.md` list them; add a `check` script that runs the full set once more than one check exists).
7. Review the diff and report changed files, checks run with results, and outstanding decisions. Do not deploy.
8. When the user approves the feature, make one commit for it as described in the shared policy (*Task commits*) and report the hash.

## Impeccable frontend gate

If the feature adds or changes user-facing UI, follow the `x-frontend` skill's Impeccable workflow in the main session: `shape` (or `craft`) before building, then `critique`, `audit`, `harden` and `polish` as applicable; targeted commands for small fixes. Delegate a read-only review to `x-frontend-reviewer` for meaningful UI changes and pass it the diff and any Impeccable output. If Impeccable is unavailable, say so and continue with the normal accessibility, i18n and test checks. Report which Impeccable commands actually ran.

## Mode selection

This workflow is for a single feature outside the backlog. For backlog tasks use `/x-supervised F01`, `/x-milestone P0`, or `/x-autonomous`; they include their own discovery, planning, verification and evidence steps. If the feature should be tracked, open a GitHub issue (label `task`, on the right milestone) first.

## Required connected-tool workflow

Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md` automatically. Discover MCP/LSP tools; recall relevant agentmemory context; use codebase-memory-mcp for impact/structure and relevant LSP diagnostics for source changes; verify against real files; store non-sensitive verified handoff knowledge after completing work. Do not require additional user instructions or alter this skill's invocation syntax. Missing integrations must not cause fabricated results.
