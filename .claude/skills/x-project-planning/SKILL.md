---
name: x-project-planning
description: Scope multi-file changes with acceptance criteria, dependencies, risks and verification plans.
---

# Project Planning

Inspect AGENTS.md, docs, code and tests. State observable acceptance criteria, impacted frontend/server/database/auth/i18n components, unknown decisions, ordered implementation steps, and verifiable tests. Prefer reversible assumptions; ask about consequential unresolved decisions. Do not edit unless implementation was requested.

## UI planning

For user-facing frontend tasks, plan an Impeccable shape/design step, an implementation pass, and an audit/polish pass. Include visual and responsive acceptance criteria alongside functionality, tests, and all supported locales. Verify the external `impeccable` skill is available; do not assume installation.

## Required connected-tool workflow

Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md` automatically. Discover MCP/LSP tools; recall relevant agentmemory context; use codebase-memory-mcp for impact/structure and relevant LSP diagnostics for source changes; verify against real files; store non-sensitive verified handoff knowledge after completing work. Do not require additional user instructions or alter this skill's invocation syntax. Missing integrations must not cause fabricated results.
