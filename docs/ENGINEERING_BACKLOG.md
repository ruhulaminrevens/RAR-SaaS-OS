# Engineering backlog — RAR AI Project OS execution

All tasks PLANNED, no code tests executed. Dependencies are hard gates unless owner-approved ADR revises them. Task IDs are stable project IDs, not GitHub issue numbers. Phase P0 specification/adoption, P1 foundation, P2 engines, P3 ERP, P4 WorkSuite, P5 commerce, P6 manufacturing, P7 AI, P8 hybrid, P9 SaaS, P10 release. Each task must expand into implementation/test subtasks if needed; do not change meaning silently.

| ID | Phase | Deliverable | Depends on | Acceptance evidence |
|---|---|---|---|---|
| S000 | P0 | Approve scope, ADR owners, pilot and risk register | — | Owner-approved spec; unknowns assigned |
| S001 | P0 | Verify/pin RAR AI Project OS; preview adoption | S000 | Exact commit, profile/risk, reviewed diff and validation |
| S002 | P0 | Engine/stack/license spike and ADRs 001–002 | S000 | Reproducible prototype, license inventory, deployment costs approved |
| S003 | P0 | Existing system API/data ownership discovery | S000 | Adapter inventory, source-of-truth matrix and gaps |
| S100 | P1 | Monorepo scaffold, local dev, CI and synthetic seeds | S001,S002 | Clean checkout builds; CI smoke evidence |
| S110 | P1 | Tenant/company/branch schemas and isolation | S100 | Two tenant isolation tests incl FKs/jobs/storage |
| S120 | P1 | Identity, memberships, RBAC, MFA, scopes | S110 | Deny-by-default endpoint tests, maker-checker |
| S130 | P1 | App shell, module registry, settings and business templates | S120 | Navigation and scoped switch; module dependency tests |
| S140 | P1 | Audit, approval engine, outbox, job runner | S120 | Immutable audit, replay, independent approval tests |
| S190 | P1 | Foundation acceptance | S130,S140 | P1 gate evidence |
| S200 | P2 | Party/catalog/SKU/UOM/pricing/tax foundations | S190 | Canonical master, decimal/rounding tests |
| S210 | P2 | Chart, periods, balanced ledger, reversal engine | S190 | Concurrent/duplicate/closed-period tests and TB |
| S220 | P2 | Stock movement, cost layers, reservations and transfers | S200,S210 | Valuation/negative stock/concurrency tests |
| S230 | P2 | Finance and stock posting fixtures | S220 | Fixture reconciles exact amounts and replay |
| S290 | P2 | Core engine acceptance | S230 | Finance owner review, P2 gate |
| S300 | P3 | Purchase PO/GRN/bill/returns | S290 | 3-way match and partial receipt tests |
| S310 | P3 | Sales quotation/order/fulfillment/returns | S290 | Credit, reservation and partial shipment tests |
| S320 | P3 | Invoicing, allocations, cash/bank/cheques | S300,S310 | AR/AP, cash, cheque and bank recon tests |
| S330 | P3 | Budget, expenses, tax packs and fiscal reports | S320 | Effective tax rules and local review |
| S340 | P3 | MIS/KPI dictionary, financial reporting and imports | S330 | Source lineage, exact reconciliation and import rollback |
| S390 | P3 | ERP finance pilot acceptance | S340 | Full P2P/O2C UAT and audit evidence |
| S400 | P4 | CRM pipeline and canonical party integration | S190,S200 | Conversion/dedup and scope tests |
| S410 | P4 | HR employee, attendance, leave and recruitment | S190 | PII protection and leave/shift tests |
| S420 | P4 | Payroll calculation, review and ledger | S410,S210 | Approved salary fixtures and GL reconciliation |
| S430 | P4 | Projects/tasks/timesheets/helpdesk | S190,S210 | Dependency/SLA and cost tests |
| S440 | P4 | Document and fixed asset management | S190,S210 | File isolation, scan, depreciation/disposal tests |
| S490 | P4 | WorkSuite acceptance | S400,S420,S430,S440 | Role journeys and PII tests |
| S500 | P5 | POS register/checkout/shift/returns | S390 | Atomic checkout/retry/shift tests |
| S510 | P5 | Commerce catalog/storefront/cart/order/refund | S390 | Order stock and payment lifecycle tests |
| S520 | P5 | Sandbox payment, courier, seller/customer portals | S510 | Signed webhook/replay, ownership/consent tests |
| S590 | P5 | Commerce acceptance | S500,S520 | Retail and commerce UAT |
| S600 | P6 | BOM/revisions/routing/work order/QA/WIP | S390 | Actual consumption/output/scrap cost reconciliation |
| S610 | P6 | Distribution, dispatch, shipment, LC/landed cost | S390 | Custody and landed-cost fixture |
| S690 | P6 | Manufacturing/distribution acceptance | S600,S610 | Factory + distribution UAT |
| S700 | P7 | Workflow versioning, retries, approvals and n8n adapter | S140,S390 | Replay/DLQ/kill switch tests |
| S710 | P7 | RAR AI gateway, policy/tool registry/evaluation | S700 | Injection, isolation and approval digest tests |
| S720 | P7 | Unified inbox, RAR Inbox AI adapter and social panel | S700 | Channel sandbox, consent/send approval/dedup |
| S790 | P7 | AI/automation acceptance | S710,S720 | No forbidden action; cost limits and audit |
| S800 | P8 | Offline queue, device identity and conflict resolution | S500,S120 | Retry, stale scope, loss and conflict simulation |
| S810 | P8 | NABIAD/Tally and SUNMARK adapters; dual-run sandbox | S003,S390,S590,S690 | Data mappings, source reconciliations, no live writes |
| S820 | P8 | Desktop/mobile/PWA and on-prem/hybrid packaging | S800 | Native device and restore/sync acceptance |
| S890 | P8 | Hybrid/integration acceptance | S810,S820 | Signed cutover plan, no unapproved production connection |
| S900 | P9 | Module entitlement, dependency and add-on registry | S130,S390 | Entitlement and upgrade/disable tests |
| S910 | P9 | Platform tenant lifecycle, plans, metering, billing | S900 | Separate platform ledger, suspend/export policy |
| S990 | P9 | Commercial SaaS acceptance | S910 | Billing/access/retention tests; no paid activation |
| S1000 | P10 | Full security, performance, accessibility and regression | S490,S590,S690,S790,S890,S990 | Acceptance matrix and reproducible evidence |
| S1010 | P10 | Disaster recovery, migration rehearsal, ops runbooks | S1000 | Measured backup restore, rollback and drill |
| S1020 | P10 | NABIAD/SUNMARK isolated UAT and owner approvals | S1010 | Signed UAT and reconciled sandbox |
| S1030 | P10 | Release readiness review and authorized deployment | S1020 | All mandatory gates PASS; explicit release authority |

## Execution protocol
Read AGENTS, approved blueprint, checkpoint and framework pinned revision. Claim one task, inspect actual baseline, define affected paths and tests, preview, implement on task branch, run relevant unit/integration/DB/contract/E2E/security/performance/visual checks; record commands, exit codes, artifact references and blockers; independent review, authorized PR, checkpoint. A failed/not-run required gate blocks completion. No dates or cost estimates implied. Update task status only on evidence; no automatic production deploy. Use RAR OS native task schema after adoption, map these IDs rather than inventing a second task truth.


## Status 2026-12-14
S001/S002 REVIEW (PR #2). S100 REVIEW (PR #3). S110, S120, S130, S140 and S190 REVIEW (PR #4, stacked). Foundation acceptance evidence: `docs/phase1/S190_FOUNDATION_ACCEPTANCE.md`. Phase 2 (S200 onward, including Accounting S210 and Inventory) starts only after the owner merges the chain and approves S190. Machine-readable status: `spec/task-catalog.json`.

## Status 2026-12-14 (Phase 2 start)
PR #2, #3 and #4 merged on owner authorization; main = `30d07d0`, CI green. **S190 ACCEPTED** by the owner for the applicable Phase 1 scope; its NOT_RUN items stay open for production acceptance. Owner authorized Phase 2 for S200 and S210 only. S200 and S210 are REVIEW on branch `ai/S200-S210-master-data-accounting` (evidence: `docs/phase2/S200_S210_MASTER_DATA_ACCOUNTING.md`, ADR-003, ADR-004). S220 and later remain PLANNED; S220 builds on the contracts in that report.

## Status 2026-12-15 (S220)
PR #5 (S200/S210) merged on owner authorization; main = `da48acf`, CI green. Owner authorized S220 only. S220 is REVIEW on branch `ai/S220-inventory-engine` (evidence: `docs/phase2/S220_INVENTORY.md`, ADR-005). S230 and S290 remain PLANNED and need explicit owner authorization.

## Status 2026-12-15 (S230)
PR #6 (S220) merged on owner authorization; main = `012e556`, CI green. Owner authorized S230. S230 is REVIEW on branch `ai/S230-posting-fixtures` (evidence: `docs/phase2/S230_POSTING_FIXTURES.md`, ADR-006). S290 remains PLANNED and needs explicit owner authorization.

## Status 2026-12-15 (S290)
PR #7 (S230) merged on owner authorization; main = `80f351b`, CI green. Owner authorized S290. S290 is REVIEW on branch `ai/S290-core-engine-acceptance` (evidence: `docs/phase2/S290_CORE_ENGINE_ACCEPTANCE.md`), waiting for the finance owner's review. S300 and later remain PLANNED and need explicit owner authorization.

## Status 2026-12-15 (S290 review)
The owner's review of PR #8 put S290 on HOLD: fix the FIFO defect, implement approval controls (threshold changes, reversals at or above thresholds, no source impersonation of engine journals, no backdated stock events) and re-run the full regression. Implemented on the same branch (migration 0011, `apps/api/test/db/s290-controls.test.ts`, reworked `s290-invariants.test.ts`). S290 stays REVIEW/HOLD until the owner confirms at a green CI head. Phase allocation from the review: bank S320; tax and matching S300/S310/S330; warehouse-level scope and lot/expiry before real use and G04 production; WIP/scrap S600; partial receipt and transfer cancellation before real rollout. S300 and later remain PLANNED and need explicit owner authorization.

## Update 2026-12-20 — S290 core ACCEPTED
Owner requested Phase 2 completion. PRs #5–#8 merged; S290 merge `6e13affd095a10cba06e67d07d832ab54690f504` from tested code `4ab7242c8d2f1f86c0baa0a16af62621372efaa6` ([CI job](https://github.com/ruhulaminrevens/RAR-SaaS-OS/actions/runs/50597371885/job/156124364540), SUCCESS: unit 18/18, DB 167/167, browser 28/28, audit 0, typecheck/build/spike PASS). Added migration 0012 and shared API/DB reversal policy: original policy cannot be weakened by later threshold changes, approval must match document/date/reason and checker scope; legacy missing snapshot fails closed. Three policies accepted: finance controller/owner proposes threshold change, distinct checker approves; large/originally approval-required reversals require checker; reversed numbers permanently reserved and correction gets new reference. This is G03/G04 core development acceptance only. Remaining production gates unchanged; S300/S310 PLANNED pending specific owner authorization; no deploy. See `docs/phase2/S290_CORE_ENGINE_ACCEPTANCE.md` and PR #8.

## Status 2026-12-20 (S300/S310)
Owner authorized S300 and S310. Both are REVIEW on branch `ai/S300-S310-purchase-sales` (evidence: `docs/phase3/S300_S310_PURCHASE_SALES.md`, ADR-007 proposed). Acceptance tests present: 3-way match, partial receipt, credit, reservation, partial shipment. S320 and later remain PLANNED and need explicit owner authorization.
