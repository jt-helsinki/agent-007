---
name: x-security-review
description: Review authentication, authorization, forms, SQL, secrets and personal data risks.
---

# Security Review

Inspect actual server call paths and configuration. Check authentication and authorization (whatever provider the project actually uses), input validation, parameterized queries, CSRF/spam where applicable, secret exposure, safe errors and data retention. Report severity and concrete evidence; distinguish unknowns from vulnerabilities. Do not probe production or alter permissions without approval.

## Connected tools
Follow the shared connected intelligence protocol in `.claude/workflows/WORKFLOW_POLICY.md`; prioritise graph call paths and references to trace authorization and validation boundaries. Do not treat memory or graph output as definitive without source verification.
