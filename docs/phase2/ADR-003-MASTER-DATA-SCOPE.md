# ADR-003 — Business master data: tenant identity, company configuration

- Status: **PROPOSED** (part of the S200/S210 PR; becomes accepted when the owner merges it)
- Date: 2026-12-14
- Task: S200
- Owner: Ruhul

## Context
A tenant (business group) runs several legal companies. The same customer, supplier, perfume or
body spray is traded by more than one company, but credit terms, receivable accounts, tax treatment,
reorder levels and stock valuation are legal and commercial choices of each company. S220 inventory
and S300+ sales/purchase documents need one stable identity per item and per party.

## Decision
1. **Identity is tenant-level** (RLS policy `in_tenant_workspace`): `parties`, `uoms`,
   `product_categories`, `brands`, `products`, `product_variants`, `barcodes`, tenant-wide
   `uom_conversions`, `tax_codes` and `tax_rates`. Codes, SKUs and barcodes are unique per tenant.
2. **Configuration is company-level** (RLS policy `company_scope`): `party_companies`
   (credit limit, payment terms, receivable/payable control account, default price list, tax code,
   blocked flag), `product_companies` (sales/purchase accounts, tax codes, reorder levels,
   `valuation_method` FIFO or weighted average), `price_lists`, `price_list_items`,
   `pricing_rules`, `import_batches`.
3. **Every sellable or stockable thing is a variant.** Creating a product creates its default
   variant (SKU = product code). Documents, stock movements and ledger lines reference
   `product_variants.id`, never `products.id`.
4. **Effective dating** for tax rates and price list items uses `daterange` with GiST exclusion
   constraints, so overlapping periods are impossible in the database. Adding a new open-ended rate
   closes the previous open-ended one.
5. **Exact decimals.** Quantities `numeric(20,6)`, prices `numeric(20,4)` / currency scale, factors
   `numeric(24,12)`. The API accepts amounts only as decimal strings or safe integers; floats are
   refused, and values with more decimals than the column scale are refused, never rounded silently.
6. **Conversions never guess.** `uom_convert()` uses a product-specific factor first, then the
   tenant factor, then the inverse; units of different dimensions (mass vs. volume) are refused.
7. **Imports are preview-first and all-or-nothing**, limited to 2000 rows, keyed by an
   idempotency key per company, and recorded in `import_batches` with the content digest.
8. **Writes go through the API modules only.** `rar_app` has column-level `UPDATE` grants (no
   update of ids, tenant, company, created_by) and `DELETE` only on `barcodes` and
   `uom_conversions`; master records are archived, not deleted.

## Consequences
- A company sees all of the tenant's parties and products, but only its own settings and prices.
  Hiding a product from one company is done with `product_companies.state`, not by duplicating it.
- `valuation_method` is locked by a trigger once the company has a ledger or (S220) stock booking
  for that variant, so S220 cannot switch FIFO ↔ weighted average under existing cost layers.
- A tenant that wants fully separate catalogs per company must use separate tenants.

## Alternatives considered
- Company-level everything: duplicates identity, breaks group reporting and intercompany later.
- Tenant-level everything: cannot express legal-entity specific accounts, taxes and credit terms.
