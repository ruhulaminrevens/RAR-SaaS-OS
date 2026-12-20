# S290 — Core engine acceptance (Phase 2 gate: G03 + G04 core)

## 2026-12-20 — Owner-authorized Phase 2 core closure

**ACCEPTED for G03/G04 core development scope.** PR #8 merged as `6e13affd095a10cba06e67d07d832ab54690f504` following the owner's explicit completion request and technical review. This is not independent human finance/security sign-off, production acceptance or deployment.

- Final reviewed code head: `4ab7242c8d2f1f86c0baa0a16af62621372efaa6`; [CI job 156124364540](https://github.com/ruhulaminrevens/RAR-SaaS-OS/actions/runs/50597371885/job/156124364540) SUCCESS: typecheck, 18/18 unit, **167/167 PostgreSQL**, web build, **28/28 browser**, dependency audit 0 vulnerabilities, S002 PostgreSQL spike.
- The previous head's 166/166 report is historical. Run 50597200958 initially had 166/167 because the new regression used a storekeeper without reversal permission. Re-ran with an authorized owner and separate finance checker without weakening permissions; final CI succeeded.
- Initial thresholds confirmed: journal >= 100,000 and stock adjustment >= 50,000 in company base currency (inclusive, gross/absolute value). Owner or finance controller proposes; distinct authorized checker approves changes; ordinary accountant cannot change them; audit old/new and fail closed.
- Large reversals and originals subject to approval require an independent checker. Migration 0012 records original policy at posting, applies the stricter original/current requirement, matches exact approved document/date/reason and checker scope. Legacy journal rows without a snapshot fail closed. Shared API/DB rule and focused regression cover all three engine paths, threshold disable and mismatched action.
- Reversed numbers remain permanently reserved. Corrections require new identity/reference; prior posting and reversal remain immutable and linked. No duplicate replay.
- All remaining production-only exclusions and NOT_RUN items below remain open, including warehouse-user scope, lot/expiry, partial receipts/after-dispatch corrections, tax/bank/WIP, RAR scan, SBOM, G08 load, DR and independent human review. S300/S310 remain planned pending specific owner authorization. No production migration/deployment.

The report below records the earlier December 15 review and evidence; the closure above supersedes its historical HOLD, pending reviewer and merge-request statements.

Status: **REVIEW / HOLD — the finance owner's review of PR #8 (2026-12-15) asked for defect fixes, approval
controls and a full regression before Phase 2 closure is considered. This revision implements them (see
"Owner review of PR #8: decisions and implementation").** Nothing merged, deployed or released by this report.
The owner authorized S290 on 2026-12-15 (10:04 Asia/Dhaka). No S300/S310 work is authorized.

| Item | Value |
|---|---|
| Date | 2026-12-15 |
| Scope | S200 master data, S210 ledger, S220 inventory, S230 business posting engine (PR #5, #6, #7, all merged) |
| Base | `main` @ `80f351b` (CI `build-test` success) |
| Branch | `ai/S290-core-engine-acceptance` (S290 tests, FIFO fix in migration 0010, finance controls in migration 0011, this report) |
| Environment | Linux container, Node 22.23.5, PostgreSQL 16.15, Chromium via Playwright 1.63.0 |
| Data | Synthetic seed (2 tenants, 3 companies, new synthetic user finance@demo.example with role finance_controller) + test-created fixture companies FXT and INV; passwords generated per run |
| Framework | RAR AI Project OS v3.0.0 @ `459ac1809e8e`, profile node, risk critical |
| Reviewer | **Finance owner (Ruhul): pending.** No independent reviewer has signed off. |

## Commands and results (same revision, one local run; CI result for the exact head is posted on PR #8)
| Check | Command | Exit | Result |
|---|---|---|---|
| Typecheck | `npm run typecheck` | 0 | all workspaces |
| Unit | `npm test` | 0 | 18/18 |
| PostgreSQL integration | `npm run test:db` | 0 | **168/168** in 10 files: foundation 24, S110 19, S120 16, S130/S140 16, S200 11, S210 26, S220 20, S230 12, S290 invariants 8, S290 controls 16 |
| Build | `npm run build` | 0 | web bundle built |
| Browser regression | `npm run test:e2e` | 0 | **28/28** |
| Dependency scan | `npm audit` | 0 | 0 vulnerabilities |
| CI on the PR head | GitHub Actions `build-test` | see PR | typecheck, unit, DB, browser, audit; Phase 2 closure needs this green at the exact head |
| Secret scan | `python3 rar.py --root . scan` | — | **NOT_RUN** (framework checkout not in this container) |

No test was skipped, relaxed or removed. Changed expectations, each because of an intended control:
S110 privilege map (`inventory_settings` is now SELECT + column grants only; new test pins the column grants),
foundation member count 5 → 6 (new synthetic finance controller).

### Invariants under concurrent random load (`apps/api/test/db/s290-invariants.test.ts`)
Reworked after the review. Four schedules (seeds 20261215, 7, 42, 1001), each on its own accounting day so no
stock event is backdated. In each, six parallel workers make 40 attempts each (240 attempts): receipts with
6-decimal unit costs, shipments with invoices to two customers, returns, reversals, customer collections,
supplier bills (GRNI against payables) and supplier payments, for one FIFO and one weighted-average item in two
warehouses.

- **Definitions.** An *attempt* is one worker step. Every attempt has exactly one outcome: `booked` (a new
  posting), `reversed` (a reversal of an earlier posting), or `refused:<code>` with a code from the expected
  list. Any other error fails the schedule. The test asserts attempts = 240 = sum of outcomes = sum by kind.
- **Draining.** Workers run under `Promise.allSettled`; a failure is reported only after every worker has
  finished, so the database is never inspected while another worker still writes.
- **Independent subledger.** The test computes the expected receivable (per customer) and payable (per
  supplier) in integer cents from the events it booked and reversed, without reading the ledger, and compares
  that, per party and in total, with the control accounts 1130 / 2110. Lines on control accounts without a
  party must be zero.
- **Exact assertions.** Trial balance = 0 in base and transaction currency (numeric equality in PostgreSQL);
  stock valuation = inventory GL (numeric equality); reconciliation checks compared as exact zeros.
- **Replay.** After all schedules pass, the booked events are frozen (immutable snapshot) and replayed in
  parallel: every one is a replay with the same posting and journal ids, and nothing changes.

Recorded local run (outcomes per seed; attempts 240 each):

| Seed | booked | reversed | refused (by code) | sum |
|---|---|---|---|---|
| 20261215 | 195 | 21 | stock_insufficient 9, posting_already_reversed 7, posting_return_exceeds_issue 5, stock_layer_consumed 2, posting_has_returns 1 (= 24) | 240 |
| 7 | 214 | 20 | posting_already_reversed 1, posting_has_returns 2, posting_return_exceeds_issue 2, stock_layer_consumed 1 (= 6) | 240 |
| 42 | 208 | 17 | posting_return_exceeds_issue 10, posting_has_returns 3, stock_layer_consumed 2 (= 15) | 240 |
| 1001 | 217 | 14 | posting_already_reversed 2, posting_has_returns 2, posting_return_exceeds_issue 2, stock_layer_consumed 2, posting_return_invalid 1 (= 9) | 240 |

The interleaving of workers is not deterministic, so exact counts can differ between runs; the assertions
(one outcome per attempt, every invariant) do not. The earlier report's count (209 + 21 + 13 = 243 ≠ 240, and a
refusal list summing to 10) was wrong: it counted reversal attempts that were refused twice. Withdrawn.

## Defect found by this acceptance run and fixed
**FIFO reversal across layers of the same age failed** (`duplicate`, 409). In CI the random run reversed an
issue that had consumed both a cost layer and the layer re-created by an earlier reversal of the same receipt
(same `layer_date` and `seq`); `stock_in_mirror` tried to insert two layers with the same key and the whole
posting was refused. Nothing was booked wrongly (the transaction rolled back), but a valid reversal or transfer
receipt could be refused. Fixed in `packages/db/migrations/0010_s290_fifo_mirror_fix.sql`: allocations of the
same age are merged into one layer (same quantity, value and age). Deterministic regression test "reverses an
issue that consumed a layer and its re-created twin" fails without the fix (`Already exists`) and passes with it.
The fix does not catch or swallow unique violations (23505); it removes their cause.

## Follow-up 2026-12-20 (owner closure review)
- **Migration 0012 (owner):** the reversal guard keeps the original posting-time approval requirement
  (`journals.reversal_approval_required_at_post`; older journals without it fail closed) and applies any stricter
  current threshold; the approval must match the exact document, date and reason and be executed in the
  checker's own scope. Shared rule `ledger_reversal_needs_approval` used by API and database. Test
  "retains original journal, adjustment and business-posting controls after both thresholds are disabled".
  CI at `e9cbb74` failed on that test because the storekeeper (no `inventory.adjustments.reverse`) requested
  the adjustment reversal; fixed in `4ab7242` (owner requests, finance controller approves; CI green). This
  branch adds two assertions: the owner's own approval is refused (403) and the finance approval is `approved`.
  No rule changed.
- **Second defect found by the random run, fixed in migration 0013:** a return posting and the reversal of the
  issue it returns could deadlock (~1 local run in 10: `deadlock detected`). `business_post` locked stock rows
  before the returned issue's posting row; `business_posting_reverse` locks them the other way round. Now the
  posting rows are locked first, in id order. Nothing was booked wrongly before (PostgreSQL aborted one
  transaction), but a valid action failed. Deterministic regression "a return and the reversal of its issue, at
  the same time" (15 races) fails 3/3 without 0013 and passes with it; the random invariant file passed 20/20
  consecutive local runs with 0013.

## Owner review of PR #8: decisions and implementation
Migration `packages/db/migrations/0011_s290_finance_controls.sql`, API, UI and tests
`apps/api/test/db/s290-controls.test.ts` (15 tests).

| # | Owner decision | Implementation | Evidence |
|---|---|---|---|
| 1 | Reference fixture ACCEPTED | unchanged | s230 |
| 2 | 5200 / 2150 accepted | unchanged | s230 |
| 3 | Keep 100,000 journal / 50,000 stock thresholds (gross, base currency); the accountant may not change them; only finance controller / owner proposes; a distinct authorized checker approves any change incl. lowering or disabling; old/new audited; fail closed | `rar_app` lost write access to both threshold columns. A change is a `finance.threshold-change` approval request (proposer needs `finance-controls.thresholds.propose`: owner, new role finance_controller; checker needs `finance-controls.thresholds.approve`: owner, finance controller, admin; the database refuses self-approval). It is applied only by `finance_threshold_apply` (rar_ledger) for an approved request, re-checking at execution that the value is still the one the request was made against (`THRESHOLD_CHANGED`, request fails). Audit `finance.threshold.change` with from/to/approval/requester. A change applies to actions after it; nothing is re-evaluated retrospectively | controls: "rar_app has no write access…", "an accountant cannot change…", "the finance controller proposes…", "lowering or disabling…stale…stock threshold", "fails closed when nobody else may approve" |
| 4 | Reversals ≥ threshold need approval (journal, stock document, business posting), original absolute base value, no self-approval, no engine bypass | Enforced in `ledger_reverse`, the single reversal path of all three: if the original journal's gross base total ≥ journal threshold (or a stock adjustment's gross value ≥ stock threshold) it refuses (`REVERSAL_NEEDS_APPROVAL`) unless an approved request of kind `ledger.journal-reverse` / `inventory.adjustment-reverse` / `posting.reverse` targets that journal. API returns 202 + approval; the approver's executor performs the reversal atomically with audit and link; reversal stays idempotent (`JOURNAL_ALREADY_REVERSED`) | controls: "journal: …", "stock adjustment: …", "business posting: …", "a small journal reverses at once" |
| 5 | Reject backdated stock events that precede later movements (incl. transfers) until a recost workflow exists | Trigger `stock_no_backdating` on `stock_movements`: a movement dated before the last movement of the same item in the same warehouse is refused (`STOCK_BACKDATED`, 422). Accounting date (`movement_date`) and posting time (`created_at`) remain separate columns | controls: FIFO + WA, reversal, transfer dispatch/receive |
| 6 | Reversed source numbers never reused — ACCEPTED | unchanged | s230 |
| 7 | No post-dispatch cancel / partial receipt: OK for P3 development only | unchanged; partial receipt and cancellation are required before real rollout | — |
| 8 | Phase allocation | bank S320; tax/matching S300/S310/S330; warehouse scope + lot/expiry before real use and G04 production; WIP/scrap S600 | recorded here and in the backlog |
| B | Control blocker: rar_app must not create or reverse journals with source inventory/posting | Deferred constraint triggers verify at commit: a journal with source `inventory` (adjustment or posting) or `posting` must be the journal recorded on its document and move inventory per item exactly by the document's values; a reversal of such a journal is valid only if the document is reversed and records this reversal; a posted/reversed document must carry its journal / reversal journal. Direct SQL attempts are refused (`ENGINE_JOURNAL_UNVERIFIED`, `ENGINE_REVERSAL_INCOMPLETE`) and nothing is written | controls: "rar_app cannot create…", "…cannot be reversed without its document…", "a stock adjustment cannot be reversed without its journal reversal" |


## G03 Accounting — criteria and evidence
| Criterion | Result | Evidence |
|---|---|---|
| Balanced journals | PASS | DB check + deferred trigger (transaction and base); s210 "refuses unbalanced…"; s230 unbalanced event books nothing; S290 TB 0 |
| Immutable posting | PASS | Trigger guards, no grants; s210 "cannot be edited or deleted…"; s220/s230 engine-only writes |
| Exact synthetic fixture | PASS | `spec/fixtures/s230-reference-scenario.json` = `docs/BUSINESS_WORKFLOWS.md` scenario, exact to the minor unit incl. return |
| GL / stock tie | PASS | `stock_value_vs_gl` 0 in s220, s230, S290; valuation screen "Ties to the GL" in browser |
| AR / AP tie | PASS (control level) | Party required on control lines; S290: control accounts = independently computed AR and AP per party and in total, 4 seeds. Open-item matching/ageing: S300/S310/S330 |
| Bank tie | NOT_APPLICABLE in P2 | No bank statement import yet (Cash & Bank module, P3) |
| Tax | NOT_APPLICABLE in P2 | Tax codes and effective-dated rates exist (S200); tax posting arrives with S300/S310 documents |
| FX and rounding | PASS | s210 "converts once per line, books rounding to the FX account…"; stock half-up once per movement (s220) |
| Closing / reversal | PASS | Period close/reopen incl. races, fiscal year close (s210); reversals for journals, stock documents and postings (s210, s220, s230, S290) |
| Concurrency / idempotency | PASS | Parallel posting, gapless vouchers, idempotency keys (s210); parallel issues/reservations (s220); parallel duplicate sources (s230); S290 random load |
| Maker-checker | PASS | Posting: journals and stock adjustments above thresholds (s210, s220, browser). Reversals above thresholds and threshold changes: S290 controls |

## G04 Inventory (core) — criteria and evidence
| Criterion | Result | Evidence |
|---|---|---|
| Reservation races | PASS | s220 "parallel reservations never over-reserve…" |
| No negative stock (default) | PASS | CHECK + engine; s220 refusal and parallel issues; S290 no negative running balance |
| Costing | PASS | FIFO layers and weighted average with exact rounding (s220); S290 mixed methods under load; backdated movements refused (no silent re-costing) |
| Transfer / return | PASS | Transfers with in-transit valuation (s220, browser); returns at original cost, never above issue (s230, S290) |
| Warehouse scope | PARTIAL | Company-level RLS and permissions per action (s220); per-user warehouse restriction not built (needed before multi-warehouse staff go live) |
| Lot / expiry | NOT_APPLICABLE in P2 | Not built (menu marks Lots & serials, Expiry as P2 placeholders); required before G04 production acceptance |
| WIP / scrap reconciliation | NOT_APPLICABLE in P2 | Manufacturing (P6); posting engine already supports WIP offsets |

## Finance owner review checklist (answered in the PR #8 review, 2026-12-15)
Decisions 1–8 and the control blocker are recorded in the table above with their implementation. Still open
for the owner: confirm the implementation of 3, 4, 5 and B against this revision and its CI run.

## Not run / not applicable (NOT_RUN is not PASS)
| Item | Status | Reason / next step |
|---|---|---|
| RAR secret scan for this revision | NOT_RUN | Framework checkout not available in this container; run before release |
| Load test at G08 size (100k SKUs / 1m ledger lines, 60–200 users) | NOT_RUN | Only the S290 concurrency run (4 × 240 attempts, 6 workers); proper load test before staging |
| SBOM | NOT_RUN | Unchanged from S190 |
| Independent security / finance sign-off | NOT_RUN | Needs a named reviewer |
| DR (backup/restore drill) | NOT_RUN | Before staging |
| Staging / production deploy, backup/restore drill | NOT_RUN | Not authorized |

## Decision requested
Finance owner review of this revision once CI is green at its exact head. S290 stays REVIEW/HOLD until then.
Closing Phase 2 core (G03/G04 core scope), merging PR #8 and starting S300/S310 each need the owner's explicit
OK. Open before production regardless: independent finance/security sign-off, RAR scan, SBOM, G08 load test, DR.
