# S001 — Framework adoption preflight (not yet adopted)

2026-12-14. Baseline c0deb3a2eb860e81c4ce8e6b3c16126d3326b324 (PR #1 merged with explicit owner approval). Latest release endpoint returned published non-draft non-prerelease v3.0.0; tag resolved to 459ac1809e8e5d45ff563814381e5151d32b6a74; VERSION = 3.0.0 and docs/v3/RELEASE_GATE.json status RELEASED and owner authorization true. v3.1.0 mentioned on main README but its release/tag endpoints returned 404; do not use it as approved stable. Framework's own capability matrix contains stale candidate references; rely on exact release gate and actual tests, not claims. Its waivers are not inherited by this project. Framework MIT license, third-party notices preserved if adopted.

Source reviewed: pinned rar.py (PROFILES, managed_files, sync_plan, adopt), rar_os/core/journal.py classify, template/AGENTS.md, PROTOCOL.md. Generic profile is appropriate for pre-scaffold documentation repo; critical risk for finance and tenant security. Reassess profile after architecture selected. Static remote tree comparison: 42 missing template files; 1 differing existing path(s), including AGENTS.md. See engineering/phase0/adoption-preflight.json. Do not overwrite AGENTS.md; preserve its product rules, add central protocol references after preview and review. The framework adopt command adds missing files only; its conflict report still requires review. Do not synthesize .rar-ai lock/manifest manually. Actual CLI preview/apply/validate NOT_RUN: local GitHub DNS failure during clone. No managed files copied. No optional scripts or binary installed.

## Reproduce on authorized clean PC checkout (PowerShell)
Use two separate folders that do not exist or use already verified clean checkouts; do not reset a dirty checkout.
```powershell
git clone https://github.com/ruhulaminrevens/RAR-AI-Project-OS.git RAR-AI-Project-OS
git -C RAR-AI-Project-OS switch --detach 459ac1809e8e5d45ff563814381e5151d32b6a74
git -C RAR-AI-Project-OS rev-parse HEAD
git clone https://github.com/ruhulaminrevens/RAR-SaaS-OS.git RAR-SaaS-OS
git -C RAR-SaaS-OS switch ai/S001-S002-foundation-discovery
git -C RAR-SaaS-OS status --short --branch
python RAR-AI-Project-OS/rar.py --version
python RAR-AI-Project-OS/rar.py adopt --help
python RAR-AI-Project-OS/rar.py --root RAR-SaaS-OS doctor
python RAR-AI-Project-OS/rar.py --root RAR-SaaS-OS adopt --profile generic --risk critical
```
Check exact pin and clean branch before proceeding; compare actual CLI preview against static evidence. Stop if unexpected conflict. After review of AGENTS conflict and authorized adoption, run same adopt with --apply, inspect diff, integrate local instructions and fill actual project state, preserve upstream MIT notice, preview validate then run relevant trusted tests. Use native framework task/roadmap schemas after actual adoption, not invented .rar-ai state. Do not commit secrets. PR review and authorized merge separate. No app release.
