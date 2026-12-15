# S290 — Core engine acceptance (Phase 2 gate: G03 + G04 core)

Status: **REVIEW — waiting for the finance owner's review and sign-off.** Nothing merged, deployed or
released by this report. The owner authorized S290 on 2026-12-15 (10:04 Asia/Dhaka).

| Item | Value |
|---|---|
| Date | 2026-12-15 |
| Scope | S200 master data, S210 ledger, S220 inventory, S230 business posting engine (PR #5, #6, #7, all merged) |
| Base | `main` @ `80f351b` (CI `build-test` success) |
| Branch | `ai/S290-core-engine-acceptance` (S290 invariant tests, one engine fix in migration 0010, this report) |
| Environment | Linux container, Node 22.23.5, PostgreSQL 16.15, Chromium via Playwright 1.63.0 |
| Data | Synthetic seed (2 tenants, 3 companies) + test-created fixture companies FXT and INV; passwords generated per run |
| Framework | RAR AI Project OS v3.0.0 @ `459ac1809e8e`, profile node, risk critical |
| Reviewer | **Finance owner (Ruhul): pending.** No independent reviewer has signed off. |

## Commands and results (same revision, one run)
| Check | Command | Exit | Result |
|---|---|---|---|
| Typecheck | `npm run typecheck` | 0 | all workspaces |
| Unit | `npm test` | 0 | 18/18 |
| PostgreSQL integration | `npm run test:db` | 0 | **146/146** in 9 files: foundation 24, S110 18, S120 16, S130/S140 16, S200 11, S210 26, S220 20, S230 12, S290 3 |
| Build | `npm run build` | 0 | web bundle built |
| Browser regression | `npm run test:e2e` | 0 | **28/28**, [results](evidence/s290-browser-results.json) |
| Dependency scan | `npm audit` | 0 | 0 vulnerabilities |
| CI on `main` | GitHub Actions `build-test` @ `80f351b` | success | runs typecheck, unit, DB, browser, audit |
| Secret scan | `python3 rar.py --root . scan` | — | **NOT_RUN** (framework checkout not in this container) |

### New in S290: invariants under concurrent random load (`apps/api/test/db/s290-invariants.test.ts`)
Six parallel workers post 240 seeded random events (receipts with 6-decimal unit costs, issues with
invoices, returns, reversals, collections) for one FIFO and one weighted-average item in two warehouses.
Result of the recorded run: 209 booked, 21 reversed, 13 refused with expected codes (stock_insufficient 2,
posting_return_exceeds_issue 3, stock_layer_consumed 3, posting_has_returns 1, posting_return_invalid 1).
After the run, and again after replaying all 209 events in parallel (every one a replay, nothing changed):

- `stock_reconcile()` and `ledger_reconcile()`: every check 0
- trial balance difference 0; no negative balance or negative running balance in any movement
- receivable subledger (party lines) = receivable control account
- every posting's stock value = its journal's inventory movement

## Defect found by this acceptance run and fixed
**FIFO reversal across layers of the same age failed** (`duplicate`, 409). In CI the random run reversed an
issue that had consumed both a cost layer and the layer re-created by an earlier reversal of the same receipt
(same `layer_date` and `seq`); `stock_in_mirror` tried to insert two layers with the same key and the whole
posting was refused. Nothing was booked wrongly (the transaction rolled back), but a valid reversal or transfer
receipt could be refused. Fixed in `packages/db/migrations/0010_s290_fifo_mirror_fix.sql`: allocations of the
same age are merged into one layer (same quantity, value and age). Deterministic regression test "reverses an
issue that consumed a layer and its re-created twin" fails without the fix (`Already exists`) and passes with it.

## G03 Accounting — criteria and evidence
| Criterion | Result | Evidence |
|---|---|---|
| Balanced journals | PASS | DB check + deferred trigger (transaction and base); s210 "refuses unbalanced…"; s230 unbalanced event books nothing; S290 TB 0 |
| Immutable posting | PASS | Trigger guards, no grants; s210 "cannot be edited or deleted…"; s220/s230 engine-only writes |
| Exact synthetic fixture | PASS | `spec/fixtures/s230-reference-scenario.json` = `docs/BUSINESS_WORKFLOWS.md` scenario, exact to the minor unit incl. return |
| GL / stock tie | PASS | `stock_value_vs_gl` 0 in s220, s230, S290; valuation screen "Ties to the GL" in browser |
| AR / AP tie | PASS (control level) | Party required on control lines (`control_lines_without_party` 0); S290 subledger = control. Open-item matching/ageing: S300+ |
| Bank tie | NOT_APPLICABLE in P2 | No bank statement import yet (Cash & Bank module, P3) |
| Tax | NOT_APPLICABLE in P2 | Tax codes and effective-dated rates exist (S200); tax posting arrives with S300/S310 documents |
| FX and rounding | PASS | s210 "converts once per line, books rounding to the FX account…"; stock half-up once per movement (s220) |
| Closing / reversal | PASS | Period close/reopen incl. races, fiscal year close (s210); reversals for journals, stock documents and postings (s210, s220, s230, S290) |
| Concurrency / idempotency | PASS | Parallel posting, gapless vouchers, idempotency keys (s210); parallel issues/reservations (s220); parallel duplicate sources (s230); S290 random load |
| Maker-checker | PASS | Journals and stock adjustments above company thresholds (s210, s220, browser) |

## G04 Inventory (core) — criteria and evidence
| Criterion | Result | Evidence |
|---|---|---|
| Reservation races | PASS | s220 "parallel reservations never over-reserve…" |
| No negative stock (default) | PASS | CHECK + engine; s220 refusal and parallel issues; S290 no negative running balance |
| Costing | PASS | FIFO layers and weighted average with exact rounding (s220); S290 mixed methods under load |
| Transfer / return | PASS | Transfers with in-transit valuation (s220, browser); returns at original cost, never above issue (s230, S290) |
| Warehouse scope | PARTIAL | Company-level RLS and permissions per action (s220); per-user warehouse restriction not built (needed before multi-warehouse staff go live) |
| Lot / expiry | NOT_APPLICABLE in P2 | Not built (menu marks Lots & serials, Expiry as P2 placeholders); required before G04 production acceptance |
| WIP / scrap reconciliation | NOT_APPLICABLE in P2 | Manufacturing (P6); posting engine already supports WIP offsets |

## Finance owner review checklist (please tick or comment on the PR)
1. Reference fixture numbers in `docs/phase2/S230_POSTING_FIXTURES.md` match your expectation of the posting rules.
2. Chart template additions: 5200 Inventory adjustments and shrinkage, 2150 Goods received not invoiced.
3. Thresholds: journals ≥ 100,000 and stock adjustments ≥ 50,000 (DDL seed) need a second approver. Who may change them? (today: the journal threshold needs `accounting.settings.manage`, which the seeded accountant role also has; the stock threshold needs `inventory.valuation.manage`, owner only in the seed).
4. Large reversals (journals, stock documents, postings) currently do **not** need a second approver. Keep or change?
5. Costing follows posting order; back-dated stock movements do not re-cost later issues. Accept for P3?
6. A reversed source document number stays taken; a corrected document gets a new number. Accept?
7. Transfers cannot be cancelled after dispatch or received in part. Accept for P3?
8. Open gaps above (bank, tax posting, lot/expiry, warehouse-level user scope) are scheduled in their phases.

## Not run / not applicable (NOT_RUN is not PASS)
| Item | Status | Reason / next step |
|---|---|---|
| RAR secret scan for this revision | NOT_RUN | Framework checkout not available in this container; run before release |
| Load test at G08 size (100k SKUs / 1m ledger lines, 60–200 users) | NOT_RUN | Only the S290 concurrency run (240 events, 6 workers); proper load test before staging |
| SBOM | NOT_RUN | Unchanged from S190 |
| Independent security / finance review | NOT_RUN | Needs a named reviewer |
| Staging / production deploy, backup/restore drill | NOT_RUN | Not authorized |

## Decision requested
Finance owner review of this report and the checklist. If accepted, Phase 2 core (G03/G04 core scope) is
closed and P3 can start with S300 Purchase and S310 Sales on top of the posting engine, each on explicit
authorization.
