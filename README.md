# RAR SaaS OS

**AI-Powered Universal Business Operating System** · One Platform. Multiple Companies. All Business Operations.

একটি modular, multi-tenant Business WorkSuite — যেখানে ERP, Accounting, Inventory, CRM, HRM, Manufacturing, POS, eCommerce, Automation এবং AI একই নিরাপদ platform-এর মাধ্যমে পরিচালিত হবে। প্রতিটি প্রতিষ্ঠান নিজের business type অনুযায়ী module, workflow ও access configure করতে পারবে।

> **Development status:** Specification 1.0 approved · Phase 1 accepted · Phase 2 core (S200–S290) **ACCEPTED / MERGED** · কোনো application release বা deployment হয়নি।
>
> এই README হলো project overview ও visual roadmap। Approved [Master Blueprint](docs/MASTER_BLUEPRINT.md), ADR, contracts এবং acceptance criteria-ই engineering source of truth। Planned capability-কে implemented ধরে নেওয়া যাবে না।

## Contents

- [১. Project vision](#১-project-vision)
- [২. System architecture](#২-system-architecture)
- [৩. Multi-company structure](#৩-multi-company-structure)
- [৪. Complete module map](#৪-complete-module-map)
- [৫. Business workflows](#৫-business-workflows)
- [৬. Accounting and inventory integrity](#৬-accounting-and-inventory-integrity)
- [৭. AI, automation and integration](#৭-ai-automation-and-integration)
- [৮. Development roadmap](#৮-development-roadmap)
- [৯. Engineering and release gates](#৯-engineering-and-release-gates)
- [১০. Local development and repository](#১০-local-development-and-repository)
- [১১. Documentation and agent workflow](#১১-documentation-and-agent-workflow)

## ১. Project vision

### What problem does RAR SaaS OS solve?

একই প্রতিষ্ঠানে Purchase, Sales, Inventory, Accounts, HR, eCommerce ও MIS আলাদা system-এ রাখলে duplicate entry, stock mismatch ও reconciliation সমস্যা হয়। RAR SaaS OS-এর লক্ষ্য হলো **single source of truth** তৈরি করা: একবার source document তৈরি, অনুমোদিত engine-এর মাধ্যমে posting, তারপর একই verified data থেকে reports।

| Business profile | Configurable use case |
|---|---|
| Distribution | Distributor orders, stock, market dues, collections, cash/bank, route/dispatch |
| Manufacturing | Raw material, BOM, production, WIP, finished goods, wastage |
| Retail & wholesale | POS, barcode, pricing, stock, purchase and finance |
| eCommerce | Storefront, orders, payment, fulfillment and returns |
| Services / IT | CRM, quotation, project, timesheet, invoice, helpdesk, HR |
| Import/export | Supplier, LC, shipment, landed cost and reconciliation |
| Corporate group | Multiple legal entities, authorized consolidation and intercompany reconciliation |

**Bangladesh-first:** BDT, Asia/Dhaka, বাংলা ও English, configurable fiscal periods ও tax locale। অন্য দেশের configuration এবং statutory/tax/payroll compliance পৃথক qualified review সাপেক্ষে। NABIAD/SUNMARK হলো planned pilot profiles, কোনো live integration নয়।

### From scratch to a configurable workspace (target onboarding)

```mermaid
flowchart TD
    A["New organization"] --> B["Choose business profile"]
    B --> C["Set company, currency, fiscal year"]
    C --> D["Configure branches, warehouses, modules"]
    D --> E["Invite users, assign roles and scopes"]
    E --> F["Approve chart of accounts and master data"]
    F --> G["Preview and approve opening balances / stock"]
    G --> H{"First reconciliation valid?"}
    H -->|No| G
    H -->|Yes| I["Isolated pilot workspace"]
    I --> J["UAT and owner-approved rollout"]
```

## ২. System architecture

**Architecture approach:** native Modular Monolith + PostgreSQL business engines + asynchronous jobs। প্রথমে integrated foundation, future scaling কেবল measurement ও ADR অনুযায়ী।

```mermaid
flowchart TB
    U["Web client / React"] --> API["Fastify API"]
    P["Future PWA, desktop, mobile and portals"] -.-> API
    API --> AUTH["Identity, RBAC, entitlement, scope"]
    AUTH --> MOD["Domain modules"]
    MOD --> ENG["Ledger, stock, approval and posting engines"]
    MOD --> DB[("PostgreSQL 16 / RLS")]
    ENG --> DB
    DB --> OUT["Transactional outbox / job queue"]
    OUT --> WK["Background worker"]
    WK --> NOTI["Notifications / scoped jobs"]
    WK -.-> CON["Future connector gateway"]
    WK -.-> AI["Future AI policy gateway"]
    CON -.-> EXT["External ERP, stores and providers"]
    AI -.-> API
    MOD --> FILE["Scoped file storage"]
```

Solid lines: current foundations/engine building blocks; dashed lines: planned client types and integrations। সম্পূর্ণ business modules এখনও phase-wise delivery বাকি।

| Layer | Selected technology / approach |
|---|---|
| Frontend | React 19, TypeScript, Vite; responsive workspace shell |
| Backend | Fastify 5, TypeScript, domain modules, parameterized plain SQL (`pg`) |
| Database | PostgreSQL 16, RLS, composite scope keys, exact decimal arithmetic |
| Identity | Server-side sessions, secure cookies, MFA, CSRF, invitations and RBAC |
| Async processing | PostgreSQL outbox, job queue, leases, retry, dead-letter |
| Storage | Tenant/company-scoped file keys; production object storage design pending |
| Development | Node.js 22+, npm workspaces, Docker Compose, forward-only SQL migrations |
| Quality | GitHub Actions, real PostgreSQL tests, browser regression, dependency audit |
| Engineering OS | RAR AI Project OS; adopted v3.0.0, pinned commit `459ac1809e8e`, node / critical profile |

[ADR-001](docs/phase0/ADR-001-ENGINE.md) অনুযায়ী Fastify + SQL গৃহীত হয়েছে; NestJS বা ORM ব্যবহার করা হয় না। Redis, hosted services, paid AI, desktop/mobile runtime mandatory নয়। [ADR-002 deployment](docs/phase0/ADR-002-DEPLOYMENT.md) এখনও proposed; local development প্রথম target।

## ৩. Multi-company structure

Tenant হলো contractual/security boundary; Company হলো পৃথক legal entity ও accounting books; Branch/Warehouse হলো operational scope। একই tenant-এর product/party master share করা যায়, কিন্তু company-specific account, fiscal period, price/tax settings ও stock আলাদা থাকে।

```mermaid
flowchart TD
    ROOT["RAR SaaS OS platform"] --> T1["Tenant A: business group"]
    ROOT --> T2["Tenant B: independent business"]
    T1 --> A1["Company A1"]
    T1 --> A2["Company A2"]
    T2 --> B1["Company B1"]
    T1 --> MASTER["Shared tenant party / item master"]
    A1 --> B11["Branch / Warehouse"]
    A2 --> B12["Branch / Warehouse"]
    B1 --> B21["Branch / Warehouse"]
    A1 --> L1["Separate GL, periods and stock"]
    A2 --> L2["Separate GL, periods and stock"]
    B1 --> L3["Separate GL, periods and stock"]
```

### Logical data model (simplified ERD)

```mermaid
erDiagram
    TENANT ||--o{ COMPANY : owns
    TENANT ||--o{ MEMBERSHIP : grants
    USER ||--o{ MEMBERSHIP : joins
    TENANT ||--o{ PARTY : owns
    TENANT ||--o{ PRODUCT : owns
    PRODUCT ||--o{ SKU : variants
    COMPANY ||--o{ BRANCH : operates
    COMPANY ||--o{ WAREHOUSE : owns
    COMPANY ||--o{ JOURNAL : books
    JOURNAL ||--|{ JOURNAL_LINE : contains
    ACCOUNT ||--o{ JOURNAL_LINE : receives
    COMPANY ||--o{ ACCOUNT : defines
    WAREHOUSE ||--o{ STOCK_MOVEMENT : records
    SKU ||--o{ STOCK_MOVEMENT : references
```

এটি logical blueprint, exact migration schema নয়। [Full data architecture and ERD](docs/DATA_ARCHITECTURE.md) দেখুন।

### Security — every request follows the scope

```mermaid
flowchart TD
    R["API request"] --> A{"Valid session and membership?"}
    A -->|No| DENY["Deny / audit"]
    A -->|Yes| B{"Company scope, role, permission and entitlement?"}
    B -->|No| DENY
    B -->|Yes| TX["Begin transaction; set validated local scope"]
    TX --> RLS{"PostgreSQL RLS and business guards"}
    RLS -->|Refused| RB["Rollback / audit"]
    RLS -->|Allowed| EX["Read or approved domain command"]
    EX --> COMMIT["Commit"]
    COMMIT --> RESP["Return scoped result"]
```

- Default-deny RBAC, explicit deny wins; client UI is not security enforcement।
- Tenant/company composite FKs, transaction-local scope, application role has no table ownership or BYPASSRLS.
- Sensitive action → maker-checker; own request নিজে approve করা যাবে না।
- Scoped search, notifications, jobs, files এবং tamper-evident audit history। Platform admin স্বয়ংক্রিয়ভাবে tenant books দেখতে পায় না।
- Branch/warehouse-level fine-grained isolation এবং future reports/AI paths-এর complete coverage সংশ্লিষ্ট acceptance gate-এ প্রমাণ করতে হবে।

## ৪. Complete module map

Approved catalog-এ **30 business domains** আছে। নিচে phase অনুযায়ী সব module-এর target scope; phase label delivery readiness বোঝায় না।

| Phase | Module IDs and domains | Key output |
|---|---|---|
| P1 — Foundation | M01 Command Center · M02 Organization Management · M03 User Management | Scoped workspace, roles, MFA, configuration, navigation |
| P2 — Shared engines | M09 Product & Service · M10 Inventory · M11 Accounting | Canonical parties/items, UOM, pricing, chart, journal, stock & costing |
| P3 — ERP | M06 Sales · M07 Invoicing · M08 Purchase · M12 Cash & Bank · M13 Finance Management · M14 Tax & VAT · M28 Reports & BI | PO, GRN, invoice, AR/AP, receipts, payments, bank and MIS |
| P4 — WorkSuite | M05 CRM · M17 HRM · M18 Payroll · M19 Project Management · M24 Helpdesk · M25 Asset Management · M26 Document Management | Lead, employee, salary, tasks, SLA, assets and files |
| P5 — Commerce | M20 POS · M21 eCommerce | Checkout, orders, stock, refunds and settlement |
| P6 — Factory & supply | M15 Manufacturing · M16 Supply Chain | BOM, work order, WIP, QA, dispatch, landed cost |
| P7 — Intelligence | M04 AI Agent Hub · M22 Social Panel · M23 Unified Inbox · M27 Workflow Automation | Scoped insights, approved actions, communications, workflow jobs |
| P9 — SaaS control | M29 Add-ons Manager · M30 SaaS Administration | Entitlements, plans, platform lifecycle, billing (separate from company books) |

P0 governance, P8 hybrid/integration এবং P10 release are cross-cutting phases। Modules dependency-check ছাড়া enable/disable করা যাবে না।

**Complete navigation:** [Module & submenu catalog](docs/MODULE_CATALOG.md) · [Machine-readable module manifest](spec/module-catalog.json) · [UI design system](docs/UI_DESIGN_SYSTEM.md)

## ৫. Business workflows

নিচের diagrams **approved target workflow** — S230-এর engine fixtures আছে, কিন্তু Purchase/Sales/POS/Manufacturing ইত্যাদির full document/UI journey পরবর্তী phase-এ implement হবে।

### 5.1 Procure-to-Pay (Purchase → supplier settlement)

```mermaid
flowchart TD
    A["Purchase requisition / RFQ"] --> B["PO approval"]
    B --> C["Goods Receipt Note / partial GRN"]
    C --> D["Increase stock"]
    C --> E["Journal: Inventory Dr / GRNI Cr"]
    C --> F["Match PO + GRN + supplier bill"]
    F --> G{"Match and approval valid?"}
    G -->|No| H["Variance / exception review"]
    H --> F
    G -->|Yes| I["Supplier bill: GRNI Dr / AP Cr"]
    I --> J["Approved payment: AP Dr / Bank Cr"]
    J --> K["Bank and supplier reconciliation"]
```

### 5.2 Order-to-Cash (Sales → collection)

```mermaid
flowchart TD
    A["Lead / quotation"] --> B["Sales order"]
    B --> C{"Credit and availability check"}
    C -->|Fail| E["Exception / review"]
    C -->|Pass| D["Reserve available stock"]
    D --> F["Pick, dispatch and delivery"]
    F --> H["COGS Dr / Inventory Cr"]
    F --> G["Invoice: AR Dr / Revenue Cr"]
    G --> I["Collection: Cash or Bank Dr / AR Cr"]
    I --> J["Allocate and reconcile outstanding"]
    F --> K["Approved return"]
    K --> L["Reverse related revenue / cost as applicable"]
```

Journal examples are simplified accrual/perpetual-inventory flows; applicable tax, timing, variances, FX ও clearing rules finance-approved configuration অনুযায়ী হবে।

### 5.3 Manufacturing (Raw material → finished goods)

```mermaid
flowchart TD
    A["Demand / production planning"] --> B["Approved BOM revision"]
    B --> C["Work order"]
    C --> D["Issue raw materials to WIP"]
    D --> E["Actual consumption, overhead and wastage"]
    E --> F{"Quality check"}
    F -->|Reject| G["Rework / scrap with approval"]
    G --> E
    F -->|Pass| H["Finished goods receipt"]
    H --> I["Cost and WIP reconciliation"]
    I --> J["Variance review and work-order closure"]
```

Factory output: actual material usage, standard vs actual, wastage, WIP/FG valuation and batch/lot traceability — planned P6, not present in P2.

### 5.4 Cross-domain workflow summary

| Workflow | Target lifecycle |
|---|---|
| Stock transfer | Request → approval → dispatch → in-transit → receive → variance investigation |
| Cash/bank | Draft receipt/payment → approval → post → cash close/statement match → reconcile |
| POS & eCommerce | Checkout → reserve/ship or atomic POS sale → payment/settlement → approved refund/return |
| HR/payroll | Attendance freeze → salary calculation → HR review → finance approval → disbursement and GL tie |
| Project/service | Proposal → tasks → approved timesheet/expense → milestone invoice → collection |
| Fixed assets | Acquisition → capitalization → depreciation → transfer/maintenance → approved disposal |
| Period close | Stock, AR/AP, cash/bank, tax/payroll reconciliation → trial balance → approve adjustments → lock |

Full rules, exceptions and source ownership: [Business workflows](docs/BUSINESS_WORKFLOWS.md) · [API & event contracts](docs/API_CONTRACTS.md)

## ৬. Accounting and inventory integrity

Shared engines আলাদা module-এর duplicate balance তৈরি হতে দেয় না। Draft document কোনো final balance book করে না। Posting, journal, stock movement ও outbox যেখানে প্রযোজ্য একই database transaction-এ commit হবে।

```mermaid
flowchart TD
    A["Draft source document"] --> B["Submit and validate"]
    B --> C{"Independent approval needed?"}
    C -->|Yes| D["Checker review"]
    D -->|Rejected| X["Refuse / revise draft"]
    D -->|Approved| E["Posting engine"]
    C -->|No| E
    E --> I{"Idempotency, period, scope, stock and balance guards"}
    I -->|Refused| RB["Roll back entire transaction"]
    I -->|Valid| S["Write stock movement if applicable"]
    S --> J["Write balanced journal if applicable"]
    J --> O["Audit / transactional outbox"]
    O --> COM["Commit once"]
    COM --> REP["Reconciled reports"]
    COM --> REV["Controlled reversal / linked amendment"]
```

**Non-negotiable invariants**
- Total Debit = Total Credit; exact decimal values, not floating-point money।
- Posted journal/stock immutable; controlled reversal creates linked records।
- FIFO / weighted-average costing; negative stock refused by default।
- Idempotency and concurrency controls; duplicate requests must not double-post।
- Closed periods refuse new posting; authorized reopen with audit।
- Inventory valuation = GL inventory control balance; AR/AP subledger reconciles by party।
- S290-এর additional finance controls (threshold change approvals, original/current reversal policy snapshot ও exact approval matching, backdated stock guard, anti-source impersonation) **PR #8-এর মাধ্যমে merged**। Reversed document/source number permanently reserved; correction gets a new linked reference।

### One synthetic reference case (S230, BDT, no tax)

Opening cash 10,000; purchase 100 units × 50; sale 20 units × 80; collect 1,000; supplier payment 2,000; 2 units returned at original cost।

| Final balance after return | BDT / quantity |
|---|---:|
| Cash | 9,000 |
| Accounts receivable (AR) | 440 |
| Inventory (82 units) | 4,100 |
| Accounts payable (AP) | 3,000 Cr |
| Net profit | 540 |
| Assets = Liabilities + Equity | 13,540 = 13,540 |
| Trial balance difference / stock reconciliation errors | 0 / 0 |

Executed synthetic fixture evidence: [S230 posting fixtures](docs/phase2/S230_POSTING_FIXTURES.md) · [Reference fixture JSON](spec/fixtures/s230-reference-scenario.json)। এটি real company accounting data নয়।

## ৭. AI, automation and integration

AI business operator-এর সহকারী; financial posting, payment, sensitive access বা external publish নিজে অনুমোদন করবে না।

```mermaid
flowchart TD
    U["Authorized user request"] --> P["AI gateway: tenant scope and policy"]
    P --> R["Scoped read / retrieval"]
    R --> M["Explain, recommend or draft"]
    M --> T{"Requested action allowed?"}
    T -->|No| X["Block and audit"]
    T -->|Read only| A["Return scoped insight"]
    T -->|Review required| H["Human reviews exact action"]
    H -->|Reject or expired| X
    H -->|Approve| C["Authorized domain command"]
    C --> O["Audit and monitored result"]
```

Target AI capability levels: **L1 Observe → L2 Recommend → L3 Draft → L4 bounded execution** (L4 off until explicit opt-in and validation)। Provider-neutral routing, privacy, tool permissions, budgets, kill switch ও human review বাধ্যতামূলক।

| Planned adapter | Data authority / activation gate |
|---|---|
| NABIAD Smart Finance Suite / Tally | Existing books authoritative until signed cutover; read-only import, mapping, reconcile, dual-run |
| SUNMARK / WooCommerce | Define per-field owner; sandbox order, payment and stock reconciliation |
| RAR AI | Verify actual provider/API availability, data privacy, cost and policy before activation |
| RAR Inbox AI Assist / social | Authorized channels, consent, deduplicate, approval before send/publish |
| n8n / webhooks | Signed events, retry-safe domain commands, no direct ledger writes |
| Payment, courier, email | Reviewed API permissions, sandbox, signature/replay protection |

Future offline/hybrid: scoped local drafts/cache, device registry, operation IDs, retry/revalidation and explicit conflict review; never last-write-wins for financial balances। Existing live deployments remain independent. No unapproved third-party service or production connection।

[Security & AI policy](docs/SECURITY_AI_POLICY.md) · [Integration and offline design](docs/MASTER_BLUEPRINT.md)

## ৮. Development roadmap

Snapshot verified against `main` merge `6e13aff` and PR #8 tested head `4ab7242` on 2026-12-20। Status here is a snapshot, not a live deployment monitor.

```mermaid
flowchart TD
    P0["P0: Specification / adoption"] --> P1["P1: Foundation — accepted"]
    P1 --> P2["P2: Shared engines — accepted"]
    P2 --> G{"Owner authorizes P3?"}
    G -->|Pending| H["Wait for explicit P3 scope approval"]
    H --> G
    G -->|Approved| P3["P3: ERP finance"]
    P1 --> P4["P4: WorkSuite"]
    P2 -.-> P4
    P3 --> P5["P5: POS and commerce"]
    P3 --> P6["P6: Manufacturing and supply chain"]
    P3 --> P7["P7: AI and automation"]
    P5 --> P8["P8: Hybrid and integrations"]
    P6 --> P8
    P3 --> P9["P9: SaaS commercial"]
    P4 --> P10["P10: Production acceptance"]
    P5 --> P10
    P6 --> P10
    P7 --> P10
    P8 --> P10
    P9 --> P10
    classDef accepted fill:#d1fae5,stroke:#15803d,color:#14532d
    classDef review fill:#fef3c7,stroke:#b45309,color:#78350f
    class P1,P2 accepted
    class G,H review
```

Diagram simplified: hard task dependencies and required approvals are specified in [Engineering backlog](docs/ENGINEERING_BACKLOG.md), not implied by arrows.

| Phase | Tasks and delivery scope | Current status |
|---|---|---|
| P0 | S000–S003 scope, framework adoption, engine validation, existing-system discovery | Spec approved; adoption and PostgreSQL proof done; discovery/hosting/review decisions still open |
| P1 | S100–S190 foundation, isolation, identity, settings, approvals, audit/outbox | **Accepted** · [PR #2](https://github.com/ruhulaminrevens/RAR-SaaS-OS/pull/2), [#3](https://github.com/ruhulaminrevens/RAR-SaaS-OS/pull/3), [#4](https://github.com/ruhulaminrevens/RAR-SaaS-OS/pull/4) merged |
| P2 | S200 master data · S210 accounting · S220 inventory · S230 posting · S290 gate | **Accepted for G03/G04 core development** · [#5](https://github.com/ruhulaminrevens/RAR-SaaS-OS/pull/5), [#6](https://github.com/ruhulaminrevens/RAR-SaaS-OS/pull/6), [#7](https://github.com/ruhulaminrevens/RAR-SaaS-OS/pull/7), [#8](https://github.com/ruhulaminrevens/RAR-SaaS-OS/pull/8) merged |
| P3 | S300 Purchase · S310 Sales · S320 Cash/Bank · S330 Tax/Finance · S340 BI · S390 pilot | Planned; starts only with owner authorization after S290 |
| P4 | S400–S490 CRM, HR, payroll, projects, helpdesk, document/assets | Planned |
| P5 | S500–S590 POS, online store, payment/courier/portals | Planned |
| P6 | S600–S690 BOM, work order, WIP, supply/dispatch, landed cost | Planned |
| P7 | S700–S790 workflows, AI gateway, inbox/social | Planned |
| P8 | S800–S890 offline, authorized adapters, desktop/mobile/hybrid | Planned |
| P9 | S900–S990 entitlements, tenant lifecycle, plans, metering/billing | Planned |
| P10 | S1000–S1030 security/performance QA, DR, authorized UAT, release | Planned; no deployment |

### Latest acceptance evidence (recorded, not rerun for README)

| Evidence | P1 / S190 accepted | P2 / S290 PR #8 (accepted core) |
|---|---:|---:|
| Unit tests | 18/18 | 18/18 |
| PostgreSQL integration | 74/74 | 167/167 |
| Browser regression | 17/17 | 28/28 |
| npm audit | 0 vulnerabilities | 0 vulnerabilities |
| CI | Green at P1 merge | [Green at 4ab7242](https://github.com/ruhulaminrevens/RAR-SaaS-OS/actions/runs/50597371885/job/156124364540) |

S290 report-এর reworked invariant test: 4 seeds × 6 parallel workers × 40 attempts = 960 attempts; one outcome each, exact TB and stock/GL reconciliation, AR/AP party checks and replay unchanged। Technical review and owner-authorized core acceptance complete; additionally the new reversal-policy regression passed (including original controls after threshold changes). **Production acceptance নয়**। RAR scan, SBOM, full G08 load, disaster recovery, independent finance/security review এখনও NOT_RUN/pending; warehouse scope, lot/expiry, partial transfer receipt and after-dispatch correction, tax/bank/WIP production dependencies remain open।

[P1 acceptance report](docs/phase1/S190_FOUNDATION_ACCEPTANCE.md) · [S290 acceptance report](docs/phase2/S290_CORE_ENGINE_ACCEPTANCE.md)

## ৯. Engineering and release gates

```mermaid
flowchart TD
    A["Approved blueprint / task ID"] --> B["Verify main and open PRs"]
    B --> C["Focused implementation on task branch"]
    C --> D["Typecheck, DB, unit, E2E, security tests as relevant"]
    D --> E{"Required evidence PASS?"}
    E -->|No| C
    E -->|Yes| F["PR / independent review / checkpoint"]
    F --> G{"Owner authorizes merge?"}
    G -->|No| HOLD["Hold for review"]
    G -->|Yes| H["Merge exact reviewed change"]
    H --> I["Isolated staging, UAT, restore / rollback proof"]
    I --> J{"All required release gates and deploy approval?"}
    J -->|No| HOLD
    J -->|Yes| K["Authorized release and monitored deployment"]
```

| Gate group | Required evidence |
|---|---|
| G00–G02 | Approved baseline, clean build, dependency inventory, tenant isolation |
| G03–G05 | Accounting, inventory, end-to-end finance and domain workflows |
| G06–G07 | Security/privacy and AI policy |
| G08–G09 | Measured performance and UX/accessibility (including Bangla/English, A4 reports) |
| G10–G11 | Offline/connector correctness, backup/restore, incident recovery |
| G12–G14 | Qualified legal/commercial review, signed UAT, release authority and post-deploy evidence |

No direct main pushes, force pushes, skipped mandatory gates, unapproved migrations or production writes. NOT_RUN ≠ PASS. Merge and deploy are separately authorized. [Complete production acceptance matrix](docs/ACCEPTANCE.md)

## ১০. Local development and repository

Requirements: Node.js 22+, npm, Docker Compose (or local PostgreSQL 16). Use **synthetic development data only**.

```bash
git clone https://github.com/ruhulaminrevens/RAR-SaaS-OS.git
cd RAR-SaaS-OS
docker compose up -d
cp .env.example .env
npm ci
npm run db:migrate && npm run db:seed
npm run build && npm start
```

Local app: http://127.0.0.1:3000. Configure environment for local DB only; never point these commands at production. For Windows PowerShell, use `Copy-Item .env.example .env` instead of `cp` if needed। Dev credentials/configuration and separate frontend/API instructions: [S100 local foundation guide](docs/phase1/S100_FOUNDATION.md).

```bash
npm run typecheck
npm test
npm run test:db
npm run build
npm run test:e2e
npm audit
```

```text
RAR-SaaS-OS/
├── apps/
│   ├── api/                 # Fastify routes, domain modules and DB tests
│   └── web/                 # React workspace and browser tests
├── packages/
│   └── db/                  # SQL migrations, seed and scope helpers
├── docs/                    # Blueprint, ADRs, workflows, phase evidence
├── spec/                    # Machine-readable catalog, tasks and fixtures
├── .rar-ai/                 # Adopted engineering protocols and state
├── .github/workflows/       # CI
├── docker-compose.yml
├── AGENTS.md
└── README.md
```

## ১১. Documentation and agent workflow

| Document | Purpose |
|---|---|
| [Master Blueprint & Engineering Specification](docs/MASTER_BLUEPRINT.md) | Approved scope and target architecture |
| [Module catalog](docs/MODULE_CATALOG.md) / [manifest](spec/module-catalog.json) | Complete 30-domain module/submenu IDs and dependencies |
| [Data architecture](docs/DATA_ARCHITECTURE.md) | Logical ERD, scope keys and invariants |
| [API contracts](docs/API_CONTRACTS.md) / [Business workflows](docs/BUSINESS_WORKFLOWS.md) | Domain commands, events and posting rules |
| [Security / AI policies](docs/SECURITY_AI_POLICY.md) / [UI design](docs/UI_DESIGN_SYSTEM.md) | RBAC, AI approval, accessible responsive interface |
| [Engineering backlog](docs/ENGINEERING_BACKLOG.md) / [Acceptance gates](docs/ACCEPTANCE.md) | Stable task IDs, dependency gates and test criteria |
| [S000 approval](docs/phase0/S000_APPROVAL.md) / [Adoption runbook](docs/phase0/ADOPTION_RUNBOOK.md) | Owner decision and framework adoption |
| [ADR-001](docs/phase0/ADR-001-ENGINE.md) / [ADR-002](docs/phase0/ADR-002-DEPLOYMENT.md) | Accepted stack and proposed deployment |
| [S190 acceptance](docs/phase1/S190_FOUNDATION_ACCEPTANCE.md) / [S200–S210](docs/phase2/S200_S210_MASTER_DATA_ACCOUNTING.md) / [S230](docs/phase2/S230_POSTING_FIXTURES.md) | Phase-specific implementation and historical test evidence |
| [AGENTS.md](AGENTS.md) / [Checkpoint](docs/CHECKPOINT.md) / [Project state](.rar-ai/PROJECT_STATE.md) | Resume from verified remote head; older checkpoint entries may be stale |

Working project follows the separately maintained [RAR AI Project OS](https://github.com/ruhulaminrevens/RAR-AI-Project-OS) engineering protocol, not a runtime business AI agent। Verify and pin any future framework upgrade before adoption.

**Working-agent prompt (copy / paste):**

```text
Work on ruhulaminrevens/RAR-SaaS-OS using the approved RAR AI Project OS protocol.
Read AGENTS.md, README.md, Master Blueprint, Engineering Backlog, Acceptance,
and current checkpoint. Verify main, open PRs, exact task branch and head.
Execute only the owner-authorized task ID; preserve the established baseline.
Use focused validation, record actual PASS/FAIL/NOT_RUN, and create a reviewable PR.
Never bypass tenant isolation, finance/stock engines, approval or release gates.
Do not merge, deploy, run production migrations, or activate paid services
without explicit scope-specific approval.
Checkpoint: base/head, changed files, tests, blockers, PR and next safe action.
```

**Next safe step:** Phase 2 core accepted; [PR #8](https://github.com/ruhulaminrevens/RAR-SaaS-OS/pull/8) merged. S300 Purchase / S310 Sales শুরু হবে শুধু পরবর্তী owner authorization-এ। কোনো staging বা production deployment অনুমোদিত নয়।
