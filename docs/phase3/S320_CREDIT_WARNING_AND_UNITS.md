# S320 groundwork — credit limit as a warning, pieces and cartons

Owner decisions of 2026-12-26: the credit limit must not block; every voucher entry for a party shows its closing
balance, limit and what is left. Units are PCS (base) and CTN (alternate). Development only; no merge or deploy.

## Credit limit
- `GET /api/v1/parties/:id/account-status`: closing balance (receivable and payable, + = the party owes us), limit,
  orders not invoiced, credit used, available, `overLimitBy`, terms. Sales staff read customers, purchase staff read
  suppliers, accounts read both.
- Shown on sales and purchase orders, goods receipts, deliveries, bills, invoices, returns and journal vouchers. The
  S320 collection, payment and cheque screens must use the same `PartyStatus` component.
- Approving an order above the limit succeeds; `overLimitBy` is returned and audited. The order keeps the limit and the
  credit used at approval. A customer blocked by hand (`blocked`) is still refused: that is a separate switch.
- A new order shows the position before the entry. Its own total is added once the draft is saved, because list prices
  and VAT are set by the server.
- Balances come from `party_balances`, written by `rar_ledger` when a journal is booked and checked by
  `ledger_reconcile()` (`party_balance_mismatch`), so the lookup does not add up vouchers.

## Pieces and cartons
- The size of a carton is set per product (Catalog, product, Alternate unit): 1 CTN = n PCS.
- Every quantity field takes PCS or CTN. Stock, prices and three-way matching stay in PCS; prices are per piece.
- The order line keeps the unit and quantity as entered. Later documents of that order use the carton size of the order,
  even if the product's carton size changes.
- Refused: an item without a conversion, fractions of a piece, a quantity that does not convert exactly.

## Migration 0016
Adds `party_balances` (filled from existing books), `uom_id` / `entered_quantity` on order lines, `item_units()`; drops
the check that kept approved exposure within the limit. Existing lines stay in the base unit.

## Evidence (local, 2026-12-26, synthetic data)
| Check | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `vitest run` (apps/api: unit 18, PostgreSQL 203) | first run 220/221; the reviewed privilege list lacked `party_balances` (SELECT only). After the fix that file passes 19/19 |
| `npm run test:e2e` | 31/31 |
| Upgrade: migration 0016 on a database filled by the S300/S310 tests of main | applied, 9 party balances, 0 mismatches |
| Load test with the new table | NOT_RUN |
| RAR scan | NOT_RUN |

## Still open (owner)
Bill price tolerance (exact match today) and the approval amount for payments.
