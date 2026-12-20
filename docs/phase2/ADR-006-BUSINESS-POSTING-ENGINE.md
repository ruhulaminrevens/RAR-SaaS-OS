# ADR-006 — One business posting engine for documents that book stock and accounting

- Status: **PROPOSED** (part of the S230 PR; becomes accepted when the owner merges it)
- Date: 2026-12-15
- Task: S230
- Owner: Ruhul

## Context
From S300 on, Purchase (GRN, bill, return), Sales (shipment, invoice, return), Cash & Bank (receipt,
payment) and Manufacturing (issue, output) documents all book stock and/or journals. If every module wrote
its own stock and ledger calls, duplicate postings, half-booked documents and costing differences would be
likely. The reference scenario in `docs/BUSINESS_WORKFLOWS.md` must reconcile exactly and survive retries.

## Decision
1. **One entry point**: `postBusinessEvent` (`apps/api/src/modules/posting/engine.ts`) books one event =
   stock lines (through `business_post`, a `SECURITY DEFINER` function owned by `rar_stock`, which uses the
   S220 `stock_in` / `stock_out`) plus one journal (S210 `createJournal` + `postJournal({ engine: true })`),
   in the caller's transaction. Any refusal rolls back both.
2. **Source identity and replay**: `(company, source_type, source_ref)` is unique in `business_postings`.
   The same source with the same content (sha256 fingerprint) is a replay and returns the first result
   without any change; other content is refused (`posting_source_conflict`). Concurrent duplicates wait for
   the first transaction and then replay.
3. **Stock lines carry their offset account** (GRNI for a receipt, COGS for a shipment or sales return, WIP
   for a production issue). Receipts need a unit cost; issues take current cost (FIFO / weighted average);
   returns name the issue line and come back at its cost, never more than was issued.
4. **Finance lines are fixed amounts** and may not touch inventory accounts; inventory is booked only from
   stock lines. The journal must balance.
5. **Journal source**: events with stock use `('inventory', 'posting:<id>')` (inventory accounts allow only
   inventory sources); finance-only events use `('posting', '<id>')`. Neither can be reversed or amended from
   Accounting: reversal goes through `reverseBusinessPosting` (stock mirrors at original values + ledger
   reversal). An issue with live returns cannot be reversed until its returns are.
6. **No HTTP route** posts an arbitrary event; only document modules call the engine, after their own
   validation, permissions and maker-checker.
7. `stock_reconcile()` also reports postings with stock value but no journal and reversed postings without a
   reversal journal.

## Consequences
- S300+ documents need only map their lines to an event; posting rules stay in one place and are covered by
  the S230 fixture.
- A reversed source stays taken (replay returns the reversed posting); a corrected document gets a new
  source reference (for example `GRN-0001-R1`). Owner confirmed this permanent-reservation policy at S290 closure (2026-12-20, PR #8); exact replay remains idempotent.
- Tax, FX, price variances and landed cost are not part of S230; they extend the event with more finance lines.
