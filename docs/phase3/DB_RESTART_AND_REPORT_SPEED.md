# Database restart crash and slow reports on large ledgers

Status: **REVIEW.** Defect fixes requested by the owner on 2026-12-25; nothing merged, deployed or released.

| Item | Value |
|---|---|
| Base | `main` @ `5f91ca1` |
| Branch | `ai/fix-db-restart-report-speed` |
| Migration | `0015_ledger_daily_balances.sql` |
| Environment | Linux container, 4 CPU, Node 22.24.0, PostgreSQL 16; load generator on the same machine |
| Data | Synthetic only: one company, 500,000 vouchers, 1,000,000 journal lines |

## Defect 1: the API process ended when PostgreSQL restarted
`pg` reports a lost connection as an `error` event on the pool (idle connection) or on the client (checked out, between
two queries). Neither had a listener, so Node ended the process. `createPool` in `apps/api/src/db.ts` now listens to both.
Requests that hit the outage get `503 database_unavailable` with `Retry-After` instead of `500`, and a request waits at
most 10 s for a connection. The server does not retry writes itself: a connection can break after COMMIT, so the client
must retry with the same `Idempotency-Key`.

## Defect 2: reports added up every line ever booked
Two small tables are kept by the ledger engine: `account_daily_balances` (per account and day) and `journal_daily_counts`
(per voucher type and day).

- Written only by `rar_ledger`, in the same transaction as the posting; the API role has `SELECT` only, under the same RLS.
- Updated by a deferred trigger at COMMIT behind one advisory lock per company, so postings cannot deadlock on them.
- A posting that cannot update them does not commit.
- `ledger_reconcile()` has two new checks: `daily_balance_mismatch` and `daily_count_mismatch`.
- The migration fills both tables from existing books and blocks postings while it runs (1.6 s for 1,000,000 lines here).

The trial balance, chart of accounts, fiscal calendar, inventory valuation and journal list read these tables. The general
ledger uses them to find the days that hold the requested page and reads only those days. Two list indexes and one
customer/supplier index were added.

## Results (100 users, 20 s, about 1 s between actions, 1,000,000 lines)

| Measure | Before | After |
|---|---|---|
| Read p95 | 21,704 ms | 10 ms |
| Write p95 | 15,206 ms | 16 ms |
| Trial balance, one request | 4,444 ms | 7 ms |
| Chart of accounts, one request | 4,249 ms | 7 ms |
| Journal list, one request | 1,206-1,546 ms | 7-10 ms |
| General ledger, first page | 2,378-3,202 ms | 20-29 ms |
| Database restart under load | process exited, 1,038 failed requests | process stayed up, 0 failed requests, slowest 2.4 s |

No run lost, duplicated or unbalanced a confirmed posting. Raw numbers: `evidence/db-restart-report-speed.json`.

Old and new code were also run side by side on the same 1,000,000 lines and 46 report requests compared: 45 equal. The
other is a general ledger page past the last row, where the old code returned totals of 0 and the new code returns the
real totals. For the journal list the totals and dates were compared, not each row. Amount strings were compared as
numbers: an empty total can now read `0.0000` instead of `0`.

## Not solved here
- Journal **text search** still reads every voucher: about 0.8 s at 500,000 vouchers.
- A general ledger filtered to one customer or supplier still reads all their lines (0.8 s for 62,000 lines).
- `ledger_reconcile()` still reads every line on purpose (5.6 s); it runs on the closing screen and at period close.
- NOT_RUN: RAR scan, production hardware, a database outage longer than a restart, several API processes.
