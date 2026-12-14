# S002 — real PostgreSQL validation

2026-12-14. PostgreSQL 16.15 (local, disposable database `rar_spike`), Node v22.23.5, `pg` 8.23.1. Synthetic data only.

Reproduce: `cd engineering/phase0/pg && npm ci && ADMIN_DATABASE_URL=postgres://postgres:postgres@localhost:5432/rar_spike npm test` (creates schema `spike` and roles `rar_spike_owner` / `rar_spike_app`; never point at a real database). Result: 19/19 PASS, exit 0, run 4 times in a row with the same result. Evidence: `engineering/phase0/pg/pg-evidence.json`. The earlier JS isolate model (`accounting-spike.mjs`) was also run under Node: 10/10 PASS, exit 0.

What is now proven on a real database:
- App role is not table owner, not superuser, NOBYPASSRLS; tables use ENABLE + FORCE ROW LEVEL SECURITY.
- Scope comes from transaction-local `set_config(..., true)`; a pooled connection does not carry scope into the next transaction; no scope means zero rows and posting refused.
- USING and WITH CHECK both enforced: tenant T2 cannot read T1 rows or insert rows tagged T1.
- Composite (tenant_id, company_id) foreign keys stop cross-tenant references.
- Ledger is append-only for the app role (UPDATE/DELETE denied by grants).
- Balanced-entry rule enforced by a deferred constraint trigger (unbalanced and single-line entries rejected, nothing written).
- Idempotency by unique (tenant, company, source) + payload fingerprint: exact retry returns `duplicate`, changed payload rejected, 20 concurrent identical posts give exactly one write.
- Stock: 30 concurrent shipments of 5 against 80 units → exactly 16 succeed, quantity ends at 0, never negative, ledger and stock stay consistent.
- Closed period refuses new postings; trial balance is zero per company.

Still open (carried to S110/S210/S220): period-close locking against in-flight postings (the spike reads `closed` without a row lock because `FOR SHARE` needs UPDATE rights; real engine will use a period table and advisory lock), tax/FX, partial receipt, rounding, multi-unit and valuation layers, ERP adapter benchmarking, hosting cost approval.
