# UI design system
Product target: original modern WorkSuite, reference sidebar pattern only; no copying proprietary assets. Desktop sticky collapsible left navigation, independently scrollable, search by label/keywords, active child and parent highlight, keyboard accessible disclosure, company/branch switcher, global command search, breadcrumbs, notifications, personal settings. ScrollSpy for long docs and in-page sections; route-based active state for app. Mobile drawer with focus trap, Escape/close and current route indicator; no horizontal primary navigation. Preserve context while changing module; company switch clears scoped caches and pending drafts prompt.

## Proposed tokens
| Token | Light | Dark |
|---|---|---|
| background | #F5F7FA | #101820 |
| surface | #FFFFFF | #18242F |
| text | #142334 | #EAF0F5 |
| muted | #526477 | #A7B7C7 |
| border | #DCE3EA | #344353 |
| primary | #0F766E | #5EEAD4 |
| danger | #B42318 | #FDA29B |
| warning | #92400E | #FCD34D |
Use semantic CSS variables; verify WCAG 2.2 AA contrast in rendered states, including charts, icons and focus. Font: self-host reviewed Latin/Bangla compatible fonts or system fallback; tabular numerals for money. Base 14–16px, headings 18/24/32, line-height 1.5. Spacing 4/8/12/16/24/32; radius 6/10/14; visible focus 2px. Min target 44px touch preferred; no color-only status. Layout breakpoint candidates 640/1024/1440; 240–272px expanded sidebar / 64px compact. Reduced motion support, no ornamental motion on transaction screens.

## Components and screen acceptance
App shell, tenant/entity selector, sidebar, KPI card with definition/as-of/source, data grid with server pagination, virtualize long lists when measured, filter bar, date/currency input, editable line item table, validation summary, form status bar, workflow timeline, approval panel, chart with table alternative, empty/skeleton/error/retry/offline/conflict states, audit drawer, document viewer, export job status, confirmation dialogs, accessible toast. Every list: search, filter, sort, pagination, authorized columns, detail/create/edit where supported. Every financial document: number, business date, entity, status, line details, totals, approval/posting links, audit, print/export. Preserve unsaved work; no optimistic final posting/stock/payment. Optimistic UI only reversible low-risk changes with rollback. No fabricated live KPIs; demo data labelled.
Responsive: 360/768/1024/1440 desktop/mobile snapshots, keyboard-only, screen-reader labels, reflow/zoom, Bangla text wrapping, currency formatting, print A4. Loading budgets from acceptance. Lazy modules, bundle splitting, caching scoped by tenant, cancellation/dedup, image/font optimization. Use adopted RAR design/performance audit and Playwright when available; NOT_RUN is not PASS.
