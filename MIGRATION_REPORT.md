# SFCC Python migration acceptance report

The Python implementation has passed the local migration gates. It is a candidate for an authenticated, read-only sandbox rollout, not a production replacement sign-off. The Node application, original prompts, and frontend remain available. No live Salesforce or Gemini requests were used for this report, and no production traffic was changed.

## What migrated

- **SFCC foundation:** Asynchronous Account Manager OAuth with in-memory per-scope caching and single-flight renewal; pooled SCAPI transport, finite deadlines, replay-safe retry and pagination; typed adapters and capability registry. [Published contract and sandbox gaps](SFCC_INTEGRATION.md).
- **API and promotion operations:** All 12 legacy paths and their `/api/v1` equivalents are implemented. Catalog totals, filtering, partial results, details, discount rules, campaign assignments, and coupon detail reads are covered by regression tests. Promotion create, update and delete use distinct verified-contract adapters and a durable server-confirmation journal. [Route-by-route compatibility](API_MAPPING.md).
- **Chat and query planning:** JSON and SSE routes, bounded typed query planning, metadata-driven field/operator checks, tested Gemini structured output, scoped conversations, and deterministic replies where supported. Chat does not execute writes; CRUD runs through the promotion editor. Conversation state is not migrated from anonymous Node disk files. [AI architecture](AI_ARCHITECTURE.md).
- **Knowledge:** Approved project sources, incremental indexing, keyword/hybrid retrieval, evidence-only answers and citations, with PostgreSQL/pgvector persistence and a distinct live-data boundary. [Evaluation and corpus limits](RAG_ARCHITECTURE.md).
- **Operations:** Server-owned OIDC grants and tenant routing, request limits, scoped caching, readiness and optional metrics/traces; non-root image, a deployment configuration, and a rollback runbook. [Security](SECURITY.md) and [deployment](DEPLOYMENT.md).

## API and security acceptance

- Node 24 typecheck and build passed. Its fixture replay exercised every legacy endpoint and five static paths. Python separately tested the same route surface, including SSE event sequencing and disconnect over HTTP. In the [local browser smoke](tests/browser_read_smoke.md), the existing UI showed catalog totals, custom attributes, a partial detail error, streamed results and cleared history. The smoke found and verified a fix for the natural “how many … are there?” wording. Frontend confirmation tests separately verified that cancelling a preview submits no write and confirmed delete carries the typed target and preview token.
- Intentional differences: callers must authenticate; client-supplied Salesforce credentials, tenant overrides, and pending confirmation are ignored. Application data is not cacheable by the browser or a shared proxy. The editor previews changes before submitting; unknown write outcomes are locked for reconciliation. Unsupported legacy fields return explicit errors; transport details are safely filtered.
- The final Python gate passed **249 tests at 90% combined statement/branch coverage**. Two tests require isolated Redis and PostgreSQL/pgvector services and were skipped. Covered locally: JWT validity and site/RBAC checks, cross-origin rejection, body and rate limits, confirmation replay and uncertain writes, secret handling, partial failures, and dependency outages. The local OTLP HTTP collector received and decoded spans; the Prometheus endpoint exposed sanitized metrics. Ruff, strict Mypy, Bandit, hashed Python dependency audit and Node production-dependency audit passed. No actual gateway or deployment was certified.
- Salesforce contract review verified published operation shapes and scopes, including `sfcc.promotions.rw` for supported promotion writes. Exact tenant capabilities, custom-field writability, campaign and coupon semantics, and rule/compatibility availability remain sandbox gates. Standalone campaign, assignment, coupon, rule and compatibility mutations are not exposed through legacy routes. AI-driven mutation entry in legacy chat has no completed parity claim; Python sends users to the editor.

## AI and retrieval evidence

The original Node heuristic and the Python heuristic each matched **7/7** shared, real-project intent/filter projections and used zero model tokens. The existing Node intent suite separately passed **12/12** offline checks. The Python suite exercised provider output validation and grounded planning with mocked Gemini responses, including campaign and coupon lookups with missing evidence, promotion comparisons, and structured discount-rule queries. These tests do not measure live intent accuracy, entity accuracy, generative hallucination rates, model cost, or improvement over Node with Gemini enabled.

The six-case local RAG replay includes four answerable questions, one insufficient-evidence case, and one live-data refusal. Both retrieval modes had **precision@3 0.333, recall@3 1.0, MRR@3 1.0**, relevance 0.833, and citation accuracy, answer correctness and extractive faithfulness of 1.0. Retrieval p95 in the final replay was 0.089 ms keyword and 0.448 ms hybrid. There is no measured hybrid quality advantage. This is a small fixture with a deterministic embedder and in-memory index, not a benchmark of pgvector, live embeddings, or the organization's document corpus.

## Performance acceptance

[Raw benchmark evidence and method](benchmarks/README.md) cover 11,520 timed HTTP requests on Node 24.24.0 and Python 3.12.10, on the same host and 120-promotion fixture. There were no timed errors. At concurrency 16:

- Warm catalog: Python **21.74 ms p95**, 24.22 ms p99, 871 req/s; Node **7.55 ms p95**, 9.15 ms p99, 3,015 req/s. Mean batch latency was 18.16 ms versus 5.11 ms; sampled peak RSS was 112.5 MiB versus 149.9 MiB. Both used the cache on every warmed request and made no upstream calls.
- Detail without catalog: Python **19.77 ms p95**, 20.91 ms p99, 894 req/s; Node **10.21 ms p95**, 12.40 ms p99, 2,606 req/s. Mean batch latency was 17.76 ms versus 5.82 ms; sampled peak RSS was 112.4 MiB versus 141.2 MiB. Both made one mocked upstream detail request per timed read.

Python was slower and used less resident memory in this run. Authentication and real upstream calls were not timed. No production throughput or latency acceptance is implied. Profile warm response assembly/serialization under representative catalog sizes, and repeat with real gateway and sandbox latency before setting capacity targets. Tracing is not activated when no exporter is configured.

## Open production gates

1. **Salesforce:** Obtain approved nonproduction tenant/site, read credentials and permitted fixtures. Verify the published contract against that site; resolve scope, metadata and workflow discrepancies. Test writes only under separate authorization and against reserved synthetic targets.
2. **Identity and browser:** Configure the organization's TLS/OIDC gateway and site grants. Run browser UAT through that origin with real identity role transitions, auth failure cases, SSE proxy behavior, and reviewed confirmation flows. Agree which legacy chat workflows must be available before rollout.
3. **Runtime:** Run hosted CI and build/smoke the production container on a Docker host. Execute the Redis and pgvector tests with isolated services (`PROMO_APP_TEST_REDIS_URL` and `PROMO_APP_RAG_TEST_DATABASE_URL`); they were skipped locally. Test backup/restore, journal persistence, collector export/alerts, the controlled load profile, and rollback on the deployed stack.
4. **Models and knowledge:** Approve the Gemini generation and embedding models, model costs, and permitted corpus. Execute live Node/Python golden replay and pgvector ranking against the reviewed corpus; decide acceptance thresholds for quality and runtime before enabling the model paths.
5. **Cutover:** Obtain explicit production authorization after these gates pass. Compare read-only canary results and operational metrics before moving any write traffic. Never mirror or automatically replay writes.

## Rollback and Node retirement

Pause promotions writes, drain in-flight requests, reconcile every `executing` or `unknown` row against Salesforce, and preserve the journal. Roll back to the previous Python release and browser bundle, then invalidate affected caches and confirm fresh reads and healthy SSE. The Node.js server, its prompts, and its package manifest have been removed from this tree; recovering that server requires the earlier repository revision. Retain the additive RAG schema on routine traffic rollback; downgrade only with an approved backup and explicit acceptance of data loss. Follow the [deployment runbook](DEPLOYMENT.md).

The browser assets in `public/` remain the application UI. See the [execution tracker](MIGRATION_EXECUTION_TRACKER.md) for phase evidence.
