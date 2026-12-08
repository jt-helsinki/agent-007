---
name: x-testing-review
description: Write regression tests and run real repository checks for changed behaviour. This skill writes tests; the independent read-only review is done by the x-test-reviewer agent.
---

# Testing Review

Discover package scripts, the project's actual test framework (if any) and config, CI and existing tests. Add tests for all changed behaviour including invalid inputs, errors, auth and locales where applicable. Do not weaken tests to make them pass. Run narrow tests, then `scripts/check.sh` for the full set; report actual command, outcome and skipped checks. Review final diff and preserve unrelated work.

## UI quality checks

For changed frontend UI, ensure the verification plan includes the upstream Impeccable audit/polish where installed, plus actual automated tests and accessible/responsive state checks. Design review does not substitute for test execution. Distinguish a code-only review from real browser verification.

## Ponytail

Apply the `ponytail` skill's discipline when writing or reviewing code here: the smallest change that fully solves the task, no speculative options or abstractions with one use, reuse a helper or the standard library before adding code or a dependency. When review is the job, `ponytail-review` is the lens (correct, safe, holds under load, tested, lean) and `ponytail-debt` lists deferred `shortcut:` comments. The project's hard rules (`AGENTS.md`, the policy's gates, tests for changed behaviour) always win over leanness.

## Connected tools
Follow the shared connected intelligence protocol in `.claude/workflows/WORKFLOW_POLICY.md`; prioritise LSP diagnostics and graph dependency coverage to identify missing tests. Do not treat memory or graph output as definitive without source verification.
