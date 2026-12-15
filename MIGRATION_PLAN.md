# Migration plan and approval gates

## Phase 0 conclusion

Proceed with a side-by-side Python modular monolith, preserving the existing static UI and `/api` JSON/SSE path. Keep two independent backlogs: **compatibility/parity** for behavior already present, and **capability expansion** for campaign/coupon/assignment management, rule and compatibility workflows, broader natural-language queries, and RAG. Do not equate prompt examples, mocked successes, published schemas and tenant acceptance.

### Phase ledger

- **Created:** This plan, [architecture](ARCHITECTURE.md), [API mapping](API_MAPPING.md), [SFCC integration](SFCC_INTEGRATION.md), [AI architecture](AI_ARCHITECTURE.md), [RAG architecture](RAG_ARCHITECTURE.md), [security](SECURITY.md), [testing strategy](TESTING_STRATEGY.md), [deployment](DEPLOYMENT.md), and [changelog](CHANGELOG.md). These are the only repository deliverables for Phase 0.
- **Modified / removed / deprecated:** None. No API, configuration, source code, dependency or lockfile changes. The Node application, frontend and both pre-existing edits to the prompts are retained. The normal baseline build emitted only ignored output.
- **Test evidence:** Existing TypeScript typecheck and build passed; 12 offline intent checks passed; an ad hoc local, mocked smoke exercised all 12 app routes and five static paths. No new test files or live integration assertions. [Baseline and acceptance strategy](TESTING_STRATEGY.md).
- **Outstanding:** No working Postman collection in the workspace; no approved tenant fixtures, sandbox entitlement/availability verification, identity integration, data migration ownership policy, coverage or performance baseline. These do not prevent an isolated Phase 1. They gate the specific adapters, rollout and production acceptance that depend on them.

## Phase 1 delivery

- **Created:** `backend/pyproject.toml`, `backend/uv.lock`, `backend/app/{__init__,config,errors,main,observability}.py`, `backend/tests/{test_app,test_config}.py`, `backend/Dockerfile`, `backend/.dockerignore`, `compose.yaml`, `.github/workflows/ci.yml`, and `.pre-commit-config.yaml`.
- **Modified:** `.env.example` documents the optional `PROMO_APP_` environment settings; `.gitignore` excludes local Python artifacts. Updated deployment, test strategy, migration ledger and changelog.
- **Retained / deprecated / removed:** Node, its lockfile and entry point, both prompts, and all current browser assets and contracts were retained byte-for-byte. No feature or file was deprecated or removed.
- **Architecture and dependencies:** An isolated Python 3.12 FastAPI app factory owns settings, a lifespan-scoped HTTPX client, sanitized errors and Structlog request correlation. uv pins dependencies in a hash-backed lock. Uvicorn and Pydantic Settings supply the runtime. Pytest/asyncio/cov, Ruff, Mypy, Bandit, `pip-audit` and pre-commit provide quality tooling. The app-only container and CI jobs introduce no new service dependency.
- **API and configuration:** Python adds `GET /healthz`, `/livez`, and `/readyz` on port 8000, with local-only readiness semantics; it does not replace or expose the legacy business APIs. `PROMO_APP_ENVIRONMENT` and `PROMO_APP_LOG_LEVEL` configure Python independently; no existing Node configuration changed.
- **Test evidence:** 12 Python tests passed with 96% combined statement/branch coverage for the foundation. The locked production-only Uvicorn smoke checked startup, all three health endpoints, request IDs, log sanitization and safe 404 behavior. Ruff, Mypy, Bandit, `pip-audit` and both pre-commit hooks passed. Node typecheck, build and all 12 offline intent checks passed again. See [testing strategy](TESTING_STRATEGY.md).
- **Known limitations and outstanding verification:** Docker Engine and WSL were absent on the development host. Workflow/Compose YAML structure was checked, but the Compose image build and network health check are still pending on the configured CI job or a Docker host. No provider, Salesforce, database, cache, proxy, UI parity or production-readiness claim is made by this phase.
- **Next-phase dependencies:** Review Phase 1 before starting Phase 2. Capture versioned official SCAPI contract excerpts, redacted Postman/sandbox fixtures where available, and approved tenant/scope access for tenant-specific assertions; isolated mocked adapter work does not require credentials.

## Principal risks and decisions

| Risk | Decision / dependency |
| --- | --- |
| PUT conflates create/update, and optional write fields differ between legacy code, documentation/examples and runtime | Separate commands behind one legacy adapter. Capture sanitized Postman/sandbox evidence; validate class/rule reset, tags, localized fields, partial writes and empty/uncertain responses. If a field is unsupported, report it explicitly. |
| Discount, compatibility and assignment contracts can vary by tenant; installed scope does not prove availability | Use a per-tenant capability decision and distinguish absent, unavailable, forbidden and missing promotion. Treat site-archive/Business Manager fallbacks as separately validated workflows. |
| Enabled vs scheduled vs qualified; absent field vs false; stale/incomplete catalog counts | Use source, field presence and completeness in the plan/result; cap stale use, never claim live state from RAG, and preserve the UI's site count versus result count distinction. |
| Legacy auth assumptions, raw traces, client confirmations, and old sessions | Preserve API consumers where safe, implement actor/tenant scoping and server-owned confirmations before enabling writes; keep authenticated JSON diagnostics and sanitize render paths. Decide import only with ownership and retention evidence. |
| Frontend timing and partial failures | Fixture-check JSON and SSE shape/order, static assets and tab-level failures. Use bounded full-list behavior while the existing grid needs it; negotiate pagination incrementally. |
| Scope and infrastructure | Do not make Phase 1 depend on a database, model, task queue or pgvector. Add each only when a phase exercises it and its failure mode is tested. |

## Phases, effort and exit criteria

Estimates are engineering days for one experienced engineer, include phase-local tests/docs, and exclude sandbox/identity approvals, access delays and business UAT scheduling. P2–P7 are a planning range, not a calendar commitment; optional capabilities depend on contract evidence and agreed scope.

| Phase | Complexity / estimate | Scope and exit gate | Dependencies |
| --- | --- | --- | --- |
| 0 — Assessment | Medium; 1–3 days (planning estimate; assessment delivered) | Document repository, capabilities vs gaps, official contracts and baseline; leave implementation intact. | Working tree, published/bundled docs and offline Node tooling. |
| 1 — Python foundation | Medium; 3–5 days | Isolated FastAPI app, lifecycle/DI, settings, structured error/logging, health endpoints, Docker/Compose and CI quality gates. Preserve Node boot; tests need no live services. | Phase 0 approval, Python ≥3.12, local/CI runner and lock workflow. |
| 2 — SFCC ports/adapters | High; 6–10 days | OAuth and scope/expiry tests; reusable HTTPX transport; test promotion/campaign/coupon/assignment/rule/compatibility contracts, mocks first. Classify availability and payload ambiguities with sandbox evidence where possible. | P1; pinned official contract excerpts; approved nonprod tenant/scopes and redacted Postman/fixtures for tenant-dependent assertions. |
| 3 — Services and Explorer parity | High; 7–12 days | Promotion management, filters, scoped caching/enrichment, legacy aliases; supported campaign/coupon/assignment/rule services. Split new operations from parity; writes fail closed until auth and confirmations are verified. Match Explorer with mock fixtures and approved sandbox flows. | P2, identity design/test principal, write policy, frontend fixtures. |
| 4 — AI/NLP | High; 8–14 days | Direct vs agent workflow, typed planner and registry, follow-ups, deterministic validated filters, server-held confirmations, provider abstraction and safe outputs. Freeze existing intent results and evaluate harder new examples separately. | P3 validated read/write services, approved AI model and de-identified fixture dataset/site metadata. |
| 5 — RAG | Medium–high; 6–10 days | Approved ingestion, metadata, dedupe, embedding/hybrid ranking, citations, context budget, reproducible evaluation against keyword baseline. | P4 provider interface and clear live/document boundary; approved corpus/retention, PostgreSQL and pgvector if persistence is needed. |
| 6 — Hardening | High; 7–12 days | Security regression, telemetry/health, measured cache and load tests, dependency scans, quality thresholds, automation and conditional ingestion jobs. | P2–P5 fixtures, staging loads and monitoring configuration; Redis/Celery only where exercised. |
| 7 — Acceptance/cutover | Medium–high; 4–8 days | Contract and browser parity; verify supported Salesforce operations, AI/RAG, performance, security and rollback. Canary, business sign-off, then retire Node only when accepted. | P6 gates; authorized releases, sandbox/UAT evidence, rollback drill and stakeholder acceptance. |

P1–P7 estimate: **41–71 engineering days**, with access and acceptance external to the estimate. Review outcomes after each phase before starting the next. Record files, decisions/dependencies, API/config changes, test cases/results, limitations and next dependencies in this ledger/changelog for each phase.

## Proposed Python dependency list

| Introduce | Packages / tooling | Purpose and boundary |
| --- | --- | --- |
| P1 | Python `>=3.12` within a tested support range; FastAPI, Uvicorn, Pydantic v2, `pydantic-settings`, HTTPX, standard-library `asyncio`, Structlog | Smallest stack for typed compatibility APIs, shared async clients and JSON logs. |
| P1 dev/CI | Pytest, `pytest-asyncio`, `pytest-cov`, Ruff, Mypy, Bandit, `pip-audit`, pre-commit; Docker/Compose, GitHub Actions if there is no existing CI to reuse | CI and local repeatability. Phase 1 selects tested bounded versions and a single reproducible lock (`pyproject.toml` plus `uv.lock` recommended as a build tool, not a runtime dependency). |
| P3/P5 as needed | SQLAlchemy 2.x, Alembic, `psycopg` 3 with async support, PostgreSQL; `redis` with `redis.asyncio`, Redis | Durable owned state or approved retrieval metadata; bounded disposable cache/shared state. No authoritative local promotion table. |
| P4 | `google-genai` behind provider ports, plus provider or bounded fallback token counting | Retain working Gemini features without binding domain code to an SDK. |
| P5 if persistent vectors required | PostgreSQL `vector` extension and Python `pgvector` adapter | Hybrid retrieval in the existing SQL store; don't add a second database. |
| P6 | `prometheus-client`, OpenTelemetry API/SDK and selected ASGI/HTTPX instrumentation/exporter; `sentry-sdk` if configured; Celery and a Redis broker only for justified jobs | Instrument the implemented paths; workers only when ingestion or scheduled workloads need durable background execution. |

The side-by-side foundation was approved for Phase 1. Phase 2 and later work remain separate approval gates. Salesforce access/fixtures, identity choice, and archive alternatives should be resolved before the respective gates.
