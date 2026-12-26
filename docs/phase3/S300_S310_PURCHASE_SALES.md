# S300 Purchase and S310 Sales — documents, matching, credit and reservation

Status: **REVIEW.** Implemented and tested on a task branch; nothing merged, deployed or released.
The owner authorized S300 and S310 development on 2026-12-20 after accepting Phase 2.

| Item | Value |
|---|---|
| Date | 2026-12-20 |
| Base | `main` @ `26c2289` (PR #10 merged) |
| Branch | `ai/S300-S310-purchase-sales` |
| Depends on | PR #11 (migration `0013_s290_return_lock_order.sql`, open). This PR uses `0014`; merge #11 first. |
| Environment | Linux container, Node 22.23.5, PostgreSQL 16.15, Chromium via Playwright 1.63.0 |
| Data | Synthetic seed only; passwords generated per run; no production database touched |
| Decision | [ADR-007 purchase and sales documents](ADR-007-PURCHASE-SALES-DOCUMENTS.md) (proposed) |

## What was built
Migration `packages/db/migrations/0014_s300_s310_purchase_sales.sql`, API `apps/api/src/modules/trade/`
(`common.ts`, `purchase.ts`, `sales.ts`), screens `apps/web/src/pages/business/Trade.tsx`, roles `purchaser`
and `sales_officer` with synthetic users `purchaser@demo.example` and `sales@demo.example`.

| Requirement (backlog) | Implementation | API (`/api/v1/…`) | Screen |
|---|---|---|---|
| Purchase order, maker-checker | Draft → approve (not the creator; DB check) → close/cancel with reason | `purchase/orders`, `…/:id/actions/approve|cancel|close` | Purchase › Purchase orders |
| Partial receipt | GRN per receive action, IV journal Dr 1140 / Cr 2150 at PO price; over-receipt refused in the DB | `purchase/orders/:id/actions/receive`, `purchase/receipts` | Purchase orders (Receive), Goods receipts |
| 3-way match | Bill lines point at receipt lines; price must equal PO price; quantity ≤ received − returned-unbilled − billed; one live bill per supplier invoice number | `purchase/matching`, `purchase/bills` | Three-way matching, Supplier bills |
| Supplier bill with VAT | PI journal Dr 2150 net, Dr 1150 VAT, Cr 2110 gross with party; due date from payment terms | `purchase/bills/:id`, `…/actions/reverse` | Supplier bills |
| Purchase returns | Stock out at cost against variance (5200); debit note for the billed part at PO price | `purchase/returns` | Purchase returns |
| Sales order, price list | List price by customer/selected list, min quantity and date; override needs permission + reason (audited) | `sales/orders` | Sales › Sales orders |
| Credit check | Receivable + open approved orders + this order ≤ credit limit, serialized per customer; refusal audited | `sales/orders/:id/actions/approve`, `sales/customers/:id/credit` | Sales orders |
| Reservation | Approval reserves each line; one shortage refuses approval; cancel/close release | same | Sales orders (Reserved column) |
| Partial shipment | Delivery releases, issues at cost (Dr 5100), re-reserves the rest; over-shipment refused | `sales/orders/:id/actions/deliver`, `sales/deliveries` | Sales orders (Deliver), Delivery orders |
| Sales invoice with VAT | SI journal Dr 1130 gross with party, Cr 4100, Cr 2120; over-invoicing refused | `sales/invoiceable`, `sales/invoices` | Invoicing › Sales invoices |
| Sales returns | Stock back at original issue cost (returnsLineId); credit note for the invoiced part | `sales/returns` | Sales › Returns |
| Reversal | Bills and invoices via the S290 reversal path (approval ≥ threshold); blocked by live debit/credit notes, re-checked at execution; GRN/DLV/returns refused (`trade_reversal_not_supported`) | `…/actions/reverse` | Bill / invoice detail |
| Idempotent retries | `Idempotency-Key` on receive, deliver, bill, invoice and returns | all posting actions | forms send a key |

## Evidence

| Check | Command | Exit | Result |
|---|---|---|---|
| Typecheck | `npm run typecheck` | 0 | PASS |
| Unit | `npm test` | 0 | 18/18 |
| PostgreSQL integration | `npm run test:db` | 0 | 186/186 (11 files; new `s300-s310-trade.test.ts` 19) |
| PostgreSQL with PR #11 merged locally | `npm run test:db` on `main` + PR #11 head `995aa6d` + this work | 0 | 187/187 |
| Web build | `npm run build` | 0 | PASS |
| Browser | `npm run test:e2e` | 0 | 30/30 (2 new: S300 PO → receipt → 3-way-matched bill; S310 order → reservation → partial delivery → invoice; plus new screens in the overflow checks) |
| Dependency audit | `npm audit --audit-level=high` | 0 | 0 vulnerabilities |
| RAR scan | — | NOT_RUN | — |

Highlights of `apps/api/test/db/s300-s310-trade.test.ts`: self-approval refused by API and database; partial
receipt 60 + 40 of 100 with exact GRN journal; 5 parallel receipts of 30 against 100 → exactly 3 succeed; bill
price/quantity/duplicate/other-supplier refusals and VAT journal; purchase return 4 of 10@50 with average cost
60 → stock −240, debit note 200, variance +40; bill reversal small (direct) and large (finance approval, worker),
guard re-checked when a debit note arrives before execution; price list tiers and audited override; credit limit
refusal with audit; reservation and stock shortage; partial delivery re-reserving the rest; 4 parallel
deliveries of 4 against 10 → exactly 2; invoice with VAT and due date; sales return at original cost with
credit note; uninvoiced return limits invoicing; invoice reversal and re-invoicing under a new number; reference
scenario through documents (AR 1,440, AP 5,000, stock 82 at 4,100, profit 540, GRNI cleared, trial balance 0,
`stock_reconcile` clean); posted documents immutable in SQL; DB-level price mismatch; viewer/storekeeper denied,
DMF 404, SRC 403 (no M08), gapless GRN numbers.

## Limits and follow-ups (not in this PR)
- ~~Base-unit quantities only~~ Changed 2026-12-26: see `S320_CREDIT_WARNING_AND_UNITS.md`.
- Exact price match; price variance tolerance or approval is an open owner decision.
- ~~Over-credit is refused~~ Changed 2026-12-26: a warning only, see `S320_CREDIT_WARNING_AND_UNITS.md`.
- Stock items only (services refused); quotations, proposals, pricing rules, landed cost not included.
- Payments, allocations and statements are S320. Trade settings (GRNI, VAT, variance accounts) have an API
  (`/api/v1/trade/settings`) and seeded defaults but no screen yet.
- Fractional quantity × 4-decimal price can leave a rounding residue in GRNI per line (amounts are rounded to
  the currency on each document).
