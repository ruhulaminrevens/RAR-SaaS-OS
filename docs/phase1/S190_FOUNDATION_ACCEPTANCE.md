# S190 — Foundation acceptance (Phase 1, gates G01 + G02)

Status: **ACCEPTED by the owner on 2026-12-14 for the applicable P1 foundation scope** (PR #2 → #3 → #4
merged, main `30d07d0`, CI green). The NOT_RUN items below remain open and are still required for
production acceptance. Phase 2 was authorized for S200 and S210 only.

| Item | Value |
|---|---|
| Date | 2026-12-14 |
| Branch / PR | `ai/S110-S190-foundation-completion` (stacked on `ai/S100-app-foundation` → `ai/S001-S002-foundation-discovery` → `main`) |
| Code revision tested | `7443a8e4fa09dc80f984d9e3a190f09bb15f6cdc` (later commits on this branch are documentation only) |
| Environment | Linux container, Node 22.23.5, PostgreSQL 16.15, Chromium via Playwright 1.63.0 |
| Data | Synthetic seed only (`packages/db/src/seed.ts`): 2 tenants, 3 companies, 4 branches, 5 users; passwords generated per run |
| Framework | RAR AI Project OS v3.0.0 @ `459ac1809e8e`, profile node, risk critical |
| Reviewer | Owner review pending. No independent reviewer has signed off. |

## Scope delivered

| Task | Delivered | Evidence |
|---|---|---|
| S110 | Company-level RLS on every company table (`in_company()`), composite tenant/company FKs, transactional outbox, PostgreSQL job queue (SKIP LOCKED leases, backoff, dead-letter, idempotency, tenant pause, `JOBS_DISABLED` kill switch), tenant/company-keyed file storage with type sniffing, session functions instead of table grants, multi-tab `x-rar-company` guard, least-privilege roles (`rar_app`, `rar_worker`, NOLOGIN definers `rar_auth`/`rar_jobs`) | `apps/api/test/db/s110-isolation.test.ts` 18/18 |
| S120 | TOTP MFA (secrets AES-256-GCM at rest, one-time recovery codes, enforcement for privileged roles per tenant), invitations (one-time, email-bound, privileged ones via approval), password reset (no account enumeration, one-time, revokes all sessions), password change, device list/revoke/revoke-others, admin revoke/suspend, PostgreSQL-shared rate limiting | `apps/api/test/db/s120-identity.test.ts` 16/16 |
| S130 | Company settings with `If-Match` optimistic locking and audited before/after diff, branches, business templates, module entitlements with two-way dependency validation, global command search (permission + entitlement + RLS filtered, wildcard-safe), notification center | `apps/api/test/db/s130-s140-platform.test.ts` |
| S140 | Approval engine (maker-checker, DB-enforced self-approval refusal, approver permission, payload digest checked before execution, state-machine trigger), per-tenant tamper-evident audit hash chain with verify, job/outbox engines | `s120-identity`, `s130-s140-platform`, `s110-isolation` |
| UI | MFA sign-in, My account, forgot/reset password, invitation accept/register, Users & roles, Invitations, Approvals inbox, Alerts, Legal entity settings, Branches, Business templates, Module catalog, Access review, Media library, Ctrl+K search, notification bell, multi-tab pause banner | `apps/web/e2e/foundation.e2e.ts` 17/17 |

## Commands and results (exit code 0 unless stated)

| Gate check | Command | Result |
|---|---|---|
| G01 lockfile install | `npm ci` (CI) / `npm install` | PASS, 0 vulnerabilities |
| G01 typecheck | `npm run typecheck` | PASS |
| G01 unit | `npm test` | PASS 18/18 (permissions, navigation, TOTP RFC 6238 vectors, crypto, module graph, templates, password hashing, commit-before-reply guard) |
| G01 + G02 PostgreSQL integration | `npm run test:db` | PASS 74/74 (foundation 24, S110 18, S120 16, S130/S140 + API security 16) |
| G01 build | `npm run build` | PASS (web 314 kB JS, 95 kB gzip) |
| G01 migrations | `npm run db:migrate` on an S100-era dev database | PASS, 3 forward migrations applied (0003–0005); fresh install covered by every test run |
| G01 dependency scan | `npm audit --audit-level=high` | PASS, 0 vulnerabilities |
| G01 secret scan | `python3 rar.py --root . scan` | PASS, high 0; 9 "review" items are file names only (`*.sql`, `.env.example`, `password.ts`), reviewed: no secrets |
| Browser regression | `npm run test:e2e` | PASS 17/17 — `docs/phase1/evidence/s190-browser-results.json` |
| Performance smoke | 200 sequential requests per endpoint, local dev server | p95 ≤ 9.8 ms on all 7 hot endpoints — `docs/phase1/evidence/s190-api-latency.json` |
| CI | `.github/workflows/ci.yml` now also runs browser regression and `npm audit` | Result recorded on the PR |

## G02 isolation matrix (what is proven, and where)

| Surface | Direct access | Indirect access |
|---|---|---|
| API reads/writes | Other tenant/company ids return 404/409; no cross-company rows in lists (foundation, s110) | Stale tab header → 409 `context_changed` (s110, s130 security, browser multi-tab) |
| Database (RLS) | `rar_app` cannot see other company rows even with crafted queries; `WITH CHECK` blocks writes (s110) | Session/rate-limit/reset/mail tables have no `rar_app` grant (s110 grant snapshot) |
| Files | Upload stored under tenant/company key; download from other company 404 (s110) | Disabled module blocks file routes (s130) |
| Jobs / outbox | Worker role limited to 3 functions; jobs run in the job's own scope; suspended tenant/archived company skipped (s110) | Outbox relayed exactly once, rolled back with its transaction (s110) |
| Search | Only permitted, entitled, same-company results; `%`/`_` treated as text (s130) | Other tenant's people never returned (s130) |
| Notifications | Own notifications only, per company; cannot mark another user's (s130) | — |
| Audit | Tenant chain verify; tampering by table owner detected; other tenant unaffected (s140) | Refused actions are audited even though their transaction rolls back (s110) |
| Identity | Disabled users, suspended tenants, archived companies refused at sign-in and on every request (s110) | Password reset / change / MFA enable revoke other sessions (s120) |
| Reports / AI | Not built yet: NOT_APPLICABLE in P1 | Will be gated in their own tasks |

## Defects found by this acceptance run and fixed

1. **Responses sent before COMMIT.** Several workspace routes called `reply.code(n).send()` inside the transaction callback, so a client could see success before the data was committed (seen as intermittent test failures). Fixed: bodies are returned and sent after commit; unit guard `commit-before-reply.test.ts` prevents regressions.
2. **Users page returned 500.** `GET /api/v1/members` grouped by a non-unique column on a composite key. Fixed; a list-screen smoke test now covers every list endpoint.
3. **Mobile layout overflow** on dashboard and users tables. Fixed with stacked tables below 640 px; browser suite checks 6 screens × desktop/mobile × light/dark.

## Not run / not applicable (NOT_RUN is not PASS)

| Item | Status | Reason / next step |
|---|---|---|
| RAR `visual_qa.py` | NOT_RUN | Python Playwright is not installed in this environment; the Node Playwright suite covers the same four profiles (desktop/mobile × light/dark). |
| RAR `impeccable_qa.py` | NOT_RUN | Downloads a pinned binary; not run without owner approval. |
| SBOM | NOT_RUN | `npm sbom` fails on workspace `*` ranges (EINVALIDPURLTYPE); a reviewed SBOM tool is needed. Dependency inventory is the lockfile. |
| Real email delivery | NOT_APPLICABLE | No mail provider (zero paid services). Invitations and resets are written to `mail_outbox`; a sender is a later, owner-approved decision. |
| Malware scanning of uploads | NOT_RUN | Type sniffing and size limits only; scanning belongs to S440. |
| Load / concurrency testing beyond smoke | NOT_RUN | Single-node smoke only; proper load test before any staging. |
| Staging / production deploy, backup/restore drill | NOT_RUN | Not authorized. |
| Independent security review | NOT_RUN | Requires a named reviewer (S000). |

## Upgrade note

Databases created before S110 get `tenants.enforce_mfa_privileged = true` (secure default). Owners and
admins then see "Your role needs two-step verification" until they enable MFA in **My account**.
A fresh dev seed sets it to `false` for convenience; tests turn it on where they check enforcement.

## Decision requested

Owner review of PR #2 → #3 → #4 in order. After merge and owner approval of this report, Phase 2 starts
with S200 (party/catalog/UOM/tax foundations) and S210 (ledger), using the engines accepted here.
