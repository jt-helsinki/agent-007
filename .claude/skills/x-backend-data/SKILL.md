---
name: x-backend-data
description: Implement safe server-side data flows, including admin mutations.
---

# Backend Data

Inspect architecture, actual server functions, server routes, migrations and data-access code. Determine which layer owns behaviour; avoid duplicated business logic. Discover the project's actual backend framework, auth provider and database from the repository and the GitHub decision issues (label `decision`); if none is established yet, open or point to the relevant `decision:open`/`decision:proposed` issue before picking one. Never put a secret in a client-exposed env variable (e.g. Vite's `VITE_` prefix); check an issue carries `decision:accepted` before relying on it. Validate all client input at server boundaries, authorize privileged operations server-side, use parameterized SQL, and avoid exposing secrets or unnecessary personal data. Test success, invalid input, denied access and errors. Never run production/destructive migrations without approval.

## Ponytail

Apply the `ponytail` skill's discipline when writing or reviewing code here: the smallest change that fully solves the task, no speculative options or abstractions with one use, reuse a helper or the standard library before adding code or a dependency. When review is the job, `ponytail-review` is the lens (correct, safe, holds under load, tested, lean) and `ponytail-debt` lists deferred `shortcut:` comments. The project's hard rules (`AGENTS.md`, the policy's gates, tests for changed behaviour) always win over leanness.

## Connected tools
Follow the shared connected intelligence protocol in `.claude/workflows/WORKFLOW_POLICY.md`; prioritise TypeScript LSP across client/server boundaries and graph call-path exploration. Do not treat memory or graph output as definitive without source verification.
