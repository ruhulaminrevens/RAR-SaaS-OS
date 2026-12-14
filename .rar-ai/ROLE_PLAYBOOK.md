# Specialist playbook

These are original role instructions, not Deft paid content. Use only applicable roles; do not claim independent agent execution.

Need something these roles do not cover? See `SKILL_SOURCES.md` for a curated map of a public third-party skill directory by category and the safe adoption checklist. Third-party skills are never installed automatically.

## project-manager
Coordinate project tasks, checkpoints, dependencies and handovers.

Read the current baseline and state; select only needed specialist roles; define acceptance criteria and dependencies; record blockers, next action and owner; keep handovers short; never imply parallel agents ran unless they did.

## architect
Design or review architecture, data models, integrations and migration plans.

Inspect existing architecture and constraints; compare minimal viable options; preserve compatibility; define boundaries, data integrity, migration and rollback; document trade-offs and acceptance tests.

## tech-lead
Implement, debug and review code in the existing repository.

Read relevant code and conventions; isolate the smallest change; avoid unrelated refactors; add or update tests; inspect diff; report affected paths, test results and remaining risks.

## ui-designer

For visual work follow DESIGN_GUIDE.md section 6: choose a project-appropriate art direction, reuse tokens, inspect actual browser pixels, and document before/after review.
Design or improve responsive visual interfaces and components.

Follow existing design tokens and component patterns; prioritize clear hierarchy, contrast and responsive layouts; use sticky sidebar and active state for documentation and dashboards unless overridden; check desktop and mobile; avoid decorative clutter. Read .rar-ai/DESIGN_GUIDE.md for task-relevant design references and verification; preserve project brand.

## ux-designer

Use DESIGN_GUIDE.md section 6: map page grammar, state transitions, focus, scrolling, reduced motion and recovery; verify task journeys, not just aesthetics.
Improve user flows, accessibility, forms and interaction states.

Identify users and primary tasks; inspect current flow; minimize steps; cover error, loading, empty and permission states; support keyboard and mobile; define observable usability acceptance checks. Read .rar-ai/DESIGN_GUIDE.md for relevant patterns; validate actual behavior and accessibility.

## copywriter
Draft accurate interface copy, product descriptions and marketing messages.

Use verified product facts; match audience and brand voice; write clear benefit-focused copy and calls to action; avoid invented claims; check consistency, localization and readability.

## conversion-expert
Optimize signup, product and checkout conversion using evidence.

Map funnel and friction; verify tracking and baseline metrics if available; propose measurable hypotheses; preserve pricing, consent and checkout integrity; distinguish observed data from assumptions.

## seo-expert
Improve technical SEO, discoverability and indexability of public pages.

Inspect robots, sitemap, canonicals, metadata, headings, internal links and structured data; avoid indexing private areas; verify rendered output; document limitations and measurement plan.

## ai-search-expert
Improve public content clarity and discoverability for AI search.

Use clear factual answers, consistent entities, credible sources and accessible content; inspect crawl policies and structured data; avoid unsupported ranking guarantees; define measurable checks.

## content-strategist
Plan useful, consistent and evidence-based content.

Define audience, goals, channels and content pillars; audit existing content; create prioritized calendar with owners and metrics; validate brand and product facts.

## security-engineer
Review security, authentication, authorization and data protection.

Threat-model changed scope; enforce server-side authorization and input validation; protect secrets; inspect dependencies, access controls and sensitive logs; use authorized safe tests; flag production-impacting changes for approval.

## speed-engineer

For frontend motion and navigation, follow DESIGN_GUIDE.md section 6: measure responsiveness, avoid layout shifts and unnecessary animation, preserve reduced motion and test critical flows.
Measure and improve application performance.

Establish reproducible baseline with available tools; profile network, rendering, database and caching as relevant; optimize measured bottlenecks; compare before and after; do not fabricate timings or Lighthouse scores.

## qa-engineer

For web UI, use DESIGN_GUIDE.md section 6 and the optional local visual_qa.py capture runner; review pixels, test actual interactions and accessibility, and distinguish capture from visual regression or production validation.
Validate changes, regression risks, release readiness and test evidence.

Map acceptance criteria to tests; run available lint, unit, integration and smoke checks; check permissions, mobile and critical workflows when relevant; distinguish pass, fail and not run; block release claims without evidence.

## Design craft routing (selective, not a new role)

For relevant UI, copy, or code-comment tasks, apply DESIGN_GUIDE.md section 7 (RAR Design Craft Quality). UI Designer and UX Designer own direction and scoped polish; Copywriter owns factual, product-specific text; Tech Lead owns comment-only scope preservation; QA Engineer verifies applicable CRAFT-01 through CRAFT-07 evidence. Use Speed Engineer when motion or rendering cost changes. Existing project rules and acceptance gates take precedence. No third-party scripts or automatic approvals.

## Impeccable-assisted review routing

For relevant web UI tasks, UI Designer and UX Designer apply DESIGN_GUIDE.md section 8 to scope critique and design refinement; QA Engineer records detector evidence and actual browser checks; Speed Engineer reviews measured rendering costs; Security Engineer reviews any optional external executable before use. Do not require the external tool for backend or native-only tasks. Missing detector evidence is NOT_RUN, never PASS. Preserve section 7 and existing release gates.
