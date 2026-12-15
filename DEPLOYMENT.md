# Deployment and configuration

## Local Python

The Python service can start offline on `127.0.0.1:8000`. Health endpoints work without external dependencies; business routes cannot be used without Salesforce and OIDC configuration. Use the same `public/` bundle by setting `PROMO_APP_FRONTEND_DIR` to its absolute path. The Node.js server is no longer in this repository.

Install Python 3.12 and uv `0.10.12`. From the repository root:

```shell
cd backend
uv sync --locked --python 3.12
uv run --locked uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log
```

From another terminal, check `http://127.0.0.1:8000/healthz`, `/livez`, and `/readyz`. See [health and monitoring](#health-and-monitoring) for semantics. Configure the process environment or `backend/.env` for local work; process values win. See [the environment example](.env.example). Keep Uvicorn's access log disabled to avoid logging raw request paths and query strings.

With Docker Engine and Compose v2 available, run from the repository root:

```shell
docker compose config --quiet
docker compose up --build --wait --wait-timeout 120
curl -fsS http://127.0.0.1:8000/readyz
docker compose down
```

On PowerShell, use `curl.exe`. The [CI workflow](.github/workflows/ci.yml) defines container build, health, UID and migration SQL checks. Docker was unavailable on the development host; these steps still need a runner.

## Production artifact and configuration

1. Build the [non-root image](backend/Dockerfile) from `backend/`, tag it with the release revision, and pin the digest for rollout. Deploy that revision's `public/` bundle with the image. The application's own configuration and mount layout are in [compose.production.yaml](compose.production.yaml). `PROMOTION_IMAGE` names the approved digest and `PROMOTION_ENV_FILE` points to a deployment-managed, access-restricted environment file. Do not reuse the development `.env`.
2. Provide `PROMO_APP_SFCC__SITE__*`, `PROMO_APP_SFCC__READER__*` and `PROMO_APP_IDENTITY__*`; no legacy env aliases or implicit tenant defaults are used. For a read-only rollout omit the SCAPI writer settings. Later set both `PROMO_APP_SFCC__WRITER__*` and `PROMO_APP_MUTATION_JOURNAL=/var/lib/promotion/mutations.sqlite3` if writes are accepted. Keep **one app worker and instance** for mutation traffic, with a durable private volume writable by UID 10001. Back up journal files using a SQLite-consistent backup. Do not mirror writes or mount the same SQLite file across hosts. Conversations are process-local and are lost on restart; configure sticky routing or one worker for consistent follow-ups.
3. Optional Redis is a catalog cache only. Use private TLS, a dedicated ACL user and a freshness policy. Optional Gemini requires a locally approved model and secret. Optional knowledge retrieval requires PostgreSQL with `vector` and explicit embedding settings. No Celery worker or broker is needed: the index is built as a one-off deployment/operations job.
4. For RAG, have a DBA provision `vector` when the migration role cannot create extensions. Supply the migration-role DSN via `PROMO_APP_RAG_DATABASE_URL` and run `docker compose -f compose.production.yaml run --rm backend alembic upgrade head` before starting the API. Use a runtime role with only the required query permissions. Ingest only the approved corpus, using a distinct indexing role with write access and `python -m app.rag.cli knowledge/manifest.json` from `/opt/promotion`. The checked-in manifest is a project-document starter corpus; add approved Salesforce and internal snapshots before assuming broader coverage. Confirm the embedding provider is approved for the data.
5. On the deployment host run `docker compose -f compose.production.yaml config --quiet`, start with `up -d --wait`, and test the application over the actual authenticated origin. Verify approved role mappings, cache policy and upstream scopes before accepting traffic.

### Same-origin gateway

Expose only the TLS gateway publicly. Require its established OIDC session for the UI and same-origin `/api/` paths. Strip inbound identity/forwarding headers and overwrite `Authorization` with the gateway-obtained issuer-signed RS256 access token; Python validates that token and the site's `promotion_sites` claims. Do not send the Salesforce credential or use an ID token in its place. The gateway must enforce CSRF for unsafe cookie-backed requests (including missing origins where applicable), regenerate proxy request IDs, cap unauthenticated traffic, and never cache API responses. Preserve the browser `Origin`; enforce that it matches `PROMO_APP_IDENTITY__BROWSER_ORIGIN`. Disable response buffering for `/api/chat/stream` and `/api/v1/chat/stream`, with an idle timeout longer than the application stream budget. Test that client-provided identity headers cannot be forwarded. Keep health, metrics and any application diagnostics off the public gateway.

## Health and monitoring

- `/livez` and `/healthz` do not call dependencies. `/readyz` runs concurrent, two-second, cached-for-ten-seconds checks of configured dependencies: validated JWKS or its still-usable cache, a single-hit SCAPI read, write OAuth (if enabled, no mutation), and the journal transaction probe. A required failure returns 503; optional Redis, Gemini, knowledge database and write OAuth outages yield HTTP 200 `degraded` with the affected names. A no-dependency local startup stays available.
- Set `PROMO_APP_METRICS_ENABLED=true` and scrape `/metrics` on an internal interface. Set `PROMO_APP_OTLP_TRACE_ENDPOINT` to the complete trusted collector URL (for example `/v1/traces`). Check API error ratios and latency by route, SCAPI results and latency, cache hit/stale/partial ratios, model time/token/cost and retrieval mode/errors. Alert on required readiness failures, degraded optional services, and uncertain write outcomes. See [security](SECURITY.md) for audit ownership and Redis limits.

## Canary, cutover and rollback

Record release digests, the gateway revision, journal backup/owner, staged DB schema, test results and alert routes. Validate read-only sandbox and browser workflows first. Do not enable production writes or switch traffic without explicit authorization. For rollout, canary reads behind the gateway first; continue only after agreed functional, latency and error-budget thresholds pass. For write cutover, pause writes, drain and reconcile any in-flight operations, verify effective write/delete grants and journal durability, and enable exactly one write backend.

For rollback, pause writes again, preserve the current journal and backups, and reconcile `executing`/`unknown` operations against Salesforce before opening another write path. Roll back to the previous Python image and `public/` bundle. The Node.js server source has been removed, so restoring it requires the earlier repository revision rather than a file in this tree. Invalidate the catalog cache and verify a fresh catalog. Do not replay ambiguous writes. Prefer keeping the additive RAG schema in place; only run a downgrade after an approved backup and after acknowledging that it drops retrieval data. Recheck login, all health endpoints, read-only smoke tests, error metrics and browser SSE after the switch.
