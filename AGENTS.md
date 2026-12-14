# RAR SaaS OS — working-project agent instructions

Read README.md, docs/MASTER_BLUEPRINT.md, docs/ENGINEERING_BACKLOG.md, docs/ACCEPTANCE.md and docs/CHECKPOINT.md; read relevant domain docs and adopted .rar-ai instructions before work. Specification approved via PR #1. Do not rebuild or expand scope without ADR. Follow central RAR AI Project OS workflow from https://github.com/ruhulaminrevens/RAR-AI-Project-OS (README Agent Workflow). Verify stable release and exact commit; inspect CLI help; preview adoption/sync on clean task branch, select correct profile and critical risk, preserve local project instructions. Do not claim adoption until actually applied/validated. Verified published stable v3.0.0 at 459ac1809e8e5d45ff563814381e5151d32b6a74; v3.1.0 release/tag not found on 2026-12-14. Follow docs/phase0/ADOPTION_RUNBOOK.md. Actual adoption not yet executed.

- Continue S001/S002 after S000 approval record; no speculative app scaffold before approvals.
- No direct main pushes, force pushes, paid service activation, unreviewed external scripts or automatic production writes/migrations/releases. Owner authorizes merge and deploy separately.
- Keep tenant isolation, accounting, stock, audit and AI policies mandatory. No secrets/real customer data in repo. Synthetic fixtures only. No direct database writes bypassing engines. No unapproved integration into NABIAD/SUNMARK.
- Use exact task ID, pinned baseline, focused scope, dependency check, tests and independent review. Evidence: actual commands/exit codes and artifact links; NOT_RUN not PASS. Apply design/performance/security capabilities only where supported by pinned framework.
- Update checkpoint with exact repo/branch/HEAD, framework ref, task, changed paths, evidence, blockers, PR and next safe step. Avoid version bump/release unless authorized. Keep business specification decisions traceable via ADR and PR.

## Working-agent starting prompt
Follow RAR AI Project OS for this working repository. Verify current main and open PRs, read the authoritative approved specification and checkpoint, pin approved compatible framework, preview adoption as critical-risk, and complete only S000/S001 within authorized scope. Preserve all existing production systems. Do not bypass gates. Report actual evidence and next safe task.
