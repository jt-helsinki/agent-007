---
name: x-i18n-content
description: Maintain Dutch, English, French and German translations and locale-sensitive content.
---

# I18N Content

Inspect the current i18n setup before editing: which library is in use (if any), where resources live, how locale routing/persistence works, and the default locale. This project has no i18n library installed yet; before adding one, check `docs/requirements.md` and the GitHub decision issues (label `decision`) for supported locales and a default. The specs currently require only a configurable currency and display timezone (EUR and Europe/Helsinki as proposals), not translated UI, so raise it as a decision before adding i18n. Once a setup exists, keep translation keys aligned across every supported locale, format dates/numbers for locale, and use natural domain terminology. Do not invent content: use only approved facts from `PRODUCT.md` and the docs. Record the chosen routing/persistence approach as a decision rather than silently choosing. Add translation/fallback tests where possible.

## Connected tools
Follow the shared connected intelligence protocol in `.claude/workflows/WORKFLOW_POLICY.md`; prioritise TypeScript LSP for translation key references and affected components. Do not treat memory or graph output as definitive without source verification.
