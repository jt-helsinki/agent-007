# Third-party notices

## Untitled UI React (MIT)

Files copied from https://github.com/untitleduico/react at commit `bff7606f3ce705f0ba5984f383f11f865024e1f7` (2026-11-18). Unless listed under "modified", a file is an unchanged copy.

Unchanged copies:

- `apps/web/src/components/base/buttons/button.tsx`
- `apps/web/src/components/base/input/input.tsx`, `label.tsx`, `hint-text.tsx`
- `apps/web/src/components/base/textarea/textarea.tsx`
- `apps/web/src/components/base/badges/badges.tsx`, `badge-types.ts`
- `apps/web/src/components/base/avatar/avatar.tsx`, `base-components/*` (all files in that folder)
- `apps/web/src/components/base/dropdown/dropdown.tsx`
- `apps/web/src/components/base/checkbox/checkbox.tsx`, `radio-buttons/radio-buttons.tsx`, `toggle/toggle.tsx`
- `apps/web/src/components/base/tooltip/tooltip.tsx`
- `apps/web/src/components/application/tabs/tabs.tsx`
- `apps/web/src/components/foundations/dot-icon.tsx`
- `apps/web/src/utils/cx.ts`, `apps/web/src/utils/is-react-component.ts`
- `apps/web/src/styles/theme.css`

Modified copies (local changes, not upstream):

- `apps/web/src/components/application/table/table.tsx`: adds a `containerClassName` prop to the scroll container so a table can scroll inside a bounded box with a sticky header.
- `apps/web/src/components/application/modals/modal.tsx`: removes the backdrop blur from the overlay.
- `apps/web/src/styles/globals.css`: upstream file with the typography import and plugin removed, plus the Marketplace Manager section at the end (palette-driven selection, caret, scrollbars, reduced motion).

Icons: the `@untitledui/icons` package (MIT, pinned 0.0.23) is a dependency and is imported as-is.

Only the MIT-licensed open-source repository is used; no paid Untitled UI assets are included.

```text
MIT License

Copyright (c) 2025 Untitled UI

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Dev-only test tools (not shipped)

Used only by `apps/web/test/ui` (never bundled): `jsdom` 31.0.1 (MIT), `@testing-library/react` 16.3.3 (MIT), `@testing-library/dom` 10.4.2 (MIT), `@testing-library/user-event` 14.6.13 (MIT), `axe-core` 4.14.1 (MPL-2.0, dev-only; the licence inventory covers production dependencies only, so it does not affect `licenses:check`).
