# S100–S130 — application foundation (first increment)

> The "Not yet" column below was the state after the first increment. All of it was delivered in S110–S140 and accepted in [S190](S190_FOUNDATION_ACCEPTANCE.md).

2026-12-14. Branch `ai/S100-app-foundation`, stacked on `ai/S001-S002-foundation-discovery` (PR #2). Synthetic data only; nothing deployed.

## What exists now
| Task | Delivered in this increment | Still open before the task can close |
|---|---|---|
| S100 monorepo, local dev, CI, seeds | npm workspaces (`packages/db`, `apps/api`, `apps/web`), SQL migrations + runner, synthetic seed, `docker-compose.yml` (PostgreSQL 16), `.env.example`, GitHub Actions CI with a real PostgreSQL 16 service | First green CI run on GitHub |
| S110 tenant/company/branch + isolation | `tenants`, `companies`, `branches`, `memberships`, `membership_scopes`; composite tenant FKs; RLS ENABLE+FORCE on every tenant table; non-owner NOBYPASSRLS app role; transaction-local scope | Jobs/outbox and file-storage isolation tests (no jobs or storage exist yet) |
| S120 identity, memberships, RBAC | Email + password login (scrypt), opaque server sessions (only SHA-256 stored), httpOnly SameSite=Lax cookie, CSRF token, login rate limit, logout revocation, roles/permissions with default deny and explicit deny, platform permissions blocked for tenant roles, membership re-checked on every request | MFA, invitations, password reset, maker-checker, device/session management UI, shared rate-limit store |
| S130 app shell, module registry | React shell: login, company picker, grouped company switcher, searchable collapsible sidebar from `spec/module-catalog.json` filtered server-side by permission, breadcrumbs, mobile drawer, Executive overview dashboard with real scoped counts and recent audit activity, "planned" pages for unbuilt leaves | Settings, business templates, module dependency tests, global command search, notifications |

The dashboard shows only real figures from the database (companies, branches, people, audit events). Sales, cash and stock KPIs need the ledger and stock engines (S210/S220) and are not faked.

## Run locally
```bash
docker compose up -d            # or any local PostgreSQL 16
cp .env.example .env
npm ci
npm run db:migrate && npm run db:seed
npm run build && npm start       # http://127.0.0.1:3000  (API + built web app + job worker)
npm run test:db && npm run test:e2e   # PostgreSQL integration and browser regression (throwaway databases)
# or: npm run dev:api  and  npm run dev:web  (http://localhost:5173)
```
Seed users (dev only, password `ChangeMe-Dev-Only-1`): `owner@demo.example` (2 tenants, 3 companies), `viewer@demo.example` (1 company, read-only), `retail@demo.example`.

## Evidence (2026-12-14, PostgreSQL 16.15, Node v22.23.5)
| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` (unit) | 10/10 PASS |
| `npm run test:db` (real PostgreSQL) | 24/24 PASS |
| `npm run build` | exit 0, JS 272 kB (86 kB gzip) |
| Browser walk-through (headless Chrome 1440px + 390px) | login → company picker → dashboard → switch to another tenant's company → planned page → mobile drawer; only console error is the expected 401 from the pre-login session check |
| CI on GitHub | NOT_RUN until the PR runs |

## Decisions taken in this increment (ADR-001 accepted 2026-12-14)
- Fastify + plain SQL instead of NestJS + ORM (accepted by owner).
- Server sessions in PostgreSQL instead of JWT: revocation is immediate and nothing sensitive sits in the browser.
- `sessions` is the only table without RLS: it is read before a tenant is known; it holds only hashes and is never exposed by the API.
- `rar_auth` (NOLOGIN, BYPASSRLS, SELECT-only) owns the two pre-tenant lookup functions so tables can keep FORCE RLS.
