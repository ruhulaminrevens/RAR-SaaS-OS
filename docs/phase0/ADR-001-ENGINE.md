# ADR-001 — Engine and technology selection (PROPOSED)
Owner: product/architecture + finance reviewer (role assignments proposed; named signoff pending).
Decision candidate: native modular monolith with original ledger/stock engines and API adapters to existing ERP/shops; no copied upstream ERP code until license and compatibility approval. React/TypeScript UI, NestJS/TypeScript API, PostgreSQL data; exact versions, ORM/SQL strategy and dependency licenses pending reproducible stack proof. Start local Docker; separate workers after core. Do not make Redis, Supabase cloud, paid AI or external SaaS required by default.

| Option | Advantages | Risks / gate |
|---|---|---|
| Original native engines | consistent tenant boundaries, custom business rules, flexible adapters | high financial correctness burden; independent finance review, actual PostgreSQL concurrency/RLS, full fixture coverage required |
| ERPNext via adapter | established ERP domains | mapping/upgrade/tenant boundary and GPL obligations if distributing covered derivative code; no runtime trial performed |
| Odoo Community via adapter | extensible ERP ecosystem | feature/edition differences and LGPL compliance; no runtime trial performed |
| Odoo Enterprise | expanded commercial features | valid subscription required; excluded from zero-additional-cost starting scope |
Sources inspected: https://docs.frappe.io/legal/others/license-and-trademark (ERPNext GPLv3, Frappe Framework MIT); https://www.odoo.com/documentation/18.0/sl/legal/licenses.html (Community LGPLv3; Enterprise subscription license). Review specific pinned versions/add-ons/redistribution and select repository license before importing third-party code. Central RAR framework license MIT at verified pin; preserve copyright and third-party notices. Not legal advice.

S002 proof: original isolated integer minor-unit accounting/stock model, 10 checks executed in JavaScript isolate, results under engineering/phase0/spike-evidence.json. Exact fixture after return: cash BDT 9,000; AR 440; inventory 4,100; AP 3,000; profit 540; assets and liabilities+equity 13,540. Demonstrates arithmetic, source replay and simple scope guard, not a persistent engine. Re-run `node engineering/phase0/accounting-spike.mjs` on approved runtime. Missing: real authorization, transactional locking and concurrent stock, RLS, tax/FX, partial receipt, rounding, multi-unit/valuation, full framework/runtime stack build and actual ERP adapter benchmarking. Native decision not final until these gaps assessed and owner approves.
