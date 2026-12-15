# S230 — Finance and stock posting fixtures

Status: **REVIEW.** Implemented and tested on a task branch; nothing merged, deployed or released.
The owner authorized S230 on 2026-12-15 (09:17 Asia/Dhaka). S290 is not authorized yet.

| Item | Value |
|---|---|
| Date | 2026-12-15 |
| Base | `main` @ `012e556` (PR #6 merged, CI green) |
| Branch | `ai/S230-posting-fixtures` |
| Environment | Linux container, Node 22.23.5, PostgreSQL 16.15, Chromium via Playwright 1.63.0 |
| Data | Synthetic only (fixture company FXT is created by the test, never by the seed) |
| Decision | [ADR-006 business posting engine](ADR-006-BUSINESS-POSTING-ENGINE.md) (proposed) |

## What was built
- **Business posting engine**: migration `packages/db/migrations/0009_s230_business_postings.sql`
  (`business_postings`, `business_posting_lines`, `business_post`, `business_posting_reverse`,
  `business_posting_link_journal`, extended `stock_reconcile`) and `apps/api/src/modules/posting/engine.ts`
  (`parseEvent`, `fingerprint`, `postBusinessEvent`, `reverseBusinessPosting`). This is the contract S300+
  documents will call; there is no HTTP route for arbitrary postings.
- **Reference fixture**: `spec/fixtures/s230-reference-scenario.json`, the scenario of
  `docs/BUSINESS_WORKFLOWS.md` as data (events + expected balances), run by `apps/api/test/db/s230-posting.test.ts`.
- Chart template: account **2150 Goods received not invoiced** (GRNI clearing).
- Accounting refuses to reverse journals of business postings (`engine_journal`), as for inventory.

## Fixture result (weighted average, BDT, no tax)
| Step | Cash 1110 | AR 1130 | Inventory 1140 | AP 2110 | GRNI 2150 | Revenue 4100 | COGS 5100 | Profit | Assets | Liab. + equity |
|---|---|---|---|---|---|---|---|---|---|---|
| After capital, GRN, bill, shipment, invoice, receipt, payment | 9,000 | 600 | 4,000 | 3,000 Cr | 0 | 1,600 Cr | 1,000 | 600 | 13,600 | 13,600 |
| Retry every event | unchanged (same journals, movements, vouchers) | | | | | | | | | |
| Return 2 units at original cost (80 each to AR) | 9,000 | 440 | 4,100 | 3,000 Cr | 0 | 1,440 Cr | 900 | 540 | 13,540 | 13,540 |

All values match `docs/BUSINESS_WORKFLOWS.md` exactly; trial balance sums to 0; stock 80 → 82 units at
4,000 → 4,100 equals the GL; `stock_reconcile()` reports 0 problems after every step.

## What the tests prove (`apps/api/test/db/s230-posting.test.ts`, 12 tests)
| Requirement | Test |
|---|---|
| Exact amounts | "books every event … reconciles to the exact expected amounts"; "the return comes back at the original cost …" |
| Replay | "replaying every event changes nothing" (journal/movement/posting counts and balances identical) |
| Duplicate receipt | three parallel posts of GRN-0001 replay; three parallel posts of a new source book once |
| Conflicting duplicate | same source with other quantity or narration → `posting_source_conflict` |
| Returns | never more than issued (`posting_return_exceeds_issue`); only issue lines (`posting_return_invalid`) |
| Invalid stock | issue of 1,000 units → `stock_insufficient`, nothing booked |
| Atomicity | unbalanced event with a stock line → `journal_unbalanced`, no stock movement either |
| Period lock | closed July period and a date without fiscal year → refused, nothing booked |
| Cross-tenant / cross-company ids | other tenant's party, other company's account, warehouse and offset → refused, nothing booked |
| Inventory only from stock | finance line on 1140 → `inventory_account_engine_only`; inventory as offset → refused |
| Reversal | receipt reversed (stock and GL back to reference); double reversal refused; issue with live returns refused; Accounting cannot reverse it |
| Engine-only writes | `rar_app` cannot insert/update/delete postings or call `stock_in` |
| Isolation | another company sees none of the postings |

## Test evidence
| Command | Exit | Result |
|---|---|---|
| `npm run typecheck` | 0 | all workspaces |
| `npm test` | 0 | unit 18/18 |
| `npm run test:db` | 0 | PostgreSQL 143/143 in 8 files: 131 existing (1 updated deliberately: privilege map for the 2 new read-only tables) + 12 S230 |
| `npm run build` | 0 | built |
| `npm run test:e2e` | 0 | browser 28/28 (no UI change in S230; run because the chart template changed) |
| `npm audit --omit=dev` | 0 | 0 vulnerabilities |
| `python3 rar.py --root . scan` | — | **NOT_RUN**: framework checkout not available in this container |

## Contract for S300 / S310 / Cash & Bank / Manufacturing
- Map the document to one event: `sourceType` (e.g. `purchase_grn`, `sales_shipment`), `sourceRef` (document
  number), `date`, `voucherType`, stock lines with offset accounts, finance lines with parties.
- Call `postBusinessEvent(core, c, req, event)` inside the document's transaction after its own checks
  (permissions, maker-checker, credit limit, 3-way match). Store the returned `postingId`.
- Reverse with `reverseBusinessPosting`; a corrected document posts under a new `sourceRef`.
- Sales orders reserve with `stock_reserve`; the shipment must release the reservation in the same
  transaction before its issue line (reserved stock cannot be issued).

## Open items and owner decisions
- A reversed source reference cannot be reused (corrections get a new reference). Confirm this policy.
- Tax, FX, purchase price variance and landed cost are not in the fixture (S300+ / S610).
- FIFO is covered by S220 tests; the reference fixture uses weighted average as specified.
- NOT_RUN (unchanged, required before production): RAR scan for this revision, load test, SBOM,
  independent security review, deployment.

## Rollback
Nothing deployed. Migration 0009 is forward-only and was applied only to disposable test databases.
Rollback = close the PR.
