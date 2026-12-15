# Changelog

## Unreleased — Phase 1

- Added an isolated, locked Python 3.12 FastAPI foundation with validated settings, a lifecycle-managed HTTP client, health probes, request IDs, and sanitized responses and JSON logs.
- Added a non-root app-only Docker image, local Compose service, Python and Node CI checks, and pre-commit hooks. The Node app, frontend, prompts, and promotion/chat APIs are unchanged.
- Passed 12 Python tests at 96% foundation coverage, Python style/type/security gates, the local production-only Uvicorn smoke, and the retained Node build/typecheck/intent checks. The Compose smoke is configured in CI and was not run locally because Docker Engine was unavailable.

## Unreleased — Phase 0

- Documented the Node architecture, frontend/API contracts, feature and dependency inventory, and phased Python migration with exit criteria.
- Compared SCAPI source behavior with the published Admin API contracts; flagged optional write fields, search predicates, and tenant-dependent rule and compatibility endpoints for validation.
- Established a local Node baseline: typecheck/build passed, 12 intent checks passed, and all 12 app routes plus five static paths exercised with mocked Salesforce.
- Documentation only. Node, static frontend, prompts, API behavior, dependency lockfile and deployment configuration were retained. No Python implementation or live Salesforce calls.
