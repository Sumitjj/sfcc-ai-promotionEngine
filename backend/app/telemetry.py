"""Per-application metrics and traces with explicitly selected telemetry fields."""

from collections.abc import Iterator
from contextlib import AbstractContextManager, contextmanager, nullcontext
from contextvars import ContextVar
from typing import Final, Literal

from fastapi import FastAPI
from opentelemetry.context import Context
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import (
    BatchSpanProcessor,
    SimpleSpanProcessor,
    SpanExporter,
)
from opentelemetry.trace import INVALID_SPAN, Span, SpanKind, StatusCode
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator
from prometheus_client import (
    CONTENT_TYPE_LATEST,
    CollectorRegistry,
    Counter,
    Histogram,
    generate_latest,
)

type Dependency = Literal["scapi", "gemini", "rag"]
type Outcome = Literal["ok", "error", "cancelled"]

_METHODS: Final = frozenset(
    {"GET", "HEAD", "POST", "PUT", "DELETE", "CONNECT", "OPTIONS", "TRACE", "PATCH"}
)
_LATENCY_BUCKETS: Final = (0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120)
_TRACE_CONTEXT: Final = TraceContextTextMapPropagator()


class _Calls:
    def __init__(self, registry: CollectorRegistry, name: str, labels: tuple[str, ...]) -> None:
        self._count = Counter(f"promo_{name}_total", "Completed calls.", labels, registry=registry)
        self._duration = Histogram(
            f"promo_{name}_duration_seconds",
            "Elapsed seconds, including waits and retries.",
            labels,
            registry=registry,
            buckets=_LATENCY_BUCKETS,
        )

    def observe(self, elapsed: float, *labels: str) -> None:
        self._count.labels(*labels).inc()
        self._duration.labels(*labels).observe(elapsed)


class Telemetry:
    """Owns the registry, logger and SDK provider for one FastAPI application."""

    def __init__(
        self,
        *,
        log_level: str = "INFO",
        otlp_endpoint: str | None = None,
        span_exporter: SpanExporter | None = None,
    ) -> None:
        from app.observability import build_logger

        if otlp_endpoint and span_exporter is not None:
            raise ValueError("Configure only one trace exporter")
        self.logger = build_logger(log_level)
        self.registry = CollectorRegistry()
        self._http = _Calls(self.registry, "http_requests", ("method", "route", "status"))
        self._scapi = _Calls(self.registry, "scapi_calls", ("operation", "outcome"))
        self._model = _Calls(self.registry, "model_calls", ("operation", "outcome"))
        self._rag = _Calls(self.registry, "rag_retrievals", ("mode", "outcome"))
        self._catalog = Counter(
            "promo_catalog_reads_total",
            "Completed catalog reads by cache tier and freshness.",
            ("tier", "result"),
            registry=self.registry,
        )
        self._tokens = Counter(
            "promo_model_tokens_total",
            "Reported token counts by kind; count_tokens measures input size, not billing.",
            ("operation", "kind"),
            registry=self.registry,
        )
        self._cost = Counter(
            "promo_model_estimated_cost_usd_total",
            "Estimated cost in USD where usage and configured tariffs are available.",
            ("operation",),
            registry=self.registry,
        )
        self._rag_results = Histogram(
            "promo_rag_results",
            "Number of results returned after scope checks and deduplication.",
            ("mode",),
            buckets=(0, 1, 3, 5, 8, 12, 20),
            registry=self.registry,
        )
        self._provider = (
            TracerProvider(
                resource=Resource({"service.name": "promotion-agent"}), shutdown_on_exit=False
            )
            if otlp_endpoint or span_exporter is not None
            else None
        )
        if self._provider and otlp_endpoint:
            # The endpoint is the complete, operator-configured OTLP HTTP traces URL.
            exporter = OTLPSpanExporter(endpoint=otlp_endpoint, timeout=2)
            self._provider.add_span_processor(BatchSpanProcessor(exporter, max_queue_size=2048))
        elif self._provider and span_exporter is not None:
            self._provider.add_span_processor(SimpleSpanProcessor(span_exporter))
        self._tracer = self._provider.get_tracer("promotion-agent") if self._provider else None

    def render_metrics(self) -> tuple[bytes, str]:
        """Return Prometheus exposition and its complete Content-Type."""
        return generate_latest(self.registry), CONTENT_TYPE_LATEST

    def shutdown(self) -> None:
        if self._provider:
            self._provider.shutdown()

    def server_span(self, method: str, traceparent: str | None) -> AbstractContextManager[Span]:
        if self._tracer is None:
            return nullcontext(INVALID_SPAN)
        # Do not import caller baggage or tracestate. Only the W3C trace identifier is accepted.
        carrier = {"traceparent": traceparent} if traceparent and len(traceparent) == 55 else {}
        return self._tracer.start_as_current_span(
            method,
            context=_TRACE_CONTEXT.extract(carrier, context=Context()),
            kind=SpanKind.SERVER,
            record_exception=False,
            set_status_on_exception=False,
        )

    def dependency_span(
        self, dependency: Dependency, operation: str
    ) -> AbstractContextManager[Span]:
        if self._tracer is None:
            return nullcontext(INVALID_SPAN)
        return self._tracer.start_as_current_span(
            f"{dependency}.{operation}",
            kind=SpanKind.INTERNAL if dependency == "rag" else SpanKind.CLIENT,
            attributes={"app.dependency": dependency, "app.operation": operation},
            record_exception=False,
            set_status_on_exception=False,
        )

    def observe_request(
        self, method: str, route: str, status: int | None, elapsed: float, *, failed: bool
    ) -> None:
        # Group statuses to keep the route × method series bounded even for unexpected responses.
        code = "aborted" if failed and (status is None or status < 500) else _status_class(status)
        self._http.observe(elapsed, method, route, code)

    def observe_scapi(self, operation: str, outcome: Outcome, elapsed: float) -> None:
        self._scapi.observe(elapsed, operation, outcome)

    def observe_catalog(self, tier: str, result: str) -> None:
        self._catalog.labels(tier, result).inc()

    def observe_model(
        self,
        operation: str,
        outcome: Outcome,
        elapsed: float,
        *,
        tokens: tuple[tuple[str, int | None], ...],
        cost: float | None,
    ) -> None:
        self._model.observe(elapsed, operation, outcome)
        for kind, count in tokens:
            if count is not None:
                self._tokens.labels(operation, kind).inc(count)
        if cost is not None:
            self._cost.labels(operation).inc(cost)

    def observe_retrieval(
        self, mode: str, outcome: Outcome, elapsed: float, results: int | None
    ) -> None:
        self._rag.observe(elapsed, mode, outcome)
        if results is not None:
            self._rag_results.labels(mode).observe(results)


_active: ContextVar[Telemetry | None] = ContextVar("active_promo_telemetry", default=None)


@contextmanager
def telemetry_context(telemetry: Telemetry | None) -> Iterator[None]:
    token = _active.set(telemetry)
    try:
        yield
    finally:
        _active.reset(token)


def current_telemetry(fallback: Telemetry | None) -> Telemetry | None:
    return _active.get() or fallback


def install_telemetry(app: FastAPI, telemetry: Telemetry) -> None:
    """Install request context, API instrumentation, and scoped dependency telemetry."""
    from app.observability import RequestContextMiddleware

    app.state.telemetry = telemetry
    app.add_middleware(RequestContextMiddleware, logger=telemetry.logger, telemetry=telemetry)


def known_method(method: str) -> str:
    return method if method in _METHODS else "_OTHER"


def _status_class(status: int | None) -> str:
    return f"{status // 100}xx" if status is not None and 100 <= status <= 599 else "unknown"


def dependency_span(
    telemetry: Telemetry | None, dependency: Dependency, operation: str
) -> AbstractContextManager[Span]:
    if telemetry is None:
        return nullcontext(INVALID_SPAN)
    return telemetry.dependency_span(dependency, operation)


def finish_dependency(span: Span, outcome: Outcome) -> None:
    span.set_attribute("app.outcome", outcome)
    if outcome == "error":
        span.set_status(StatusCode.ERROR)
