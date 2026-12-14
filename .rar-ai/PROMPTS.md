# RAR AI Project OS — সহজ বাংলা Prompt Library

এই prompt-গুলো ChatGPT, Claude, Gemini, DeepSeek, Codex বা অন্য AI-তে ব্যবহার করতে পারবেন। শুধু OWNER/PROJECT, branch ও task ID নিজের project অনুযায়ী বদলাবেন।

**মনে রাখবেন:** Private GitHub repository-র link দিলেই সব AI access পায় না। AI-এর authenticated GitHub/repository access থাকতে হবে। না থাকলে প্রয়োজনীয় sanitized file দিন এবং Read-only review চান।

## ১. Existing Project প্রথমবার বুঝিয়ে দিতে

~~~~text
আমি coding expert নই। আমার existing project নিরাপদে continue করতে RAR AI Project OS ব্যবহার করতে চাই।

Repository: OWNER/PROJECT
Default branch: main

প্রথমে কোনো file পরিবর্তন করবেন না।
Repository-এর current source, branch, latest commit এবং project instructions যাচাই করুন।
AGENTS.md এবং .rar-ai/ এর project files পড়ুন।

Actual source দেখে project কী করে, কোন technology ব্যবহার করে, কী কী feature আছে,
কী pending এবং কীভাবে test/deploy হয় তা বুঝুন।
PROJECT_BRIEF.md ও PROJECT_STATE.md-তে কী তথ্য নেই তা জানান।

শুধু অপরিহার্য প্রশ্নগুলো একবারে করুন।
আগে আমাকে সহজ বাংলায় setup plan ও ঝুঁকি বুঝিয়ে দিন।
আমার অনুমতি ছাড়া existing code overwrite, delete, migration বা deployment করবেন না।
~~~~

## ২. নতুন Project শুরু করতে

~~~~text
আমি একটি নতুন software project শুরু করতে চাই।

Project name: [নাম]
Project কী করবে: [সাধারণ ভাষায় লিখুন]
কাদের জন্য: [ব্যবহারকারী]
প্রয়োজনীয় feature: [যা যা দরকার]
Preferred technology (জানা থাকলে): [PHP / WordPress / Flutter / Python / অন্য]

RAR AI Project OS অনুসরণ করুন।
প্রথমে সহজ ভাষায় project plan, architecture, required tools,
development phases এবং ঝুঁকি বুঝিয়ে দিন।
PROJECT_BRIEF ও acceptance criteria তৈরি করুন।
শুধু অপরিহার্য প্রশ্নগুলো একবারে করুন।
আমি plan approve না করা পর্যন্ত application code বা production data পরিবর্তন করবেন না।
~~~~

## ৩. নতুন Chat / নতুন AI / অন্য PC থেকে Continue করতে

~~~~text
আমি আগের কাজটি এখান থেকে Continue করতে চাই।

Project repository: OWNER/PROJECT
Task ID: TASK-101
Task branch: ai/101-task-name

RAR AI Project OS-এর নিয়ম অনুসরণ করুন।
AGENTS.md, .rar-ai/PROTOCOL.md, PROJECT_BRIEF.md,
PROJECT_STATE.md, DECISIONS.md এবং সংশ্লিষ্ট task record পড়ুন।

প্রথমে GitHub-এর সর্বশেষ remote branch, commit ও checkpoint verify করুন।
আগের কাজ পুনরায় শুরু থেকে করবেন না।
কী complete হয়েছে, কী pending, কী test হয়েছে এবং পরবর্তী নিরাপদ কাজ কী
সংক্ষেপে আমাকে জানান।

Source বা GitHub access না থাকলে অনুমান করবেন না; শুধু প্রয়োজনীয়
file বা access চাইবেন। পুরোনো chat-কে source of truth ধরবেন না।
আমার অনুমতি ছাড়া destructive change বা production deployment করবেন না।
~~~~

## ৪. PC বন্ধ / AI পরিবর্তনের আগে Handover করতে

~~~~text
আজকের কাজ শেষ করার আগে CHECKPOINT & HANDOVER করুন।

১. আজ কী কী পরিবর্তন করেছেন এবং কোন file পরিবর্তন হয়েছে দেখান।
২. প্রাসঙ্গিক test চালান; যা চালাতে পারেননি NOT RUN লিখুন।
৩. .rar-ai/PROJECT_STATE.md এবং সংশ্লিষ্ট task record update করুন।
৪. অনুমোদিত হলে current task branch-এ changes ও checkpoint commit করুন।
৫. GitHub-এ push করে remote branch/head এবং checkpoint verify করুন।
৬. পরবর্তী AI বা PC-এর জন্য pending কাজ, blocker, risk ও next safe action লিখুন।

Push করতে না পারলে LOCAL ONLY / UNPERSISTED বলুন।
কোনো force push, reset, clean, delete বা production deploy করবেন না।
অন্য PC থেকে Continue করা নিরাপদ কি না স্পষ্ট করে জানান।
~~~~

## ৫. Phone থেকে কাজ করতে

~~~~text
আমি এখন Phone থেকে কাজ করছি।

Project repository: OWNER/PROJECT
Task ID: TASK-101
Task branch: ai/101-task-name

প্রথমে current remote repository ও checkpoint verify করুন।
আপনার GitHub access read-only নাকি write-capable, স্পষ্ট করুন।
Access না থাকলে প্রয়োজনীয় sanitized file-এর তালিকা দিন।
এখন কোনো production change, delete বা deployment করবেন না।
প্রথমে সমস্যাটি বুঝিয়ে ছোট ও নিরাপদ next step দিন।
~~~~

## ৬. AI-কে কোনো command চালানোর আগে বুঝিয়ে বলতে

~~~~text
আমি এই command-এর technical details বুঝতে পারছি না।
প্রথমে command-টি কী করবে, কোন folder/repository-তে কাজ করবে,
কোন file পরিবর্তন করতে পারে এবং ঝুঁকি কী — সহজ বাংলায় বুঝিয়ে দিন।
এখনই execute করবেন না। আগে আমার অনুমতি নিন।
~~~~

## ৭. Chat-only / GitHub access নেই

~~~~text
আমার এই AI session-এ repository-তে direct GitHub access নেই।
আমি যে files/screenshot/source দিয়েছি সেগুলোকে নির্দিষ্ট commit SHA-র snapshot হিসেবে ধরুন।
প্রথমে Read-only analysis করুন; কোনো remote change হয়েছে দাবি করবেন না।
যে exact file বা evidence ছাড়া সিদ্ধান্ত দেওয়া যাবে না, শুধু সেটুকুই চাইবেন।
প্রস্তাবিত code change হলে patch/diff আকারে দিন, এবং কোন base commit-এর জন্য
patch তৈরি তা লিখুন। Authorized PC/repository writer apply ও test করবে।
কোনো secret, .env, customer data বা production database চাইবেন না।
~~~~

## ৮. Prompt পাঠানোর পর AI-কে কী করতে বলবেন?

- প্রথমে repository, branch, task ID ও latest commit যাচাই করতে বলুন।
- AI access না পেলে private link দেখে নিয়েছে এমন দাবি করতে দেবেন না।
- কাজ শুরুর আগে ছোট plan ও affected files জেনে নিন।
- কাজ শেষে actual test result, commit/push status ও checkpoint verification চান।
- একই branch-এ একসঙ্গে একাধিক AI/PC দিয়ে write করবেন না।
- Handover complete না হলে অন্য device-এ uncommitted কাজ পাওয়া যাবে না।

**Shortcut:** একই project/task-এর context ইতিমধ্যে নিশ্চিত থাকলে “Continue from the latest verified checkpoint” বলতে পারেন। নতুন chat বা নতুন AI হলে Repository + Task ID + Branch অবশ্যই দিন।

## ৯. Focused execution

~~~~text
বর্তমান task-এর scope অনুযায়ী সরাসরি কাজ করুন। Safe read, edit ও focused test-এর জন্য বারবার প্রশ্ন করবেন না। Platform approval bypass করবেন না। প্রয়োজনীয় approval একসঙ্গে চান; একই blocker বারবার retry করবেন না। শুধু relevant files পড়ুন। Verified কাজ পুনরাবৃত্তি নয়। শেষে compact checkpoint ও actual result দিন। Production/financial write-এর scope-specific authorization ও safeguards বজায় রাখুন।
~~~~

## ১০. Universal Usage Optimization

~~~~text
Follow RAR AI Project OS and its Usage Optimization Protocol (.rar-ai/USAGE_OPTIMIZATION.md). Work only on the current verified task. Reuse evidence, read relevant files, batch safe operations, avoid repeated approvals, run focused tests, and checkpoint at a safe milestone. Respect platform controls and production authorization. Report verified results or one actionable blocker. No new release unless requested.
~~~~

## ১১. Application Performance & Optimization — Master Prompt

Engineering Framework Domain 16-এর ৩১টি কৌশল নিয়ে standalone prompt। Existing project-এর performance audit ও upgrade-এ ব্যবহার করুন; সব technique বাধ্যতামূলক নয়।

~~~~text
Act as a Senior Software Architect, Full-Stack Engineer, Database Performance Engineer and Production Optimization Specialist.

Follow the current repository instructions and RAR AI Project OS. Deeply analyze, audit, debug and optimize the existing application for speed, smooth navigation, resource efficiency, scalability and user experience. Use the latest verified baseline.

Review the following 31 techniques and implement applicable improvements only:

1. Skeleton Loading Screens — Use layout-stable, accessible skeletons for meaningful loading states; preserve useful existing data during refresh.
2. Modern Image Formats — Serve appropriately sized WebP or AVIF images with compatibility fallbacks and quality checks.
3. API Request Deduplication — Coalesce equivalent in-flight reads by identity and authorization scope; never deduplicate distinct writes incorrectly.
4. Search Debouncing — Debounce search requests, cancel or ignore stale responses, and keep input responsive.
5. Pagination — Use bounded, stable pagination or cursor-based queries for large datasets.
6. CDN Integration — Cache public static assets near users; keep private and tenant-specific responses out of shared caches.
7. Background Job Queues — Move suitable slow work off request paths; use idempotency, bounded retries, monitoring and failure recovery.
8. Fix N+1 Queries — Measure query counts and remove N+1 patterns using appropriate joins, batching or eager loading.
9. Response Compression — Enable Brotli or Gzip for suitable content; avoid unsafe compression of secrets and redundant compression.
10. Redis Caching — Consider Redis only when justified; define keys, tenant isolation, TTL, invalidation and failure behavior.
11. Dependency Optimization — Remove unused dependencies after checking usage, build output, licensing and compatibility.
12. API Timeouts — Set bounded, operation-specific timeouts and cancellation; retry only safe operations with backoff.
13. AI Response Streaming — Stream incremental AI responses where supported; handle cancellation, errors and partial output safely.
14. Optimistic UI Updates — Use only for safe reversible operations with rollback and reconciliation; never present unconfirmed financial postings as confirmed.
15. Lazy Loading — Defer noncritical assets and modules; prioritize above-the-fold and primary interaction resources.
16. Parallel Requests — Parallelize independent operations with bounded concurrency; retain dependency ordering and transaction safety.
17. Database Indexing — Use query plans and realistic data to select indexes; assess write overhead, locking and migration safety.
18. OpenTelemetry — Use appropriate traces, metrics and correlation IDs; redact sensitive information and control sampling overhead.
19. Server Location Optimization — Evaluate app/database proximity alongside user latency, data residency and cost.
20. Server-Side or Build-Time Rendering — Use SSR or static generation only where beneficial and compatible with authentication and freshness.
21. Third-Party Script Optimization — Defer or remove noncritical scripts; preserve consent, security and required functionality.
22. JavaScript Code Splitting — Split by route or module where useful; measure chunk waterfalls and cache behavior.
23. List Virtualization — Virtualize long lists or tables when needed; preserve accessibility, keyboard navigation and export correctness.
24. Selective Database Queries — Fetch required columns and rows only; enforce authorization server-side and preserve business logic.
25. Database Connection Pooling — Use bounded pools suited to hosting and database limits; monitor saturation and transaction behavior.
26. Prevent Unnecessary Re-renders — Profile rendering, state and component updates before introducing memoization or other optimizations.
27. Browser Caching — Use appropriate Cache-Control, validators and versioned assets; avoid stale or cross-user private data.
28. Load Balancing — Scale across instances when justified by measured demand; validate session, health and state consistency.
29. Font Optimization — Limit font families and weights, subset or self-host where licensing allows, and reduce layout shifts.
30. Real User Monitoring (RUM) — Measure real-user latency, Core Web Vitals and errors with privacy-safe collection and bounded overhead.
31. Low-End Device & Network Testing — Test slower devices, constrained CPU, limited bandwidth and unstable networks, including recovery and offline behavior where supported.

Implementation rules:
- Start with the latest verified baseline and a reproducible measurement plan. Identify actual bottlenecks, dependencies, cost, risks and project-specific performance budgets; prioritize by impact and effort.
- Classify each technique as applicable, already effective, proposed, implemented, not applicable or blocked. Do not implement all 31 blindly or add infrastructure merely to satisfy a checklist.
- Preserve features, backward compatibility, authorization, accessibility, data integrity and financial accuracy. Prevent stale caches, race conditions, duplicate transactions, data leakage, memory leaks and data loss.
- Make small, reversible changes; validate each change with focused tests and regression checks. Use representative load, concurrency, data sizes, devices and network conditions; respect production permissions and rate limits.
- No production load test, migration, release, deployment or infrastructure change without required authorization and safeguards. Never claim a performance result without evidence.

Performance validation:
Compare actual before/after results under comparable conditions where applicable: startup and page/module transitions; API latency (p50/p95/p99); database query time/count; TTFB, LCP, INP and CLS; bundle size and network transfer; memory, CPU and hosting resource limits; cache hit ratio; throughput, concurrency and errors/timeouts; infrastructure/API costs. Record environment, sample size, workload, measurement tools, constraints and units. Use NOT RUN / NOT MEASURED for missing evidence; distinguish lab from real-user data.

Final deliverables:
Provide a concise audit with root causes and evidence, prioritized roadmap, applicable implemented changes and affected files, before/after measurements, regression/load test evidence, remaining risks and blockers, deployment/rollback instructions and a verified checkpoint. If implementation is not authorized or access is unavailable, provide a scoped proposal or patch and explicitly identify unexecuted work.

Continue incrementally from existing code; do not rebuild unnecessarily. Do not merely give theoretical recommendations when authorized implementation and validation are possible.
~~~~

## ১২. Production UI/UX & Visual QA — Master Prompt

Read project instructions, latest verified checkpoint, Engineering Framework domains 02, 14 and 16, and DESIGN_GUIDE.md section 6. Inspect existing components and project-specific rules. Identify the project profile, users, primary journeys, before-state and acceptance criteria. Establish a coherent art direction and page grammar; preserve working features, brand, permissions, data and accounting logic. Design interactions with keyboard, focus, navigation, loading/error/empty/offline states and reduced motion. Implement minimal scoped changes. For web interfaces render trusted local synthetic fixtures in real browsers; use the optional visual_qa.py runner or existing project tooling. Inspect screenshots, run appropriate interaction, accessibility, visual regression and performance tests, and fix observed defects. For native apps or backend/data projects use native or domain-specific tests. Record actual evidence, NOT RUN checks, risks, changed files and the next safe action. Do not claim screenshot capture proves usability, regression, accessibility or production readiness. Never auto-install unreviewed external skills or auto-deploy.
