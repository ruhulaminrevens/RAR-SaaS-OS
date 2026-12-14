# RAR SaaS OS — Master Blueprint & Engineering Specification

Specification 1.0 | 2026-12-14 | Approved by owner via PR #1 | No application release

## 1. Purpose and scope
Universal configurable business WorkSuite for manufacturing, distribution, retail, commerce, services, software, import/export and corporate groups. One platform, isolated organizations, modular business capabilities, optional integrations and governed AI. Industry-specific regulated workflows (healthcare, banking etc.) require separate validated add-ons; do not claim universal regulatory compliance. Initial pilot profiles: synthetic distribution/manufacturing and commerce/retail, then authorized NABIAD/SUNMARK data only after migration approval.

## 2. Product principles
- Single sign-on, tenant switch, legal entity/branch scope, one party and product master per tenant with entity-specific settings.
- Tenant = contractual/security boundary; legal entity = books and fiscal boundary; branch/warehouse = operational boundary. Group reporting only across explicitly authorized entities within tenant; no cross-tenant consolidation by default.
- Shared accounting, stock, pricing, tax, approval and workflow engines. Modules own data and expose commands/events; no duplicate independent balance tables as sources of truth.
- Each enabled feature includes routes, persistence, server authorization, validation, audit, reports, error states, tests and documentation. No placeholder screens count as implemented.
- Independent deployment of existing systems; RAR SaaS OS never overwrites production records by default. No unnecessary paid subscriptions or infrastructure commitments without approval.

## 3. Proposed architecture and decision gates
```mermaid
flowchart TD
  W[Web/PWA] --> API[API + identity + policy]
  D[Desktop / field client] --> API
  P[Customer / supplier / employee portals] --> API
  API --> MOD[Modular monolith: business domains]
  MOD --> E[Ledger / inventory / tax / approval engines]
  MOD --> DB[(PostgreSQL)]
  E --> DB
  DB --> O[Transactional outbox]
  O --> WK[Workers / queue / reporting]
  WK --> I[Connector gateway]
  WK --> AI[AI tool gateway]
  I --> X[External ERP / shops / communication]
  AI --> API
```
Start modular monolith; separate workers and object storage; split services only on measured need. Stack (ADR-001 accepted 2026-12-14; earlier candidate named NestJS): React 19/TypeScript + Vite, accessible component primitives, Fastify 5 + TypeScript + plain SQL (`pg`), PostgreSQL 16 (also used for job queue, outbox and shared rate limiting), optional Redis-compatible cache only by later ADR, Docker, OpenAPI, OpenTelemetry; PWA IndexedDB; optional SQLite/Tauri desktop, Flutter mobile. Pin supported versions only after S002 proof and dependency review. Evaluate ERPNext/Odoo and existing RAR components by functionality, migration, license obligations, security and cost; no upstream code copying before license decision. Native ledger vs adapted ERP backend is open ADR; contracts remain invariant. DB RLS plus server authorization; connection pool uses transaction-scoped validated identity, no owner/BYPASSRLS app role. Deployment targets cloud shared, dedicated tenant, on-prem and hybrid; initial target local Docker then isolated staging. No mandatory paid service.

## 4. WorkSuite scope and configuration
[Module catalog](MODULE_CATALOG.md) and machine-readable [manifest](../spec/module-catalog.json) define 30 domains and navigation leaf IDs; business profiles seed module entitlements, roles, chart templates, tax locale, unit/warehouse defaults, workflows. A module may be disabled only after dependency and open-transaction checks; retained historical records remain readable to authorized users. Foundation modules M01/M02/M03 required; ledger and catalog/inventory dependencies enabled for financial/stock-producing modules. Tenant setup: select profile, legal identity, currency/timezone, fiscal year, roles, chart, opening stock/balances (approved balanced import), module activation, first reconciliation, pilot invitation.
- Distribution: sales, collections, stock, purchase, accounting, cash/bank, supply chain, reports.
- Manufacturing: above plus BOM, routing, work orders, QA, WIP, wastage.
- Retail: POS, stock, purchase, CRM, finance; optional commerce.
- Commerce: catalog, orders, payments, fulfillment, stock, CRM, social/inbox.
- Services/IT: CRM, proposal, invoice, projects, timesheets, helpdesk, HR.
- Import/export: supplier, LC/shipment, landed cost, stock, tax, finance.
- Corporate group: entity scope, consolidated reporting, intercompany reconciliation, approval, HR.
Country packs: Bangladesh-first BDT, Asia/Dhaka, Bangla/English; configurable fiscal periods, tax rules, effective dates, statutory formats; qualified local review required before legal/tax outputs.

## 5. Functional contracts
[Data model](DATA_ARCHITECTURE.md), [API & event contracts](API_CONTRACTS.md), [workflows](BUSINESS_WORKFLOWS.md), [security/AI](SECURITY_AI_POLICY.md), [UI](UI_DESIGN_SYSTEM.md). Approval workflows use draft → submitted → approved/rejected → executed/posted → reversed/cancelled under documented guards. State transitions through domain commands; no arbitrary status PATCH. Stock reservation, shipment, invoice, payment are separate lifecycles. Financial posting and stock ledger atomic inside domain transaction where required; durable outbox for external effects.

## 6. Integration ownership & migration
| Adapter | Initial scope | Authority / activation gate |
|---|---|---|
| NABIAD Smart Finance Suite / Tally | cash, bank, collection, ledgers, factory BOM | Existing authoritative books until signed cutover; read-only import and mapping, opening/period reconciliation, dual-run; never dual-write same ledger |
| SUNMARK Shop/Seller / WooCommerce | catalog, orders, payments, stock sync | Define per-field master and external IDs; sandbox order/refund/stock tests; one authoritative stock owner per SKU/location |
| RAR AI | provider-neutral intelligence | verify API/model availability, privacy and costs; local/cloud routing, no automatic cloud fallback for restricted data |
| RAR Inbox AI Assist | communication/drafts | verified authorized channel account, message IDs, consent, dedup and send approval |
| n8n workflows | event orchestration | signed webhooks, secret vault, idempotent command calls; no direct ledger edits |
| RAR AI Project OS | engineering governance | approved stable commit, adoption preview, preserve project-specific baseline; not a runtime business agent |
| Payment/courier/social/email | provider adapters | approved APIs and scopes, sandbox tests, signature and replay verification, rate limits, consent |
All adapter capability and actual repo/API availability remain unverified except the target repository baseline and framework README inspection. Connector contracts define direction, entity map, canonical owner, external ID, version, timestamps, error queue and reconciliation dashboard. No credential or production data in public repository.

## 7. Offline / hybrid
Offline allowlist: cached scoped catalog, own drafts, stock counts, field sales drafts, POS provisional sales where explicitly enabled. Device registry, encrypted local data where supported, bounded retention, tenant-scoped cache, logout purge, local operation IDs and monotonic sequence. Sync server validates identity and permissions again, deduplicates operation UUID, checks base version, resolves stock/price/tax conflicts via explicit review; never last-write-wins for balances. Device cannot issue authoritative final fiscal invoice or irreversible payments offline unless approved jurisdiction-specific design. Server-issued final document number, receipt mapping and conflict queue. On-prem uses same schema and APIs; no multi-master financial writes.

## 8. SaaS commercial model
Starter (retail), Professional (ERP/CRM/HR), Enterprise (manufacturing/group), AI add-on. Plans/entitlements separate from authorization. Platform billing separate from business ledgers. Trial, renew, suspend, export/terminate, grace and read-only data recovery policies require owner approval. Meter usage with signed/idempotent events; no automatic paid plan activation. White label/custom domain via verified domain ownership and TLS.

## 9. Delivery and governance
[Backlog](ENGINEERING_BACKLOG.md), [acceptance](ACCEPTANCE.md), [checkpoint](CHECKPOINT.md). Phase gates not dates; each task has dependency and acceptance. Engineering framework is separate from working repository. PR review, reproducible evidence, rollback plan, explicit authorization for migrations, main merge, release and deployment. Documentation baseline was approved by owner and merged in PR #1; runtime readiness is independent. Subsequent changes require ADR and updated contracts/catalog/tasks/tests. Specification version is not app version.

## 10. Open decisions / risks
ADR-001 engine selection & license; ADR-002 deployment/cost and tenant isolation tiers; ADR-003 inventory valuation & negative stock policy; ADR-004 Bangladesh finance/tax/payroll rules; ADR-005 identity and offline device security; ADR-006 integration master and migration; ADR-007 AI providers/retention/budgets; ADR-008 scale/SLO/load workload; ADR-009 subscription/license policy. Assign owners during S000; no implied approval. Main risks: cross-tenant leaks, incorrect postings, external sync duplication, offline conflict, scope creep, provider limits, unsupported sector compliance. Mitigate with gates and staged pilots.
