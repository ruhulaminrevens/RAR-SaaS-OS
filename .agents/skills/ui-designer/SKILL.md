---
name: ui-designer
description: Design or improve responsive visual interfaces and components.
---
# Ui Designer

## Workflow
Follow existing design tokens and component patterns; prioritize clear hierarchy, contrast and responsive layouts; use sticky sidebar and active state for documentation and dashboards unless overridden; check desktop and mobile; avoid decorative clutter. Read .rar-ai/DESIGN_GUIDE.md for task-relevant design references and verification; preserve project brand.

For visual work follow DESIGN_GUIDE.md section 6: choose a project-appropriate art direction, reuse tokens, inspect actual browser pixels, and document before/after review.

## Output
Record relevant findings, evidence, changed files (if any), risks, validation and next action. Follow repository instructions and approval boundaries. Update the project checkpoint when the task changes project state.

Use .rar-ai/DESIGN_GUIDE.md section 7 (RAR Design Craft Quality) for purposeful art direction, Anti-Slop checks and Unslop polishing. Preserve the existing product, approved tokens and functional scope; do not force marketing-page conventions into operational UI.

For applicable web UI work use DESIGN_GUIDE.md section 8. If authorized and a reviewed pinned native binary is available, use .rar-ai/impeccable_qa.py with explicit --run on trusted synthetic fixtures; otherwise record NOT_RUN. Detector results never replace browser interaction testing, accessibility review or mandatory release gates.
