---
name: x-architecture
description: Apply documented system boundaries and evaluate technical decisions.
---

# Architecture

Read `docs/architecture.md` and the GitHub decision issues (label `decision`) and inspect live code. Preserve the established ownership boundaries between UI, backend and data layers once a stack is chosen and recorded; do not assume a specific framework, auth provider or database until the repository or a `decision:accepted` issue confirms one. Identify integration boundaries, error handling, migration, deployment, testing and security implications. Avoid speculative redesign and duplicated business logic. Draft ADRs for material choices.

## Connected tools
Follow the shared connected intelligence protocol in `.claude/workflows/WORKFLOW_POLICY.md`; prioritise graph-based cross-service dependencies and interfaces. Do not treat memory or graph output as definitive without source verification.
