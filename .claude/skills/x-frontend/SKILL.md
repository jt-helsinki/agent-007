---
name: x-frontend
description: Build React and TypeScript UI with accessibility, responsive layout and i18n.
---

# Frontend

Inspect existing routing, styling and component patterns. Use strict TypeScript and semantic accessible controls; handle loading, empty, success and error states. Keep privileged code server-side. Follow the project's established brand and palette (see `docs/product-design.md`) and preserve contrast. If the project uses i18n, use its established translation resources and default locale rather than assuming one. Do not fabricate product content: use only approved facts from `PRODUCT.md` and the docs, and only personal data approved for publication. Add relevant tests and run configured checks.

Review responsive layouts, semantic structure, keyboard/focus states, contrast, typography, spacing, content hierarchy, reduced-motion preferences, loading/empty/error states, and mobile readability. Use the project's existing visual identity and avoid generic templates. Coordinate with `x-i18n-content` for every supported locale, if any. Ask `x-frontend-reviewer` for a final independent read-only review when UI changes are significant.

## Impeccable workflow (mandatory for substantive UI)

Impeccable (upstream https://github.com/pbakaus/impeccable) is tracked at `.claude/skills/impeccable/`. It is **one** skill called `impeccable`, with commands invoked as `/impeccable <command> <target>`. Read and apply its actual instructions rather than imitating it from memory. For a small bug fix, choose a proportionate targeted audit instead of a full redesign. If it is unavailable, report that and continue with standard project checks. Never fabricate visual verification or screenshots; run a real browser check only if the environment supports it.

For a new public-facing page or substantial redesign, coordinate the following in the main session:
1. `/impeccable shape <target>` before implementation; `/impeccable craft <target>` when the complete shape/build/visual-iteration workflow is appropriate.
2. `/impeccable critique <target>` after the first implementation.
3. `/impeccable audit <target>` for accessibility, responsiveness and performance.
4. `/impeccable harden <target>` for translation overflow, empty/error states and edge cases.
5. `/impeccable polish <target>` before reporting completion.

Use `/impeccable adapt`, `typeset`, `layout`, `clarify`, `distill` or `optimize` when the specific issue warrants them. Do not run all commands indiscriminately. Ask the main session to invoke commands if this skill is being read by a subagent that cannot access the upstream skill or its browser tools. Record which commands actually ran; never imply a browser pass occurred without evidence.

## Ponytail

Apply the `ponytail` skill's discipline when writing or reviewing code here: the smallest change that fully solves the task, no speculative options or abstractions with one use, reuse a helper or the standard library before adding code or a dependency. When review is the job, `ponytail-review` is the lens (correct, safe, holds under load, tested, lean) and `ponytail-debt` lists deferred `shortcut:` comments. The project's hard rules (`AGENTS.md`, the policy's gates, tests for changed behaviour) always win over leanness.

## Connected tools
Follow the shared connected intelligence protocol in `.claude/workflows/WORKFLOW_POLICY.md`; prioritise TypeScript/React LSP and graph-based component/route tracing; Impeccable remains the UX/UI authority. Do not treat memory or graph output as definitive without source verification.
