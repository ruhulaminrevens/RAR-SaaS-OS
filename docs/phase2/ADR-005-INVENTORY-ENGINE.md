# ADR-005 — Inventory: database-enforced stock engine with cost layers

- Status: **PROPOSED** (part of the S220 PR; becomes accepted when the owner merges it)
- Date: 2026-12-15
- Task: S220
- Owner: Ruhul

## Context
S220 adds stock movements, cost layers, reservations and transfers on top of the S200 item
master and the S210 ledger. The same safeguards as the ledger apply to stock: no negative
stock, exact decimals, no change or delete of posted documents, no duplicate posting, no
cross-company use, no movement into a closed period, stock and ledger always change together,
and every write goes through the engine. Concurrency (two issues of the last units, two
reservations of the same stock) must not break any of them.

## Decision
1. **The stock engine lives in PostgreSQL** as `SECURITY DEFINER` functions owned by a new
   `NOLOGIN NOBYPASSRLS` role `rar_stock` (same pattern as `rar_ledger` in ADR-004):
   `stock_adjustment_post/submit/recall/reverse`, `stock_transfer_dispatch/receive`,
   `stock_reserve`, `stock_release`, `stock_link_journal`, `stock_reconcile`. Internal helpers
   (`stock_in`, `stock_out`, mirrors, locks) are not executable by `rar_app`.
2. **`rar_app` can only read the stock ledger.** Movements, balances, cost layers, allocations
   and reservations have no `INSERT/UPDATE/DELETE` grant for the API role. Documents
   (adjustments, transfers) can be written only while they are drafts; triggers
   `stock_doc_guard` and `stock_line_guard` refuse state changes and engine-owned fields from
   any role other than `rar_stock`.
3. **Valuation per company and product** (`product_companies.valuation_method`, locked once
   movements exist):
   - FIFO: each receipt creates a cost layer; issues consume the oldest layers first and record
     allocations; a transfer moves the exact layers and keeps their original layer date.
   - Weighted average: value is kept on the balance row; an issue takes
     `value × qty / on hand`, rounded half-up to the base currency once per movement; taking the
     full remainder takes the full value, so no residue is left behind.
4. **Negative stock is refused.** Available = on hand − active, unexpired reservations. Balances
   are locked `FOR UPDATE` in a fixed `(warehouse, variant)` order to avoid deadlocks; the
   period is locked `FOR SHARE` so a period close waits for in-flight movements.
5. **Stock and ledger in one transaction.** The API calls the stock function, builds an `IV`
   journal from the returned values (inventory account per item vs. the offset account) and
   posts it with `createJournal` + `postJournal({ engine: true })`, then links it with
   `stock_link_journal`. Any failure rolls back both. One live booking per source document.
   Opening stock is offset to the opening balance equity account; other adjustments to the
   company's stock adjustment account (`inventory_settings`).
6. **Maker-checker** for adjustments at or above `inventory_settings.adjustment_approval_threshold`
   uses the S140 approvals engine; the executor re-checks the value and refuses if the document
   changed.
7. **Reversal** creates mirror movements at the original value. A FIFO receipt whose layer has
   already been consumed cannot be reversed (`stock_layer_consumed`). Journals of inventory
   documents cannot be reversed from Accounting; they are reversed through the stock document.
8. **Reconciliation** (`stock_reconcile`) checks balances vs. movements (quantity and value),
   FIFO layers vs. balances, weighted-average consistency, reservations vs. on hand, stock value
   vs. inventory accounts in the GL, and posted documents without a journal.

## Consequences
- Integrity holds even against a mistaken direct query from the API role.
- Costing follows posting order. Since S290 (migration 0011, owner decision on PR #8) a back-dated
  movement that precedes a later movement of the same item in the same warehouse is refused
  (`STOCK_BACKDATED`) until an approved re-cost workflow exists.
- Since S290 `rar_app` cannot create or reverse a journal with `source_type = 'inventory'` or `'posting'`
  on its own: deferred triggers verify at commit that the journal is the one recorded on its stock
  document / posting and moves inventory exactly by its values (superseding the earlier note that it could).
- Lots, serials, bins, counts, expiry, reorder and ageing are not part of S220.

## Alternatives considered
- Application-only rules: rejected for the same reasons as ADR-004.
- Perpetual average with no layers for every product: simpler, but FIFO is required by the item
  master (`valuation_method`).
- Allowing negative stock with later correction: rejected; the brief requires refusing it.
