# DESIGN.md: Product UI as built (tasks I05, M04, M03, S05, OPS01)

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
- From 1024px: persistent 15rem sidebar with the destinations that exist (Overview, Products, Listings, Sales, Settings). No other navigation links are rendered; the mobile drawer lists the same five.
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
| Marketplace accounts (M03) | section of `/settings` (`components/app/accounts-section.tsx`) | Account cards (`<li><article>` with a named heading), provider catalog cards, `EnvironmentBadge` / `ConnectionBadge` / `HealthBadge`. Buttons carry `aria-label`s that start with the visible text and name the account ("Turn on Main shop"). |
| Add / reconnect account | `Modal` + `Dialog` (`account-add-dialog.tsx`) | Native `SelectField` for marketplace and region, `RadioGroup` for the environment (none selected), `Checkbox` for the Live confirmation, `Input` for the label. Not dismissable by an outside click; unsaved input is guarded by `useUnsavedGuard`. |
| Disconnect | `ConfirmDialog` + `Checkbox` (`account-disconnect-dialog.tsx`) | The confirm button stays unavailable until the acknowledgement box is ticked; the reason is linked with `aria-describedby`. |
| Sales (S05) | `SalesTable` / `SalesCards` (`components/app/sales-table.tsx`) | `Table` grid in a focusable named region with a sticky header; the order reference is a real button (`data-sale-open`), Enter on a row opens it too. Columns by width: sm 5 (Order, SKU, Units, Net item amount, Status badges), md 6 (adds Gross item amount), lg 16 (date, account, reference, SKU, units, currency, gross, fees, refunds, shipping, net, payment, fulfilment, match, conflict, removal). Below `sm`: one card per sale. No totals row: each amount is in its own currency. |
| Sale drawer | `SideDrawer` (`side-drawer.tsx`, `sale-detail-drawer.tsx`) | Right-hand modal like the channel panel (focus trapped, Escape and outside click close it, asks first when a correction or restock form holds input). Sections: Order, Line item, Money (figures, finance timeline, correction form), Stock (movements, restock panel), Removal on other marketplaces, History. |
| Manual sale | `Modal` + `Dialog` (`manual-sale-dialog.tsx`) | Form, preview, explicit confirm, result. Fields become read-only (not disabled) after the preview; once a record was attempted the request is fixed under its idempotency key and only "Start a new form" changes it. |
| Conflicts | tab panel + `SideDrawer` (`conflicts-panel.tsx`, `conflict-drawer.tsx`) | Cards (open first), drawer with the two orders side by side, stock now, a `RadioGroup` of the four kinds and a note. Count badge on the tab (the library's own `badge` prop is hidden below md, so a local `Badge` is used). |
| Automation (OPS01) | `AutomationScreen` (`components/screens/automation-view.tsx`), tabs Status / Tasks / Alerts | Status: attention list (`Notice`), worker and sync rows with `DisplayBadge`, figure tiles (`dl`), repairs with `ConfirmDialog`. Tasks: native `SelectField` filters, semantic `<table>` in a focusable named region from `md`, one card per task below, `Pager`. Task drawer: `SideDrawer` with Summary, Retry (explicit `ConfirmDialog` stating the effect), Marketplace change, Retry history and on-demand Linked activity. Alerts: delivery list with per-row "Send again", failed photos with "Try again". |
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

Marketplace accounts (M03; text + icon + colour; maps in `lib/accounts.ts`, a test covers every state):

| Kind | Values (label, icon, colour) |
|---|---|
| Environment | Mock (Beaker01, gray) / Sandbox (Tool01, blue) / Live = `production` (Globe01, orange). Different word, icon and colour; always beside the account name. A new environment from a server reads "Unknown environment" (warning). |
| Connection | Disconnected (LinkBroken01, gray) / Needs reconnecting (AlertTriangle, warning) / Connected, not enabled (PauseCircle, gray) / Connected and enabled (Link01, success). Unknown: "Connection not confirmed" (warning). |
| Health | Not checked yet (HelpCircle, gray) / Healthy (CheckCircle, success) / Degraded (AlertTriangle, warning) / Failing (XCircle, error) / Sign-in needed (AlertCircle, warning); shown as "Health: ..." with the fixed-code sentence under it. Unknown: "Health not confirmed" (warning). |

The section never shows a token, credential reference, OAuth code or state, the authorisation URL, or provider text: only fixed-code sentences (`ACCOUNT_MESSAGES`, `HEALTH_REASON_TEXT`, `ENABLE_BLOCK_TEXT`); unknown codes get a generic sentence. Enable is a disabled button with the reason as visible text next to it. A new connection is "Connected, not enabled" and the dialogs say so.

Sales (S05; text + icon + colour; maps in `lib/sales-messages.ts`, a test covers every code):

| Kind | Values (label, icon, colour) |
|---|---|
| Payment | Payment pending (Clock, gray) / Paid (CheckCircle, success) / Partly refunded and Refunded (ReverseLeft, warning) / Payment failed (XCircle, error) |
| Cancellation (shown only when not "none") | Cancellation requested (Clock, warning) / Cancelled (XCircle, warning) |
| Fulfilment | Not shipped (Clock, gray) / Shipped (Truck01, brand) / Delivered (CheckCircle, success) / Returned (ReverseLeft, warning) |
| Match | Matched (CheckCircle, success) / Unmatched (AlertTriangle, warning) always with the sentence "No local listing matched; no stock taken." as visible text |
| Conflict (shown only when not "none") | Conflict open (AlertCircle, error) / resolved (CheckCircle, success) / dismissed (XCircle, gray) |
| Removal elsewhere | Nothing to remove (gray) / Removing elsewhere (RefreshCw01, brand) / Needs attention (AlertTriangle, warning) / Removed elsewhere (CheckCircle, success) |
| Figure | known: the amount; estimated and incomplete: the amount with "Estimated" or "Incomplete: a part is missing" under it; unknown: the word "Unknown" in italics (never 0, never blank) |

A value a newer server sends is a warning "... not confirmed" with a sentence, never a quiet gray and never the raw code.

Unknown is never gray or quiet. A cell also shows, when true: "Wanted: ..." (desired differs), "Differs from marketplace" (drift), "(overridden)" price, the sentence for the last error code (never raw text), the open intent ("Publish in progress", "being checked" for an uncertain outcome), the approval badge (Approved / Approval out of date / Not approved) and the allowed actions in server order. A blocked action stays visible with its reason as text under the buttons, except where the state badge already says why (`STRUCTURAL_REASONS`); the channel panel lists every action with every reason. Sync now and reconcile are not rendered (not built).

Stock shows `available` (on hand minus reserved). When something is reserved the number carries a `title` attribute with the split (on hand, reserved). A product's `version` is shown in the header for support, not as a status.

## States

Every data region has loading (skeleton with a `role="status"` label), empty (a sentence on the next step plus an action), error (`role="alert"` with the public message and Retry) and stale (warning notice, the old rows stay, Retry offered). Loading never shows a spinner in the middle of content; skeletons match the final layout.

Marketplace accounts: loading skeleton (`role="status"` "Loading marketplace accounts"), empty ("No marketplace account connected yet" with Add account), error (`role="alert"` with Try again), stale notice, and a vault alert (`role="alert"`, the sentence of `vault_unconfigured` / `vault_key_invalid`) with every connect and reconnect action disabled and the reason as text. "Check connection" queues a job and says "Check queued" until the account's `lastCheckedAt` moves; it polls every 3 s at most 20 times, gives up after 3 failed reads in a row, and stops when the card unmounts. A version conflict shows the latest values and a "Reload latest values" button; the OAuth callback message is a dismissable `status` (success) or `alert` (error), and its URL parameters are removed with a replace.

Sales: loading (`TableSkeleton` "Loading sales", skeletons in the drawers), empty ("No sales yet": orders appear after a marketplace account is connected and its orders are read, or record a manual sale; with filters: "No sales match these filters" and Clear all filters), error (`role="alert"` with Try again), stale notice ("Showing older results"), a page past the end offers the first page. Conflicts: "No open conflicts" with the explanation of what a conflict is. The sale detail polls every 5 s while a removal elsewhere is in flight, at most 24 times in a row, gives up after 3 failed reads in a row (and says so), and stops when the drawer closes. After any write the sales, products and listings queries are invalidated; nothing is optimistic.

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

- Accounts (M03): the account list is read as a whole (no pagination; one owner, a handful of accounts). Details come from the list DTO; `getMarketplaceAccount` is used only to poll a check and to reload after a conflict. There is no UI to rename an account, change its region, or rotate credentials, and no owner notification when an account needs reconnecting (not built on the server). The mock's placeholder authorisation host does not resolve, so a mock connection is completed by hand (`docs/ui-data-contract.md`). Verified in headless Chrome with fake data only (no app shell, no real OAuth round trip).
- Listings (M04): the product tab finds its row by searching the matrix for its SKU (no product-id filter in the contract). Attributes and policies overrides are edited as JSON text. A failed target is retried from its cell, not from the results dialog. Verified in headless Chrome at 360px and 1440px (light and dark) with fake data only; not against a real database.

- Sales (S05): no nav badge for the open-conflict count (the shell has no sales context; the tab badge reads once and after writes, never on a timer); the manual sale takes a SKU (no product picker, the preview shows which product it is); dates are days or date-times in the browser's time zone; the account filter comes from the M03 account list plus a fixed "Manual sales" provider; no stock adjustment other than restock; no order link (none is stored). At `lg` the table is 2405px wide and scrolls inside its region. Verified in headless Chrome with fake data only, not against a real database.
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

## Measured (M03 frontend pass, headless Chrome 1440px and 360px, light and dark, real components with fake data, no app shell)

- Method: temporary Vite harness (deleted afterwards) rendering `AccountsSection` with the real components and a fake `AccountsApi`; Chrome driven over the DevTools protocol; contrast computed from rendered colours (canvas-resolved sRGB, background composited through the ancestors). Scenarios: list, details open, vault not configured, callback message, Add account dialog (also with Live chosen), Disconnect dialog.
- Contrast, lowest text per scenario: light 4.72:1 (the success "Connected and enabled" badge), "Needs reconnecting" 4.77, Disconnect 4.77, Live badge 4.92, "Health: Failing" 5.87; dark 4.96:1 (white on the brand "Add account" button), Disconnect 6.85, Mock Marketplace 7.66, Sandbox badge 8.08, "Health: Failing" 8.42; Disconnect account (dialog, dark) 4.77. All meet 4.5:1, with little margin on the light success and warning badges (do not lighten those tokens). The vault alert measured 4.36:1 in light mode with `text-error-primary` on the error surface, so its text is `text-primary` (the icon and border carry the colour); the shared `ErrorState` still uses `text-error-primary` on that surface and was not re-measured on it.
- Target size: every button is at least 36px high and 78px wide (the "Show details" toggle was a 20px-high link button and is now a `tertiary` button). The only elements under 24px are the text of the field labels in the Add account dialog (20px high; the select and the input they name are 40px high).
- 360px: no horizontal overflow in any scenario (document width equals the viewport; the -15px difference at 1440px is the dialog scrollbar). Cards stack, badges wrap.
- Not measured: the real app shell, a real OAuth round trip, touch targets on a real device, a screen reader, Firefox and Safari, focus order by hand in a browser (covered in jsdom tests only).

## Measured (S05 frontend pass, headless Chrome 360px and 1280px, light and dark, real AppShell and Sales components with fake data)

- Method: temporary Vite harness (deleted afterwards) rendering `AppShell` + `SalesScreen` with a fake `SalesApi`; Chrome driven over the DevTools protocol, light and dark through emulated `prefers-color-scheme`; contrast computed from rendered colours (canvas-resolved sRGB, background composited through the ancestors); widths 360 and 1280 for every scenario, plus 1024, 768 and 640 for the table. Scenarios: orders, sale drawer, correction and restock forms open, restock preview and result, manual sale form, preview and result, Conflicts tab, conflict drawer, empty state.
- 360px: no page-level horizontal overflow in any scenario (document scroll width 360 of 360; at 1280 it equals the viewport width less the 15px scrollbar). The table region at 1280 is 975px wide with 2405px of content (16 columns), at 1024 719 of 2405, at 768 688 of 985 (6 columns), at 640 560 of 828 (5 columns); the page itself never scrolls sideways and the header stays `position: sticky`.
- Contrast (lowest text per scenario, drawers and dialogs scanned on their own): light 4.72:1 (sale drawer), 4.77 (manual sale preview), 4.96 (manual sale form and result, conflict drawer); dark 4.96:1 (page, preview and result) and 7.66 (forms). All new text and badges (payment, fulfilment, match, conflict, removal, figure notes, "Unknown") are at or above 4.5:1 in both modes. The page-level light scan includes one text below 4.5:1 that is not part of this task: the account menu's avatar initials in the shell (`text-quaternary text-sm font-semibold`, 4.35:1). It is reported, not changed here.
- Target size: every visible button, link, tab, select and text input in every scenario is at least 24px high and wide. The only measured elements under 24px are the visually hidden native checkbox and radio inputs (13x13), whose labels are the real targets (checkbox label 302x80 at 360px and 583x40 at 1280px; radio labels 328x60 and 609x40), and the skip link while it is not focused (32x16).
- Focus: opening a drawer puts focus on the dialog; Escape returns it to the order reference button (cards, 360px) or to the grid row (1280px, where the row holds focus); the manual sale preview moves focus to "What would happen", the result to "Sale recorded"; the restock preview to its heading and the result to "Units put back in stock"; closing the manual sale dialog returns focus to "Record a manual sale". When the opener is gone the page title takes focus (seen in Chrome before the opener got its marker, and covered by `restoreFocus`).
- Not measured: a real server and database, touch targets on a real device, a real screen reader, Firefox and Safari, long real order references beyond the one wrapping row in the fixture.

## Automation (OPS01; text + icon + colour; maps in `lib/automation-messages.ts`, a test covers every code)

| Kind | Values (label, icon, colour) |
|---|---|
| Task status | Waiting (Clock, gray) / Retrying (RefreshCw01, warning: a waiting task that already failed an attempt) / Running (RefreshCw01, brand) / Done (CheckCircle, success) / Failed (XCircle, error) / Cancelled (Minus, gray) |
| Retry outcome | Will retry (warning) / Waiting for the marketplace (gray) / Gave up (error) / Cannot succeed (error) |
| Marketplace change | Waiting / In progress / Done / Failed / Outcome not confirmed (HelpCircle, warning, with "The marketplace may or may not have applied it...") / Cancelled |
| Alert delivery | Waiting to send (gray) / Sent (success) / Not sent (error) / Held back (Bell01, warning) |
| Sync | Up to date (success) / Behind (warning) / Marketplace is slow (gray, the provider's own delay) |

Failure reasons are sentences from fixed codes (never provider text); a code this build does not know reads "does not recognise ... not confirmed". A retry the server will refuse is not offered: the drawer shows the sentence instead of the button. Every repair and the retry ask first and name the effect.

## Measured (OPS01 frontend pass, headless Chrome 360px and 1280px, light and dark, real Automation components with fake data, no app shell)

- Method: temporary Vite harness (deleted afterwards) rendering `AutomationScreen` with a fake `AutomationApi`; Chrome driven over the DevTools protocol, light and dark through emulated `prefers-color-scheme`; contrast computed from rendered colours (canvas-resolved sRGB, background composited through the ancestors, the drawer scanned on its own). Scenarios: Status (every attention item), Tasks, Alerts, and the task drawer with linked activity open.
- Contrast, lowest text per scenario: light 4.72:1 (the success "Running" badge) to 4.74:1; dark 4.96:1 (the primary "Retry this task" button) and 8.13:1 elsewhere. All meet WCAG AA.
- 360px: no horizontal overflow in any scenario (document scroll width 360 of 360; 1280px: equal to the viewport less the scrollbar). Tasks become cards below `md`, the drawer fills the width.
- Target size: no visible button, link, tab or select under 24px in any scenario.
- Focus: opening a task puts focus inside the dialog; Escape returns focus to the task button that opened it.
- Not measured: the real app shell and route, a real server and database, touch targets on a real device, a screen reader, Firefox and Safari. Known gaps: the Tasks tab has no account filter control (the URL and server accept `account`); the Status tab polls every 30 s only while visible; the overview's lag and long-running figures come from ledger rows, so a row that disagrees with the queue shows until "Check the job record" is run.

## Reports (RPT02; maps in `lib/report-messages.ts`, `lib/reports.ts`)

- Layout: filter card (draft, applied by "Run report"; collapsed behind "Filters (n active)" below `sm`), status strip (as-of, period and basis, metric versions), underline tabs, then per metric a heading with a `code` chip `id vN`, a one-line description, per-currency blocks (`CurrencyHeading`), stats (`dl`), bar list or table, and a `details` "How this is calculated". Tables sit in focusable named scroll regions.
- Charts are `BarList`: a labelled list (label, bar, value as text); deductions are striped and marked "(deduction)", unknown has no bar and says Unknown, coverage uses four fills plus a text line. No colour-only meaning, no chart library.
- Figures: known = amount; estimated and incomplete = recorded amount plus a sentence; unknown = italic "Unknown" plus the reason with a help icon.
- Measured (headless Chrome, harness deleted afterwards, real components with fake data, no app shell; the iframe trick gave a true 360px viewport, since headless Chrome clamps windows to 500px): 360px and 1280px, light and dark, Sales, Sales by account, Inventory, Listings, Automation, and a failed refresh. Horizontal overflow: none (360px: 348 of 360, the scrollbar; wide tables scroll inside their own region). Lowest text contrast 4.74:1 light (inactive tab) and 4.96:1 dark; all AA. No visible control under 24px at 1280px (filters are collapsed at 360px, so their size was measured at 1280px only). Not measured: the real shell and server, a screen reader, touch targets on a device, Firefox and Safari.

## Saved reports (RPT04)

- The Saved reports panel sits between the filters and the report on `/reports`: one list item per report (name, schedule badge `Scheduled` / `Schedule paused` / `Schedule switched off`, period in words and as resolved now, file, filters in words, schedule sentence and next run, newest run with its status badge and download link), then Open, Run now, History, Edit, Pause or Resume, Delete as small secondary buttons (wrapping at 360px). Status is always text plus colour (badges: Preparing brand, Ready success, Failed error, Expired gray, Not run warning). The Export button is in the page header next to Refresh.
- Dialogs follow the manual-sale pattern (Untitled UI modal, sticky footer, unsaved-work guard). A switched-off schedule is a warning notice inside its row with the reason and what to do; every failure of an action is an inline sentence with Try again when repeating can help; a failed refresh keeps the list and says so.
- Measured in headless Chrome at 1280px and 360px, light and dark (real components with fake data, no app shell, throwaway Vite harness not committed): no page-level horizontal overflow (document 360px wide at 360px; the RPT02 sales table scrolls in its own region), no button, link or select under 24px (the download links were 16 to 20px and got a 24px minimum), lowest text contrast 4.7:1 light and 4.8:1 dark in the panel, dialogs and list states. One shared-component finding left open: the title of `ErrorState` (`text-error-primary` on `bg-error-primary`) measures 4.36:1 in light mode (below 4.5:1); it is a token pair used app-wide, not changed here.

## Contrast fixes (H05)

- Measured by `apps/web/test/ui/contrast.test.ts` from the real token values (light / dark). Shell avatar initials: `text-quaternary` on `bg-tertiary` was 4.35:1 light; the avatar now passes `contentClassName="bg-secondary"` (neutral-50), giving 4.53:1 light / 6.91:1 dark (little margin: do not lighten `text-quaternary`). Shared `ErrorState` title and message: `text-error-primary` on `bg-error-primary` was 4.36:1 light; now `text-error-primary_hover` (red-700 / red-300), 5.88:1 light / 8.40:1 dark. Tokens unchanged, so other users keep their values (`text-quaternary` on `bg-primary` 4.73 / 7.63, `text-error-primary` on `bg-primary` at least 4.5 both modes).
