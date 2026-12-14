# Decision log
Record only approved durable decisions. Include date UTC, ID, decision, rationale, consequences, owner and evidence/PR. Do not erase history; supersede with new entries.

| Date (UTC) | ID | Decision | Rationale | Consequences | Owner | Evidence |
|---|---|---|---|---|---|---|
| 2026-12-14 | ADR-001 | Fastify 5 + TypeScript + plain SQL (`pg`) + PostgreSQL 16 RLS; React 19 + Vite; server sessions; SQL migrations; modular monolith. Replaces NestJS + ORM proposal. | Small dependency surface, explicit per-request transactions for RLS, no paid services | Module plugins under apps/api/src/modules; parameterized SQL; least-privilege DB roles | Ruhul | docs/phase0/ADR-001-ENGINE.md, PR #3 |
| 2026-12-14 | S190 | S190 foundation acceptance accepted for the applicable Phase 1 scope; Phase 2 authorized for S200 and S210 only | PR #2–#4 merged, main CI green | NOT_RUN items stay open for production; no merge/deploy/release without explicit authorization | Ruhul | docs/phase1/S190_FOUNDATION_ACCEPTANCE.md, owner message 2026-12-14 |
