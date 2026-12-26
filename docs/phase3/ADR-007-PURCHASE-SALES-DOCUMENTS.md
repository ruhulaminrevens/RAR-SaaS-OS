# ADR-007 — Purchase and sales documents on the business posting engine

- Status: **PROPOSED** (part of the S300/S310 PR; becomes accepted when the owner merges it)
- Date: 2026-12-20
- Tasks: S300, S310
- Owner: Ruhul

## Context
Phase 3 adds the first business documents that book stock and accounting: purchase orders, goods receipts,
supplier bills and purchase returns (S300); sales orders, deliveries, sales invoices and sales returns (S310).
They must use the S230 business posting engine (ADR-006), the S290 controls (maker-checker, reversal
thresholds, no backdated stock events, reversed numbers never reused) and the S220 reservations.

## Decision
1. **Orders are drafts until someone else approves them.** `purchase_orders` / `sales_orders` can be edited or
   deleted only as drafts. Approval needs `…approve` and a different user than the creator; the database
   refuses `approved_by = created_by` (`SELF_APPROVAL`). After approval an order can only be closed or cancelled
   (with a reason), and only cancelled before anything was received or delivered.
2. **Posted documents are one business posting each.** A goods receipt (`purchase_grn`, voucher IV), supplier
   bill (`purchase_bill`, PI), purchase return (`purchase_return`, PI), delivery (`sales_shipment`, IV), sales
   invoice (`sales_invoice`, SI) and sales return (`sales_return`, SI) call `postBusinessEvent` once, with the
   document number as source reference, in the same transaction that writes the document. Posted documents and
   their lines are immutable in the database (`trade_doc_guard`, `trade_line_guard`).
3. **Quantities reconcile in the database.** A line trigger locks the parent line and refuses over-receipt,
   over-shipment, billing or invoicing more than was received/delivered and kept, returns beyond what was
   received/delivered, and a bill price that differs from the order price (`THREE_WAY_MATCH_PRICE`). Only live
   documents count (a reversed bill or invoice frees its quantity).
4. **Accounting.** Receipt: Dr inventory / Cr GRNI at the order price. Bill: Dr GRNI (net), Dr input VAT, Cr the
   supplier's payable (gross). Purchase return: stock out at current cost against the purchase variance account;
   billed part Dr payable / Cr variance and input VAT at the order price (debit note), unbilled part Dr GRNI / Cr
   variance; the variance account therefore carries only the cost difference. Delivery: stock out at cost,
   Dr COGS. Invoice: Dr receivable (gross) / Cr revenue (net) and output VAT. Sales return: stock back at the
   original issue cost (Cr COGS); invoiced part Dr revenue and output VAT / Cr receivable (credit note).
   Returns credit the invoiced/billed quantity first. VAT uses the rate on the bill or invoice date.
5. **Credit and reservation on sales approval.** Exposure = the customer's receivable balance + uninvoiced
   value of other approved orders + this order; above the credit limit the approval is refused and recorded in
   the audit trail. Approval reserves every line (one shortage refuses the approval); a delivery releases,
   issues and re-reserves the open rest; close and cancel release.
6. **Price.** Sales lines take the price list (customer default or chosen list, by minimum quantity and date).
   Another price needs `sales.sales-orders.price-override` and a reason, both audited.
7. **Corrections.** Bills and invoices can be reversed through `reverseOrRequestBusinessPosting` (approval at or
   above the journal threshold, original policy snapshot). A bill or invoice with a live debit/credit note against
   it cannot be reversed; the check runs again when an approved reversal executes. Receipts and deliveries are
   not reversed: they are corrected with returns (S290 decision 7). Reversed numbers stay taken; a correction is
   a new document with a new number.
8. **Numbers** come from a gapless per-company series per type (PO, GRN, BILL, PRT, SO, DLV, INV, SRT) inside the
   transaction. Order numbers are taken when the draft is created, so deleting a draft leaves a gap.
9. **Lock order** (same as S290/PR #11): document lines are locked `FOR UPDATE` in id order before any
   `business_post`, so returns, new bills/invoices and reversals cannot deadlock or race.
10. **Roles.** New `purchaser` and `sales_officer` roles prepare documents without approve rights; storekeepers
   receive and deliver; accountants book bills. Owners approve.

## Not decided here (open owner decisions)
- Price variance tolerance on bills (now: exact match, any difference refused).
- ~~Credit limit override workflow~~ Decided 2026-12-26: no block and no override, a warning with balance and limit
  (see `S320_CREDIT_WARNING_AND_UNITS.md`; replaces the refusal in decision 5).
- ~~Units of measure on trade documents~~ Decided 2026-12-26: base unit PCS, alternate unit CTN (same document).

## Consequences
- S320 (payments, allocations) can read open payables/receivables per party from the GL control accounts.
- Service lines, landed cost, quotations/proposals, pricing rules and UOM conversion on trade documents are
  follow-ups; they are refused or not offered rather than half-supported.
