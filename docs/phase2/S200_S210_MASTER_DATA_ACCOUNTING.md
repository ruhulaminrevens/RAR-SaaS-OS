# S200 + S210 — Business master data and accounting core

Status: **REVIEW.** Implemented and tested on a task branch; nothing merged, deployed or released.
The owner's Phase 2 authorization (2026-12-14) covers S200 and S210 implementation and testing only.

| Item | Value |
|---|---|
| Date | 2026-12-14 |
| Base | `main` @ `30d07d0834392e8413dd30b93106ba43507352dd` (PR #2, #3, #4 merged, CI green) |
| Branch | `ai/S200-S210-master-data-accounting` |
| Code revision tested | `0d7f87d23ed8670910d5d7236c1ba7a06b3fe866` (later commits are documentation and registry only) |
| Environment | Linux container, Node 22.23.5, PostgreSQL 16.15, Chromium via Playwright 1.63.0 |
| Data | Synthetic seed only; passwords generated per run; no production database touched |
| Decisions | [ADR-003 master data scope](ADR-003-MASTER-DATA-SCOPE.md), [ADR-004 ledger engine](ADR-004-LEDGER-ENGINE.md) |

## What was built

### S200 — Business master data (`packages/db/migrations/0006_s200_master_data.sql`, `apps/api/src/modules/masterdata/`)
| Requirement | Implementation | API | Screen |
|---|---|---|---|
| Unified party master (customer, supplier, both) | `parties` (tenant) + `party_companies` (credit limit, terms, control accounts, price list, tax code, blocked) | `/api/v1/parties`, `/parties/:id`, `/parties/:id/company-settings`, `/parties/:id/history` | Organization › Customers and suppliers |
| Products and services | `products.kind` goods/service; services cannot be stock-tracked; separate permissions | `/api/v1/products` (`kind` filter) | Product & Service › Products, Services |
| Categories, brands | Tree with cycle check; brands | `/categories`, `/brands` | Categories, Brands |
| Variants, SKU, barcode | Default variant per product; attributes; EAN-13/EAN-8/UPC-A check digits; scan lookup by barcode or SKU | `/products/:id/variants`, `/variants/:id`, `/variants/:id/barcodes`, `/lookup/item` | Variants, SKU and barcodes |
| Units and conversion | Dimensions (count, mass, volume, length, time); tenant and product-specific factors; inverse; exact `uom_convert()` | `/uoms`, `/uom-conversions`, `/uom-conversions/convert` | Units and conversions |
| Price lists and pricing rules | Effective-dated items with quantity breaks (GiST no-overlap); rules by party/item with priority, % discount or fixed price; `price_resolve()` | `/price-lists`, `/price-lists/:id/items`, `/pricing-rules`, `/price-quote` | Price lists |
| Tax codes, effective-dated rules | `tax_codes` + `tax_rates` daterange, no overlap, auto-close open-ended rate; `tax_rate_on()` | `/tax-codes`, `/tax-codes/:id/rates` | Tax categories |
| Company-specific configuration | `party_companies`, `product_companies` (accounts, taxes, reorder, valuation FIFO/WAVG) | `.../company-settings` | Detail panels |
| Search, filter, pagination | Escaped `ILIKE` search, filters, sort, `limit`/`offset` with total | all list endpoints | Toolbars and pager |
| Validated import preview | RFC 4180 CSV, ≤ 2000 rows, per-row errors, all-or-nothing apply, idempotency key, `import_batches` | `/imports/preview`, `/imports/apply` | Import |
| Isolation, permissions, audit | RLS on every table; `organization.parties.*`, `catalog.*` permissions; optimistic locking (`If-Match`); audit entries with field diffs | — | History panels |

### S210 — Accounting core (`packages/db/migrations/0007_s210_accounting.sql`, `apps/api/src/modules/ledger/`)
| Requirement | Implementation |
|---|---|
| Configurable chart, groups, control accounts | `account_groups` tree, `accounts` with nature guard, control kinds (receivable, payable, inventory, tax; receivable/payable lines need a party), system roles; templates in `spec/chart-of-accounts-templates.json` applied per company; accounts in use or with balance cannot change nature or be archived |
| Fiscal years and periods | `fiscal_years` + monthly `periods` (no overlap); FY2026-27 seeded July–June |
| Opening balances | `OB` voucher, source `opening`, difference to the opening balance equity account, idempotent |
| Double-entry journal and posting engine | `journals`, `journal_lines`, `journal_line_dimensions`; `ledger_post()` (see ADR-004) |
| Voucher numbering | Gapless per company, type and fiscal year via `voucher_series` |
| Maker-checker | Threshold per company (`journal_approval_threshold`); S140 approvals; checker ≠ maker |
| General ledger and trial balance | `/accounting/general-ledger` (opening, running balance, closing), `/accounting/trial-balance` (opening, movement, closing, balanced flag) |
| Reversal and amendment | Mirror journal linked both ways; amendment = reversal + linked corrected draft |
| Period close and reopen | Close with reconciliation, reopen with reason (audited); fiscal year close after all periods |
| Cost centers and dimensions | `cost_centers`, `dimension_types/values`; accounts can require a cost center |
| Currencies and exchange rates | Transaction and base amounts per line; immutable `exchange_rates`; FX rounding line; base currency locked once used |
| Idempotency, concurrency, reconciliation | `Idempotency-Key`; one booking per source; row locks; `ledger_reconcile()` checks balance, gaps, orphan lines, base totals |

Screens: Chart of accounts, Fiscal periods, Closing, Journal vouchers (list, editor with exact totals,
detail with post / back to draft / reverse / amend / history), Opening balances, General ledger,
Trial balance, Currencies and exchange rates, Cost centers.

## Mandatory financial safeguards — how each is enforced and tested
| Safeguard | Enforcement | Test (`apps/api/test/db/s210-accounting.test.ts` unless stated) |
|---|---|---|
| Total debit = total credit | `ledger_post` check + deferred `journal_balance_check` (transaction and base) | "refuses unbalanced, one-sided, float and over-precise amounts"; browser step "refuses an unbalanced post" |
| Exact decimal arithmetic | `numeric` columns; API `lib/decimal.ts` (BigInt, strings only, scale enforced); web `lib/decimal.ts` | "adds decimals exactly (0.10 + 0.20 = 0.30)"; browser step shows 0.10 + 0.20 = 0.30 |
| No modification/deletion of posted journals | Trigger guards (engine role only) + no column grants | "cannot be edited or deleted through the API or directly in the database" |
| No duplicate financial posting | `FOR UPDATE` + state check; idempotency index; one live booking per source | "posting the same journal twice in parallel books it exactly once"; "an Idempotency-Key returns the first journal, also under parallel retries"; "one live booking per source document" |
| No unauthorized cross-company transactions | RLS `company_scope`; composite FKs carry `company_id`; lines must reference the journal's company | "cannot use another company's accounts…"; tenant isolation tests in `s200-master-data.test.ts` and `s110-isolation.test.ts` |
| No posting into closed periods incl. races | Period `FOR SHARE` vs `FOR UPDATE` | "refuses posting into a closed period…"; "a close that starts while a posting is in flight waits…"; "a posting that starts while a close is in flight waits, then sees the period closed" |
| All writes through the domain engines | Definer functions, triggers on `current_user`, inventory accounts engine-only | "enforces account rules … inventory is engine-only" |
| Audit, RLS, RBAC, approvals preserved | Every write audited; permissions per leaf; S140 approvals with release hook | "only permitted roles can read, create, post and reverse"; three maker-checker tests |

## Test evidence (code revision `0d7f87d`)
| Command | Exit | Result |
|---|---|---|
| `npm run typecheck` | 0 | all workspaces |
| `npm test` | 0 | unit 18/18 (2 files) |
| `npm run test:db` | 0 | PostgreSQL 111/111 in 6 files: 74 existing (updated for new grants and tables) + 11 S200 + 26 S210 |
| `npm run build` | 0 | web bundle built |
| `npm run test:e2e` | 0 | browser 24/24 (17 existing + 7 new S200/S210 steps), [results](evidence/s200-s210-browser-results.json) |
| `npm audit` / `npm audit --omit=dev` | 0 | 0 vulnerabilities |
| `python3 rar.py --root . scan` | 0 | high 0, review 11 (filename-only matches on `*.sql`, `.env.example`, `password.ts`) |

New browser steps: create a customer, search, company credit terms, history · create a product,
barcode check-digit refusal then add, scan lookup · import preview with row errors, then apply ·
journal editor exact totals, refused unbalanced post, edit, post with voucher number · reversal and
balanced trial balance, general ledger · maker-checker (accountant posts 250,000 BDT, owner approves,
posted by the worker) · close a period, refused posting into it, reopen with a reason. The overflow
check now also covers 8 new screens in mobile and desktop, light and dark.

Screenshots: [parties](evidence/s200-parties.png), [posted journal](evidence/s210-journal-posted.png),
[general ledger](evidence/s210-general-ledger.png), [closing](evidence/s210-closing.png),
[journal editor on mobile](evidence/mobile-light_accounting_journal-vouchers_new.png),
[trial balance, dark](evidence/desktop-dark_accounting_trial-balance.png).

## Contracts for S220 (inventory)
- Items are `product_variants.id`; quantities `numeric(20,6)` in the variant's base unit; convert
  with `uom_convert(tenant, product, from_uom, to_uom, qty)`.
- Valuation method per company and product: `product_companies.valuation_method` (`fifo` or
  `weighted_average`), locked once bookings exist.
- Accounting: in one transaction, create the stock movement, then `createJournal(..., { sourceType:
  'inventory', sourceId, lines: [{ accountId, variantId, quantity, debit|credit }] })` and
  `postJournal(..., { engine: true })`. Only `inventory` sources can touch inventory control
  accounts; one live booking per source; a failure rolls back both stock and ledger.
- Reservations need no ledger entry; they will use the same variant and unit contracts.

## Remaining risks and open items (preserved)
- Approval threshold is set by anyone with `accounting.settings.manage` (the seeded accountant role
  has it through `accounting.*`); owner should decide whether only owners/admins may change it.
- Reversals do not go through maker-checker, even for large journals.
- Account balances in the chart are computed per account per request; fine for seed sizes, needs a
  summary table or index review before large ledgers (load test NOT_RUN).
- Seed sets `enforce_mfa_privileged = false` for development; production must enable it.
- Receivable/payable balances are tracked per party on ledger lines; ageing and settlement matching come with S300+ documents.
- NOT_RUN (unchanged from S190, still required before production): SBOM, load/performance test,
  upload malware scanning, real email provider, `visual_qa.py`, `impeccable_qa.py`, independent
  security review, named reviewers (S000), hosting cost approval (ADR-002), deployment.

## Rollback
Nothing deployed. Migrations 0006 and 0007 are forward-only and were applied only to disposable
test databases. Rollback = close the PR.
