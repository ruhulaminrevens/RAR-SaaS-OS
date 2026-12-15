# S220 — Stock movement, cost layers, reservations and transfers

Status: **REVIEW.** Implemented and tested on a task branch; nothing merged, deployed or released.
The owner authorized S220 on 2026-12-15 (08:45 Asia/Dhaka). S230 and S290 are not authorized yet.

| Item | Value |
|---|---|
| Date | 2026-12-15 |
| Base | `main` @ `da48acf` (PR #5 merged, CI green) |
| Branch | `ai/S220-inventory-engine` |
| Environment | Linux container, Node 22.23.5, PostgreSQL 16.15, Chromium via Playwright 1.63.0 |
| Data | Synthetic seed only; passwords generated per run; no production database touched |
| Decision | [ADR-005 inventory engine](ADR-005-INVENTORY-ENGINE.md) (proposed) |

## What was built
Migration `packages/db/migrations/0008_s220_inventory.sql`, engine role `rar_stock`
(`bootstrap.sql`), API `apps/api/src/modules/inventory/`, screens
`apps/web/src/pages/business/Inventory.tsx`.

| Requirement | Implementation | API (`/api/v1/inventory/…`) | Screen |
|---|---|---|---|
| Warehouses per company and branch | `warehouses` (code unique per company, archive refused while in use), history | `warehouses`, `warehouses/:id`, `…/history` | Inventory › Warehouses |
| Stock movements | `stock_movements` (opening, adjustment in/out, transfer out/in, reversal in/out), one per document line and kind | `stock-ledger` | Stock ledger |
| Balances and availability | `stock_balances` (on hand ≥ 0, value ≥ 0); available = on hand − active reservations | `availability`, `items` | Availability |
| Cost layers (FIFO) and weighted average | `stock_cost_layers`, `stock_cost_allocations`; average on balance row | `valuation` | Valuation |
| Adjustments incl. opening stock | Draft → post (or pending approval) → reverse; units converted exactly to the base unit | `adjustments`, `…/:id/post`, `…/recall`, `…/reverse`, `…/history` | Adjustments |
| Transfers | Draft → dispatch (out at cost, in transit) → receive (in at the same cost and layers) | `transfers`, `…/:id/dispatch`, `…/receive` | Transfers |
| Reservations | Per source document, optional expiry, release; races cannot over-reserve | `reservations`, `…/:id/release` | Reservations |
| Accounting link | `IV` journal per adjustment post and reversal; transfers stay at cost within inventory and post no journal; GL tie-out | `valuation`, `reconcile` | Valuation (Ties to the GL) |
| Settings | Stock adjustment account, approval threshold | `settings` | Valuation › Settings |
| Permissions | `inventory.*` leaves; new seeded role **storekeeper** (no reverse, no settings) | — | Navigation |

Seed: account 5200 "Inventory adjustments and shrinkage" in the chart template; DDL warehouses
MAIN (Dhaka branch) and CTG with threshold 50,000; DMF warehouses RM and FG; SRC warehouse SHOP;
user `storekeeper@demo.example`.

## Safeguards — how each is enforced and tested
Tests in `apps/api/test/db/s220-inventory.test.ts` unless stated.

| Safeguard | Enforcement | Test |
|---|---|---|
| No negative stock, atomic refusal | `stock_out` checks available under row lock; whole document rolls back | "refuses to issue more than is available and books nothing" |
| Concurrency | Balances `FOR UPDATE` in (warehouse, variant) order | "parallel issues of the same stock…"; "parallel reservations never over-reserve…" |
| No duplicate posting | Document `FOR UPDATE` + state check; unique (doc line, kind); one live journal per source; `Idempotency-Key` | "posting the same adjustment three times at once books it once…" |
| Exact valuation | `numeric`; half-up once per movement; remainder takes full value | "weighted average: … the last unit takes the remainder"; "FIFO: … exact layers and their age" |
| Exact unit conversion | Base-unit conversion must be exact for the unit's decimals | "converts units exactly: 2 CTN … fractional cartons are refused" |
| Stock = GL | Same transaction for movement and journal; `stock_reconcile` | "posts opening stock: … valuation ties to the GL"; browser valuation step |
| Engine-only writes | No write grants; `stock_doc_guard`, `stock_line_guard` | "rar_app cannot write movements, balances, layers or reservations…"; privilege map in `s110-isolation.test.ts` |
| Closed periods | Period `FOR SHARE`; refused in closed period | "no stock movement in a closed period; reopening allows it again" |
| Method lock | `valuation_lock` also checks `stock_movements` | "the valuation method is locked once the product has stock movements" |
| Maker-checker | S140 approvals, checker ≠ maker, value re-check on execution | "an adjustment at or above the threshold waits…"; "a rejected adjustment returns to draft…"; browser step |
| Reversal | Mirror movements at original value; consumed FIFO receipt refused; Accounting refuses to reverse inventory journals | "reverses an issue…; a consumed FIFO receipt cannot be reversed" |
| Isolation, RBAC | RLS `company_scope` on all tables; permission leaves | "permissions: viewer and accountant…"; "another company or tenant sees none of this stock…" |

## Test evidence
| Command | Exit | Result |
|---|---|---|
| `npm run typecheck` | 0 | all workspaces |
| `npm test` | 0 | unit 18/18 |
| `npm run test:db` | 0 | PostgreSQL 131/131 in 7 files: 111 existing (2 updated deliberately: privilege map for new tables, member count 4 → 5 for the storekeeper) + 20 S220 |
| `npm run build` | 0 | web bundle built |
| `npm run test:e2e` | 0 | browser 28/28 (24 existing + 4 new S220 steps), [results](evidence/s220-browser-results.json) |
| `npm audit --omit=dev` | 0 | 0 vulnerabilities |
| `python3 rar.py --root . scan` | — | **NOT_RUN**: framework checkout not available in this container |

New browser steps: opening stock 12 @ 1,450.50 = 17,406.00 with an inventory journal, availability
and stock ledger · reserved stock cannot be issued, the refused post stays a draft with the reason
("available 2, requested 5") · transfer MAIN → CTG at cost, in transit in the valuation, then
received · storekeeper adjustment of 60,000 waits for the owner, who approves; valuation and GL
both 77,406.00. The overflow check covers 4 new screens in mobile and desktop, light and dark (a
5 px overflow on the mobile valuation screen was found and fixed).

Screenshots: [stock ledger](evidence/s220-stock-ledger.png), [valuation](evidence/s220-valuation.png),
[adjustment editor on mobile](evidence/mobile-light_inventory_adjustments_new.png),
[availability, dark](evidence/desktop-dark_inventory_availability.png).

## Contracts for S230 and later (Purchase, Sales, Manufacturing)
- Stock changes only through `rar_stock` functions; a new document type adds its own post function
  that calls `stock_in` / `stock_out` and returns values for the journal, like
  `stock_adjustment_post`.
- In one transaction: stock function → `createJournal({ voucherType, sourceType: 'inventory' or the
  document's source, sourceId, lines with variantId/quantity })` → `postJournal({ engine: true })`
  → link the journal. One live booking per source.
- Sales orders reserve with `stock_reserve(source_type, source_id, …)` and release on cancel or
  shipment; shipments must consume the reservation in the same transaction.
- `stock_reconcile` must stay at zero problems after every fixture (S230 acceptance).

## Open items and owner decisions
- Who may change the adjustment approval threshold and the stock adjustment account (today:
  `inventory.valuation.manage`; in the seed only the owner role has it).
- Reversals of large adjustments do not go through maker-checker (same open decision as journals).
- Costing follows posting order; back-dated movements do not re-cost later issues.
- Transfers cannot be cancelled after dispatch or received in part.
- Not in S220: lots and serials, bins, stock counts, expiry, reorder, ageing (shown as P2 in the menu).
- `rar_app` can still create a manual journal with source `inventory`; it cannot reverse it, and
  reconciliation reports the GL difference.
- NOT_RUN (unchanged, required before production): RAR scan for this revision, load test, SBOM,
  independent security review, deployment.

## Rollback
Nothing deployed. Migration 0008 is forward-only and was applied only to disposable test
databases. Rollback = close the PR.
