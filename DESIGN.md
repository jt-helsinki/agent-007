# DESIGN.md: Product UI as built (tasks I05, M04)

> Derived from the source tokens (`apps/web/src/styles/theme.css`, `globals.css`) and the components under `apps/web/src/components`. It must be regenerated from those files when they change, not forked or edited by hand. Measured values (contrast, target sizes) are recorded in the I05 report, not here.

This file describes what the shipped code does: tokens from `apps/web/src/styles/theme.css` and `globals.css`, and the components under `apps/web/src/components`. It is not a wish list. The rules come from `docs/product-design.md` §3 and §4; where this file and that spec differ, the spec is the target and this file records the gap.

## Foundation

- Components: Untitled UI React (MIT) copies, listed in `THIRD_PARTY_NOTICES.md`, built on React Aria Components. Local composites live in `apps/web/src/components/app/` (status badges, states, form fields, confirm dialog, gallery, products table, shell).
- Styling: Tailwind CSS 4 with the Untitled UI token set (`theme.css`). Light is the default palette; the `dark-mode` class on `<html>` switches to the dark token set (`@custom-variant dark`).
- Icons: `@untitledui/icons` only (one stroke family, `stroke-[2.25px]` on small glyphs). No emoji or Unicode glyphs as icons.

## Theme

- Preference: `light`, `dark` or `system` (default). Stored in `localStorage` under `mm-theme`; every access is in try/catch. If storage fails, the choice still applies for the page view and the menu says it could not be saved.
- Applied before first paint by an inline script in `__root.tsx` (`themeBootScript`), then kept in sync with `prefers-color-scheme` while on `system`.
- `color-scheme`, `accent-color`, `caret-color`, scrollbar colour and `::selection` follow the palette (end of `globals.css`).

## Colour

- Brand (primary action, selection, focus): `brand-600` #7f56d9 solid, `brand-700` on hover; `brand-500` focus ring. Dark uses the `brand-500`/`brand-600` pair from the dark token set.
- Neutral surfaces: `bg-primary` (page, cards), `bg-secondary` (sidebar, table header, thumbnails), `bg-tertiary` (skeletons, active nav item). Borders: `border-secondary` for structure, `border-primary` for form controls.
- Text: `text-primary`, `text-secondary`, `text-tertiary` (secondary copy and hints), `text-quaternary` (icons, table column labels).
- State colours: success (green), warning (yellow, used for "needs review" and the stale notice), error (red, used only with the alert role). Every state also has text and an icon.

## Typography

- One family: Inter when present, then the system UI sans (`--font-body`). No display face.
- Scale (rem multiples of the 4px spacing unit): `text-xs` 12px, `text-sm` 14px (body and tables), `text-md` 16px (form inputs and section titles), `text-lg` 18px (counts), `text-display-xs` 24px (page titles, `font-semibold`).
- Numbers in tables, counts, prices, dates and SKUs use `tabular-nums` (table, `dl`, `time`, and the counters).
- Money: formatted with `Intl.NumberFormat` from the exact decimal string (`apps/web/src/lib/format.ts`). Never a float.

## Spacing, shape and depth

- Spacing: Tailwind's 4px unit (`p-4` = 16px). Page sections use `space-y-6`, form sections `gap-4` in a two-column grid from 640px.
- Radius: controls `rounded-lg` (8px), cards and table containers `rounded-xl` (12px), badges pill.
- Shadow: `shadow-xs` on inputs and the table card; overlays use `shadow-lg`/`shadow-xl` only.

## Layout and breakpoints

- Below 1024px (`lg`): no sidebar; the navigation is a drawer opened by the menu button (44px target). The top bar keeps search and the account menu.
- From 1024px: persistent 15rem sidebar with the destinations that exist (Overview, Products, Listings, Settings). No other navigation links are rendered; the mobile drawer lists the same four.
- Content max width 80rem (`max-w-7xl`). Page padding 16px, 24px from 640px.
- The 360px baseline is checked: no page-level horizontal scroll (`scrollWidth === clientWidth`). The Products table scrolls inside its own bounded box with a sticky header; Overview and Add product are single-column.

## Components in use

| Need | Component | Notes |
|---|---|---|
| Buttons | `Button` (`base/buttons/button.tsx`) | One `primary` action per screen (Add product / Save changes / Create product). Secondary for cancel, `secondary-destructive` for Remove. `isDisabled` shows the disabled state with 50% opacity. |
| Text inputs | `Input`, `TextArea` | `validationBehavior="aria"`; labels show a required asterisk; errors via `HintText isInvalid`. |
| Selects | `SelectField` (`components/app/form-fields.tsx`) | Native `<select>`: platform picker on phones, full keyboard support. |
| Groups | `FormSection` | `fieldset` + `legend`. |
| Tabs | `Tabs` (underline) | View tabs on Products; Overview / History on the product page. Arrow keys move focus and select (`keyboardActivation="automatic"`). |
| Table | `Table` (`application/table/table.tsx`) | Real grid: arrow keys between cells, Enter opens the row, sortable headers with `aria-sort`. |
| Menus | `Dropdown` | Account menu: theme radio group and sign out. |
| Drawer | `AriaModal` | Mobile navigation (focus trap, Escape to close). |
| Dialogs | `ConfirmDialog` (`components/app/confirm-dialog.tsx`) | `alertdialog`; names the target and the effect; Escape and Cancel close it; the confirm button is busy while saving. |
| Badges | `ProductStatusBadge`, `ReviewBadge`, `CellStateBadge`, `ApprovalBadge`, `DriftBadge` | See status patterns below. |
| Listing matrix | semantic `<table>` in a focusable named region (`components/app/listing-matrix.tsx`) | Not the grid `Table`: every cell holds buttons and links. Sticky product column and header; columns come from the server (one per enabled account). Below `sm`: one card per product with a labelled block per account. |
| Channel panel | `AriaModalOverlay` side sheet (`channel-panel.tsx`) | Focus trapped, Escape closes (asks first when overrides are unsaved), focus returns to the opener. |
| Command dialog | `Modal` + `Dialog` (`listing-command-dialog.tsx`) | Preview, explicit confirm, then per-target results that poll until settled. |
| Tooltips | `Tooltip` (library) | Not used by the product screens yet; essential information is never placed in a tooltip. |

## Status patterns

Status is always text + icon + colour:

| Status | Label | Icon | Colour |
|---|---|---|---|
| Unlisted | Unlisted | Clock | gray |
| Listed | Listed | CheckCircle | success |
| Sold | Sold | ShoppingBag | brand |
| Draft / Needs review / Approved | Draft / Needs review / Approved | none | gray / warning / success |

Listing cell states (text + icon + colour; `Record<CellState, ...>` in `lib/listings.ts`, a test covers every code):

| State | Label | Icon | Colour |
|---|---|---|---|
| not_listed | Not listed | Minus | gray |
| draft | Draft | File06 | gray |
| publishing / updating | Publishing / Updating | UploadCloud01 / RefreshCw01 | brand |
| active | Active | CheckCircle | success |
| delisting | Delisting | Clock | warning |
| delisted | Delisted | XCircle | gray |
| sold | Sold | ShoppingBag01 | brand |
| failed | Failed | AlertCircle | error |
| unknown | Unknown (with "Not confirmed with the marketplace. It may still be live.") | HelpCircle | warning |

Unknown is never gray or quiet. A cell also shows, when true: "Wanted: ..." (desired differs), "Differs from marketplace" (drift), "(overridden)" price, the sentence for the last error code (never raw text), the open intent ("Publish in progress", "being checked" for an uncertain outcome), the approval badge (Approved / Approval out of date / Not approved) and the allowed actions in server order. A blocked action stays visible with its reason as text under the buttons, except where the state badge already says why (`STRUCTURAL_REASONS`); the channel panel lists every action with every reason. Sync now and reconcile are not rendered (not built).

Stock shows `available` (on hand minus reserved). When something is reserved the number carries a `title` attribute with the split (on hand, reserved). A product's `version` is shown in the header for support, not as a status.

## States

Every data region has loading (skeleton with a `role="status"` label), empty (a sentence on the next step plus an action), error (`role="alert"` with the public message and Retry) and stale (warning notice, the old rows stay, Retry offered). Loading never shows a spinner in the middle of content; skeletons match the final layout.

Listings: empty "No marketplace account is enabled yet" (accounts come in a later step; no link); batch results poll every 2.5 s, at most 120 times, and stop on close.

Empty states teach the next step: Overview ("Add your first product"), Products ("Add your first product" when the inventory is empty, "Clear all filters" when a filter hides everything).

## Motion

- Transitions 100 to 200 ms on hover and focus. Overlay enter/exit 150 to 300 ms.
- Reduced motion: a global `prefers-reduced-motion` rule in `globals.css` cuts animation and transition durations to near zero.
- No page-load choreography.

## Focus and keyboard

- Focus ring: `outline-focus-ring` (brand-500), 2px, 2px offset, on every control and link.
- Skip link to `#main` is the first focusable element. Landmarks: `header`, `nav aria-label="Primary"`, `main`, `search` (top bar and filters), `section` with an accessible name per region.
- Dialogs trap focus and return it to the trigger. Escape closes non-destructive overlays; the unsaved-changes dialog closes on Escape too.
- No drag and drop is required: photo order uses "Move earlier" and "Move later".

## Copy rules

- Controls name their action ("Create product", "Save changes", "Remove photo").
- Errors name the problem and the recovery. Only the stable public code's sentence is shown (`apps/web/src/lib/messages.ts`); no stack traces, SQL, paths or storage keys.
- Money and dates show the locale and, for dates, the workspace time zone when set.

## Known gaps (as built)

- Listings (M04): the product tab finds its row by searching the matrix for its SKU (no product-id filter in the contract). Attributes and policies overrides are edited as JSON text. A failed target is retried from its cell, not from the results dialog. Verified in headless Chrome at 360px and 1440px (light and dark) with fake data only; not against a real database.

- The top bar search is a form that opens the Products list with `q`; there is no global results panel.
- The Overview shows only inventory counts. Revenue, charts, sync status, backups and alerts are not built and are stated as "Not available yet".
- Photo alt text is not in the contract; alt text is generated from the product title and the photo position.
- At 768px the Products table scrolls horizontally inside its box; Price and Updated columns start off-screen.

## Measured (I05 fix pass, headless Chrome, light and dark)

- Contrast on the Products screen: secondary text (`text-tertiary`) 7.8:1 light / 7.7:1 dark; `text-quaternary` 4.7:1 light / 7.7:1 dark; the Unlisted badge text 4.7:1 light / 7.7:1 dark; focus ring (brand-500 on white) 3.3:1, on the dark surface about 6:1 (computed from the token value). All meet WCAG AA (4.5:1 text, 3:1 non-text).
- Target size: the smallest measured button on the Products screen is 36px high; no button is narrower than 24px.

## Measured (M04 review pass, headless Chrome 1440px and 360px, light and dark, real components with fake data, no app shell)

- Contrast on the Listings matrix (computed from rendered colours, canvas-resolved sRGB, background composited through the ancestors): `text-quaternary` column header 4.54:1 light / 6.94:1 dark; `text-tertiary` helper, pager and field labels 7.5 to 7.8:1 light / 6.9 to 7.7:1 dark; error text 4.77:1 light / 6.85:1 dark. Badges (light / dark): warning 4.77 / 10.94, error 5.87 / 8.42, brand 6.16 / 8.59, success 4.72 / 10.67, gray 9.93 / 12.09. Unselected tab 4.74 light / 7.66 dark. All meet 4.5:1. Light-mode `text-quaternary` headers (4.54) and the success and warning badges (4.7 to 4.8) have little margin: do not lighten those tokens.
- Target size: after the fix every visible link, button, checkbox label and tab on the matrix (1440px) and on the cards, the command dialog and the channel drawer (360px) is at least 24px high and wide (smallest 24px). Before the fix the "Reset to inherited" buttons, the header "Select all" labels and the product title links were 20px high. Links inside a sentence (the Retry and "Switch to the flat list" buttons in notices) are inline and not enlarged.
- 360px: no page-level horizontal overflow on the cards, the preview dialog, the results dialog or the channel drawer (document scroll width 345px of 360px, the difference being the 15px scrollbar); the dialog is 313px wide and the drawer 330px.
- Focus: after Confirm the dialog moves to its results and focus is on the "Results" heading; closing the results returns focus to the Channel settings button of the first listing (the bulk bar that opened it is gone); closing the drawer returns focus to the Channel settings button that opened it.
- Not measured: the real app shell, touch targets on a real device, a real screen reader, Firefox and Safari.
