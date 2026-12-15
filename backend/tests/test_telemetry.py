import asyncio
import json
from collections.abc import Iterator, Sequence
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

import httpx
import pytest
from fastapi import FastAPI
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, StatusCode
from pydantic import SecretStr

from app import telemetry as telemetry_module
from app.ai.provider import GeminiProvider, GeminiSettings
from app.config import Settings
from app.integrations.sfcc import registry
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.config import Credentials, Site, TransportPolicy
from app.integrations.sfcc.errors import ScapiError
from app.integrations.sfcc.oauth import AccountManager
from app.main import create_app
from app.rag.memory import MemoryIndex
from app.rag.models import Chunk, Filters, RankedChunk, Source
from app.rag.retrieval import Retriever
from app.telemetry import Telemetry, install_telemetry

pytestmark = pytest.mark.asyncio


async def test_live_otlp_http_and_metrics_endpoint(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    received: list[tuple[str, bytes]] = []

    class Collector(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            received.append((self.path, self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

    with HTTPServer(("127.0.0.1", 0), Collector) as collector:
        thread = Thread(target=collector.serve_forever)
        thread.start()
        try:
            settings = Settings.model_validate(
                {
                    "metrics_enabled": True,
                    "otlp_trace_endpoint": f"http://127.0.0.1:{collector.server_port}/v1/traces",
                }
            )
            app = create_app(settings)
            async with (
                app.router.lifespan_context(app),
                httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app), base_url="http://test"
                ) as client,
            ):
                assert (await client.get("/healthz?private=redact-this")).is_success
                scrape = await client.get("/metrics")
                assert scrape.is_success
                assert scrape.headers["Cache-Control"] == "no-store"
                assert 'route="/healthz",status="2xx"' in scrape.text
        finally:
            collector.shutdown()
            thread.join(timeout=3)
    assert received and all(path == "/v1/traces" for path, _ in received)
    assert all(b"redact-this" not in body for _, body in received)
    traces = [ExportTraceServiceRequest.FromString(body) for _, body in received]
    names = {
        span.name
        for request in traces
        for resource in request.resource_spans
        for scope in resource.scope_spans
        for span in scope.spans
    }
    assert {"GET /healthz", "GET /metrics"} <= names


@pytest.fixture
def observed() -> Iterator[tuple[Telemetry, InMemorySpanExporter]]:
    exporter = InMemorySpanExporter()
    telemetry = Telemetry(span_exporter=exporter)
    try:
        yield telemetry, exporter
    finally:
        telemetry.shutdown()


async def test_requests_only_use_route_templates_and_each_app_owns_its_registry(
    observed: tuple[Telemetry, InMemorySpanExporter],
    capsys: pytest.CaptureFixture[str],
) -> None:
    telemetry, exporter = observed
    app, other_app = FastAPI(), FastAPI()
    install_telemetry(app, telemetry)
    other = Telemetry(log_level="WARNING")
    install_telemetry(other_app, other)

    @app.get("/widgets/{key}")
    @other_app.get("/widgets/{key}")
    async def widget(key: str) -> None:
        if key == "private-error-path":
            raise RuntimeError("private-error-detail")

    trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"
    parent_id = "00f067aa0ba902b7"
    try:
        async with (
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test"
            ) as api,
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=other_app), base_url="http://test"
            ) as separate,
        ):
            response = await api.get(
                "/widgets/private-widget?secret=private-query",
                headers={
                    "X-Request-ID": "correlation-1",
                    "traceparent": f"00-{trace_id}-{parent_id}-01",
                    "tracestate": "secret=private-state",
                    "baggage": "secret=private-baggage",
                },
            )
            assert response.headers["X-Request-ID"] == "correlation-1"
            assert (await api.get("/widgets/private-other")).is_success
            assert (await api.get("/widgets/private-error-path")).status_code == 500
            assert (await api.request("private-method", "/private-not-found")).status_code == 404
            assert (await separate.get("/widgets/private-widget")).is_success
    finally:
        other.shutdown()

    labels = {"method": "GET", "route": "/widgets/{key}", "status": "2xx"}
    assert telemetry.registry.get_sample_value("promo_http_requests_total", labels) == 2
    assert other.registry.get_sample_value("promo_http_requests_total", labels) == 1
    labels["status"] = "5xx"
    assert (
        telemetry.registry.get_sample_value("promo_http_requests_duration_seconds_count", labels)
        == 1
    )

    body, media_type = telemetry.render_metrics()
    assert media_type.startswith("text/plain;")
    assert b'method="_OTHER",route="unmatched",status="4xx"' in body
    assert b"process_" not in body and b"python_info" not in body

    server, _, failure, unmatched = exporter.get_finished_spans()
    assert server.kind is SpanKind.SERVER
    assert server.name == "GET /widgets/{key}"
    assert server.context is not None and server.context.trace_id == int(trace_id, 16)
    assert server.parent is not None and server.parent.span_id == int(parent_id, 16)
    assert not server.context.trace_state
    assert failure.status.status_code is StatusCode.ERROR and not failure.events
    assert unmatched.attributes is not None and "http.route" not in unmatched.attributes

    output = capsys.readouterr().out
    assert "private-" not in body.decode() + output + "".join(
        span.to_json() for span in exporter.get_finished_spans()
    )
    events = [json.loads(line) for line in output.splitlines()]
    assert events[0]["trace_id"] == trace_id
    assert events[0]["request_id"] == "correlation-1"


def _hit(scope: str, digit: str) -> RankedChunk:
    source = Source(
        id=f"private-document-{digit}",
        uri=f"project://private-source/{digit}",
        title="private-title",
        version="1",
        kind="project",
        category="private-category",
        scope=scope,
        approved=True,
    )
    return RankedChunk(
        chunk=Chunk(
            id=digit * 64, digest=digit * 64, source=source, ordinal=0, text="private-text"
        ),
        score=1,
    )


class _CandidateIndex(MemoryIndex):
    async def keyword(
        self, query: str, model: str, filters: Filters, limit: int
    ) -> Sequence[RankedChunk]:
        # Deliberately ignore filters: the retriever must enforce the public/tenant boundary.
        return [_hit("public", "1"), _hit("private-tenant", "2"), _hit("private-other-tenant", "3")]


async def test_dependency_spans_metrics_and_json_keep_only_safe_metadata(
    observed: tuple[Telemetry, InMemorySpanExporter],
    capsys: pytest.CaptureFixture[str],
) -> None:
    telemetry, exporter = observed
    app = FastAPI()
    install_telemetry(app, telemetry)
    site = Site(short_code="mock0001", organization_id="f_ecom_mock_s01", site_id="private-site")
    credentials = Credentials(
        client_id=SecretStr("private-client"), client_secret=SecretStr("private-secret")
    )
    scapi_attempts = 0

    def upstream(request: httpx.Request) -> httpx.Response:
        nonlocal scapi_attempts
        if request.url.host == "account.demandware.com":
            return httpx.Response(200, json={"access_token": "private-token", "expires_in": 300})
        if request.url.host == "mock0001.api.commercecloud.salesforce.com":
            scapi_attempts += 1
            if scapi_attempts == 1:
                return httpx.Response(503, json={"error": "private-scapi-error"})
            return httpx.Response(200, json={"id": "private-promotion", "enabled": False})
        if request.url.path.endswith(":embedContent"):
            return httpx.Response(503, json={"error": "private-upstream-error"})
        assert request.url.path.endswith(":generateContent")
        return httpx.Response(
            200,
            json={
                "candidates": [{"content": {"parts": [{"text": "private-generated"}]}}],
                "usageMetadata": {
                    "promptTokenCount": 1000,
                    "candidatesTokenCount": 200,
                    "thoughtsTokenCount": 50,
                },
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
        scapi = ScapiClient(
            client,
            AccountManager(client, site, credentials),
            site,
            TransportPolicy(max_retry_delay=0.001),
        )
        provider = GeminiProvider(
            client,
            GeminiSettings(
                api_key=SecretStr("private-api-key"),
                model="private-model",
                input_cost_per_1m=0.1,
                output_cost_per_1m=0.2,
            ),
        )
        retriever = Retriever(_CandidateIndex(), provider, "private-embedding-model")

        @app.get("/run")
        async def run() -> list[str]:
            await scapi.execute(registry.GET_PROMOTION, path={"id": "private-promotion"})
            with pytest.raises(ScapiError, match="unknown_operation"):
                await scapi.execute(replace(registry.GET_PROMOTION, id="private-unknown-op"))
            await provider.complete("private-prompt", system="private-system")
            filters = Filters(scope="private-tenant", include_public=True)
            results = await retriever.retrieve("private-question", filters)
            return [hit.chunk.source.scope for hit in results]

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as api:
            response = await api.get(
                "/run", headers={"X-Request-ID": "correlation-2", "Authorization": "private-header"}
            )
            assert response.json() == ["public", "private-tenant"]

    assert scapi_attempts == 2
    spans = {span.name: span for span in exporter.get_finished_spans()}
    server, rag = spans["GET /run"], spans["rag.retrieve"]
    assert spans["scapi.getPromotion"].kind is SpanKind.CLIENT
    assert spans["scapi.getPromotion"].parent == server.context
    assert spans["scapi.unknown"].status.status_code is StatusCode.ERROR
    assert spans["gemini.complete"].parent == server.context
    assert spans["gemini.embed"].parent == rag.context
    assert spans["gemini.embed"].status.status_code is StatusCode.ERROR
    assert rag.parent == server.context
    assert rag.attributes is not None and rag.attributes["app.rag.results"] == 2
    assert all(not span.events for span in spans.values())

    sample = telemetry.registry.get_sample_value
    assert sample("promo_scapi_calls_total", {"operation": "getPromotion", "outcome": "ok"}) == 1
    assert sample("promo_scapi_calls_total", {"operation": "unknown", "outcome": "error"}) == 1
    assert sample("promo_model_calls_total", {"operation": "embed", "outcome": "error"}) == 1
    assert sample("promo_model_tokens_total", {"operation": "complete", "kind": "thought"}) == 50
    assert sample(
        "promo_model_estimated_cost_usd_total", {"operation": "complete"}
    ) == pytest.approx(0.00015)
    assert sample("promo_rag_retrievals_total", {"mode": "keyword_degraded", "outcome": "ok"}) == 1
    assert sample("promo_rag_results_sum", {"mode": "keyword_degraded"}) == 2

    body, _ = telemetry.render_metrics()
    output = capsys.readouterr().out
    emitted = body.decode() + output + "".join(span.to_json() for span in spans.values())
    assert not any(secret in emitted for secret in ("private-", "mock0001", "f_ecom_mock_s01"))
    events = [json.loads(line) for line in output.splitlines()]
    assert {event["event"] for event in events} == {
        "request_completed",
        "scapi_request",
        "gemini_call",
        "rag_retrieval",
    }
    assert {event["request_id"] for event in events} == {"correlation-2"}
    assert len({event["trace_id"] for event in events}) == 1
    assert len({event["span_id"] for event in events}) == 6


async def test_cancelled_dependency_counts_once_without_logging_input(
    observed: tuple[Telemetry, InMemorySpanExporter],
    capsys: pytest.CaptureFixture[str],
) -> None:
    telemetry, exporter = observed
    entered = asyncio.Event()

    async def upstream(_: httpx.Request) -> httpx.Response:
        entered.set()
        await asyncio.Future[httpx.Response]()
        raise AssertionError("Expected cancellation")

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
        provider = GeminiProvider(
            client, GeminiSettings(api_key=SecretStr("private-key")), telemetry=telemetry
        )
        async with asyncio.timeout(5):
            task = asyncio.create_task(provider.complete("private-prompt", system=""))
            await entered.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    assert (
        telemetry.registry.get_sample_value(
            "promo_model_calls_total", {"operation": "complete", "outcome": "cancelled"}
        )
        == 1
    )
    (span,) = exporter.get_finished_spans()
    assert span.attributes is not None and span.attributes["app.outcome"] == "cancelled"
    event = json.loads(capsys.readouterr().out)
    assert event["outcome"] == "cancelled" and "request_id" not in event


async def test_otlp_export_is_opt_in_and_shuts_down(monkeypatch: pytest.MonkeyPatch) -> None:
    class Exporter(InMemorySpanExporter):
        closed = False

        def shutdown(self) -> None:
            self.closed = True
            super().shutdown()

    exporter = Exporter()
    endpoint = "https://collector.example/v1/traces"
    configs: list[tuple[str, float]] = []

    def create_exporter(*, endpoint: str, timeout: float) -> Exporter:
        configs.append((endpoint, timeout))
        return exporter

    monkeypatch.setattr(telemetry_module, "OTLPSpanExporter", create_exporter)
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "https://unconfigured.example")
    Telemetry().shutdown()
    assert not configs

    telemetry = Telemetry(otlp_endpoint=endpoint)
    with telemetry.server_span("GET", None):
        pass
    telemetry.shutdown()

    assert configs == [(endpoint, 2)]
    assert exporter.closed
    assert len(exporter.get_finished_spans()) == 1
