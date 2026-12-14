# Decision log
Record only approved durable decisions. Include date UTC, ID, decision, rationale, consequences, owner and evidence/PR. Do not erase history; supersede with new entries.

| Date (UTC) | ID | Decision | Rationale | Consequences | Owner | Evidence |
|---|---|---|---|---|---|---|
| 2026-12-14 | ADR-001 | Fastify 5 + TypeScript + plain SQL (`pg`) + PostgreSQL 16 RLS; React 19 + Vite; server sessions; SQL migrations; modular monolith. Replaces NestJS + ORM proposal. | Small dependency surface, explicit per-request transactions for RLS, no paid services | Module plugins under apps/api/src/modules; parameterized SQL; least-privilege DB roles | Ruhul | docs/phase0/ADR-001-ENGINE.md, PR #3 |
