---
name: x-orchestrator
description: Coordinate agent-007's development process, with automatic discovery, planning, agent delegation, evidence-based verification and persistent progress.
---

# Orchestrator

This is the shared coordination guide used by the main session inside a mode; it is **not** a fourth mode and does not choose scope by itself. Read `.claude/workflows/WORKFLOW_POLICY.md`, the chosen execution skill and project docs. The invocation determines mode and target: `/x-supervised F01`, `/x-milestone P0`, or `/x-autonomous`. If no mode was invoked, ask which one to use. Do not ask the user to restate standard process instructions.

Always identify missing decisions, verify repository status and actual configured checks, derive acceptance criteria, assign non-overlapping work, coordinate Impeccable via the parent session, and keep the task and decision issues on GitHub current with evidence comments. Read-only reviewers must not modify files. Subagents cannot use MCP, LSP or (reviewers) Git: include the diff, file list and relevant graph/memory/LSP/Impeccable results in each delegation prompt. Honor the chosen mode's stop boundary and the shared policy's specific high-risk approval gates. Make one task commit per Done task, as the shared policy's *Task commits* section describes; subagents never commit. Do not confuse an agent's assertion with test evidence.

## Required connected-tool workflow

Follow the **Connected intelligence and memory protocol** in `.claude/workflows/WORKFLOW_POLICY.md` automatically. Discover MCP/LSP tools; recall relevant agentmemory context; use codebase-memory-mcp for impact/structure and relevant LSP diagnostics for source changes; verify against real files; store non-sensitive verified handoff knowledge after completing work. Do not require additional user instructions or alter this skill's invocation syntax. Missing integrations must not cause fabricated results.
