# PRODUCT.md — Marketplace Manager

Product context for design and copy work. Scope and testable requirements are in `docs/requirements.md`; this file does not add scope.

## Product

One workspace for a seller's physical inventory, marketplace listings, sales and management reports. The seller captures items through Telegram, reviews AI suggestions in the browser, approves listings and monitors exceptions instead of maintaining each marketplace by hand. A second marketplace listing must never be mistaken for a second physical unit.

## Users

Initially one owner/operator selling mostly unique items (quantity one by default). Daily jobs: add stock, review drafts, publish eligible products, manage channel differences, fulfil orders from marketplace links, resolve sync failures, review financial performance. A staff role may come later. There is no buyer-facing storefront.

## Design principles

Inventory-first. Dense but readable desktop tables, quick mobile capture. Confirmed state is clearly separate from pending state, and observed marketplace state is never invented. Actions state their scope (account, quantity, effect). Financial figures show their provenance, currency and as-of time. AI suggestions are marked and optional; no chat or AI agent is needed to use the app. Keyboard accessible, WCAG 2.2 AA target, 360px to desktop. Detail: `docs/product-design.md`.

## Not yet defined

No brand name beyond the working title, logo, palette or tone of voice has been supplied. Seller sites, currencies, policies, providers' app access and hosting are open dependencies (`docs/requirements.md` §6). Do not invent them; ask.
