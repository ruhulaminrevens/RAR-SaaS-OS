# ADR-004 — Accounting core: database-enforced posting engine

- Status: **PROPOSED** (part of the S200/S210 PR; becomes accepted when the owner merges it)
- Date: 2026-12-14
- Task: S210
- Owner: Ruhul

## Context
The mandatory safeguards are: debit = credit, exact decimals, no change or delete of posted
journals, no duplicate posting, no cross-company transactions, no posting into closed periods
(including close/post races), every business write through the approved engine, and audit, RLS,
RBAC and approval policies preserved. Application code alone cannot guarantee these under
concurrency or against a mistaken direct query.

## Decision
1. **The ledger engine lives in PostgreSQL** as `SECURITY DEFINER` functions owned by a new
   `NOLOGIN NOBYPASSRLS` role `rar_ledger`: `ledger_post`, `ledger_submit`, `ledger_recall`,
   `ledger_reverse`, `ledger_close_period`, `ledger_reopen_period`, `ledger_close_fiscal_year`,
   `ledger_reconcile`. The API (`apps/api/src/modules/ledger/engine.ts`) is the only caller.
2. **Guards are triggers that recognise the engine by `current_user = 'rar_ledger'`.**
   `journal_guard` and `journal_line_guard` refuse any insert/update/delete of a posted or
   pending journal (and its lines and dimensions) from any other role, including the API role.
   `rar_app` has no `UPDATE` on state, voucher or posting columns at all.
3. **Balance is checked twice**: by `ledger_post` before posting and by a deferred constraint
   trigger `journal_balance_check` at commit, in transaction and base currency.
4. **Concurrency**: `ledger_post` locks the journal `FOR UPDATE` and its period `FOR SHARE`;
   closing locks the period `FOR UPDATE`. A close therefore waits for in-flight postings, and a
   posting that waited for a close sees the period closed and fails with `PERIOD_CLOSED`.
5. **Gapless voucher numbers** per company, voucher type and fiscal year are taken by an `UPDATE`
   of the `voucher_series` row inside the posting transaction (format `JV-FY2026-27-000001`).
   A rolled-back posting releases its number with the row lock.
6. **Duplicates**: a unique partial index on `(company_id, idempotency_key)` makes retries return
   the first journal; a unique partial index on `(company_id, source_type, source_id)` for live
   journals allows only one booking per source document; posting an already posted journal is
   refused.
7. **Corrections never edit history**: reversal creates a mirror journal linked both ways; a
   reversal cannot be reversed; amendment = reversal + a new linked draft.
8. **Maker-checker**: a journal whose base total is at or above
   `companies.journal_approval_threshold` is dry-run posted inside a savepoint, rolled back, sent to
   the S140 approval engine (`ledger.journal-post`) and locked as `pending_approval`. The approver
   (never the maker) posts it via the job executor; a reject or a failed execution returns it to
   draft through the new executor `release` hook.
9. **Multi-currency**: each line keeps transaction amount and base amount at the currency's
   scale; the rate comes from the journal or `exchange_rates` (immutable rows); rounding
   differences up to half a minor unit per line go to the company's FX rounding account.
10. **S220 contract**: inventory and other engines call `createJournal` with `sourceType` /
    `sourceId` and lines that may carry `variantId` + `quantity`, then `postJournal(...,
    {engine: true})` in the **same transaction** as the stock movement. Only source type
    `inventory` may post to accounts whose control kind is `inventory`; manual journals cannot.

## Consequences
- Business rules for posting are in SQL and covered by PostgreSQL tests (26 in
  `apps/api/test/db/s210-accounting.test.ts`), including two-connection race tests.
- Schema changes to the ledger need a migration that re-creates the definer functions with the
  same ownership and grants.
- S290 (migration 0011): `ledger_reverse` also enforces approval for reversals at or above the
  thresholds (`REVERSAL_NEEDS_APPROVAL` without an approved request for that journal), and thresholds
  change only through `finance_threshold_apply` for an approved `finance.threshold-change` request.
- Period insertion is still done by the API role (overlaps are refused by an exclusion
  constraint); fiscal year creation could move into the engine later.

## Alternatives considered
- Application-only enforcement with ORM hooks: bypassable by any direct query, weak under races.
- Event-sourced ledger: more moving parts, no benefit at this scale.

## S290 closure (2026-12-20)
Owner-approved policy requires independent reversal approval when the original posting required it or the current threshold applies (whichever is stricter). Migration 0012 stores the original requirement, treats missing legacy snapshots conservatively, and validates exact approved document/date/reason plus checker scope in `ledger_reverse`. The API uses the shared DB rule. Threshold changes require owner/finance controller proposal and separate authorized checker; ordinary accountants cannot tune thresholds. PR #8 merged at `6e13aff`; CI at `4ab7242` was green, 167/167 DB tests. Reversed voucher/source numbers remain permanently reserved.

## Daily totals (2026-12-25, proposed with migration 0015)
Reports read `account_daily_balances` and `journal_daily_counts`, which the engine updates in the posting transaction. Journal lines remain the only source of truth; `ledger_reconcile()` compares the totals with them. See `docs/phase3/DB_RESTART_AND_REPORT_SPEED.md`.
