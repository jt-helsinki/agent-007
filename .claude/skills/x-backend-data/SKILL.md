---
name: x-backend-data
description: Implement safe server-side data flows, including admin mutations.
---

# Backend Data

Inspect architecture, actual server functions, server routes, migrations and data-access code. Determine which layer owns behaviour; avoid duplicated business logic. Discover the project's actual backend framework, auth provider and database from the repository and the GitHub decision issues (label `decision`); if none is established yet, open or point to the relevant `decision:open`/`decision:proposed` issue before picking one. Never put a secret in a client-exposed env variable (e.g. Vite's `VITE_` prefix); check an issue carries `decision:accepted` before relying on it. Validate all client input at server boundaries, authorize privileged operations server-side, use parameterized SQL, and avoid exposing secrets or unnecessary personal data. Test success, invalid input, denied access and errors. Never run production/destructive migrations without approval.

## Connected tools
Follow the shared connected intelligence protocol in `.claude/workflows/WORKFLOW_POLICY.md`; prioritise TypeScript LSP across client/server boundaries and graph call-path exploration. Do not treat memory or graph output as definitive without source verification.
