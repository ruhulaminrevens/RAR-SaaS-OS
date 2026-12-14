# RAR SaaS OS

AI-Powered Universal Business Operating System. One Platform. Multiple Companies. All Business Operations.

**Status:** specification 1.0 approved by PR #1. Phase 1 foundation (S100–S190) merged and accepted by the owner: login with MFA, multi-company workspaces with company-level isolation, invitations, maker-checker approvals, audit chain, jobs/outbox, settings, templates, modules, search and notifications. Not a software release; nothing deployed. Run it locally: [docs/phase1/S100_FOUNDATION.md](docs/phase1/S100_FOUNDATION.md). Acceptance evidence: [docs/phase1/S190_FOUNDATION_ACCEPTANCE.md](docs/phase1/S190_FOUNDATION_ACCEPTANCE.md). Phase 2 in review: S200 business master data and S210 accounting core ([report](docs/phase2/S200_S210_MASTER_DATA_ACCOUNTING.md)).

- [Master Blueprint & Engineering Specification](docs/MASTER_BLUEPRINT.md) — approved authoritative product baseline.
- [Module & submenu catalog](docs/MODULE_CATALOG.md) / [machine-readable manifest](spec/module-catalog.json)
- [Data architecture and ERD](docs/DATA_ARCHITECTURE.md)
- [API & event contracts](docs/API_CONTRACTS.md)
- [Business workflows](docs/BUSINESS_WORKFLOWS.md)
- [Permissions and AI policies](docs/SECURITY_AI_POLICY.md)
- [UI design system](docs/UI_DESIGN_SYSTEM.md)
- [Engineering backlog](docs/ENGINEERING_BACKLOG.md) / [Production acceptance](docs/ACCEPTANCE.md)
- Stack ([ADR-001](docs/phase0/ADR-001-ENGINE.md), accepted 2026-12-14): Fastify 5 + TypeScript + plain SQL (`pg`) + PostgreSQL 16 RLS, React 19 + Vite, server-side sessions, SQL migrations, modular monolith.
- [Agent instructions](AGENTS.md) / [initial checkpoint](docs/CHECKPOINT.md)

Working project uses the separately maintained [RAR AI Project OS](https://github.com/ruhulaminrevens/RAR-AI-Project-OS). Verify approved compatible release and pin a commit before adoption. Do not modify existing business deployments from this repository. See [Phase 0 checkpoint](docs/CHECKPOINT.md), [S000 approval](docs/phase0/S000_APPROVAL.md), [S001 adoption runbook](docs/phase0/ADOPTION_RUNBOOK.md), [ADR-001](docs/phase0/ADR-001-ENGINE.md) and [ADR-002](docs/phase0/ADR-002-DEPLOYMENT.md).
