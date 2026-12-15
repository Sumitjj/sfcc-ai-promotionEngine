import asyncio
import logging
import re
from contextlib import nullcontext
from time import perf_counter
from typing import Final, cast
from uuid import uuid4

import structlog
from opentelemetry.trace import INVALID_SPAN, StatusCode, get_current_span
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from structlog.contextvars import bound_contextvars, merge_contextvars
from structlog.typing import EventDict, FilteringBoundLogger

from app.errors import error_response
from app.telemetry import Telemetry, known_method, telemetry_context

REQUEST_ID_HEADER: Final = "X-Request-ID"
_REQUEST_ID = re.compile(r"[A-Za-z0-9._-]{1,64}")


def _trace_context(_logger: object, _method: str, event: EventDict) -> EventDict:
    context = get_current_span().get_span_context()
    if context.is_valid:
        event["trace_id"] = f"{context.trace_id:032x}"
        event["span_id"] = f"{context.span_id:016x}"
    return event


def build_logger(level: str) -> FilteringBoundLogger:
    return cast(
        FilteringBoundLogger,
        structlog.wrap_logger(
            structlog.PrintLogger(),
            wrapper_class=structlog.make_filtering_bound_logger(
                logging.getLevelNamesMapping()[level]
            ),
            processors=[
                merge_contextvars,
                _trace_context,
                structlog.processors.add_log_level,
                structlog.processors.TimeStamper(fmt="iso", utc=True),
                structlog.processors.JSONRenderer(),
            ],
        ),
    )


class RequestContextMiddleware:
    def __init__(
        self, app: ASGIApp, logger: FilteringBoundLogger, telemetry: Telemetry | None = None
    ) -> None:
        self.app = app
        self.logger = logger
        self.telemetry = telemetry

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        incoming = headers.getlist(REQUEST_ID_HEADER)
        request_id = (
            incoming[0]
            if len(incoming) == 1 and _REQUEST_ID.fullmatch(incoming[0])
            else uuid4().hex
        )
        scope.setdefault("state", {})["request_id"] = request_id
        started = perf_counter()
        status: int | None = None
        failed = False
        method = known_method(scope["method"])
        parents = headers.getlist("traceparent")
        traceparent = parents[0] if len(parents) == 1 else None
        trace = (
            self.telemetry.server_span(method, traceparent)
            if self.telemetry is not None
            else nullcontext(INVALID_SPAN)
        )

        async def send_with_context(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                MutableHeaders(scope=message)[REQUEST_ID_HEADER] = request_id
            await send(message)

        with (
            telemetry_context(self.telemetry),
            trace as span,
            bound_contextvars(request_id=request_id),
        ):
            try:
                await self.app(scope, receive, send_with_context)
            except asyncio.CancelledError:
                failed = True
                raise
            except Exception:
                failed = True
                # Do not log exception messages, bodies, headers or query strings.
                self.logger.error("request_failed")
                if status is not None:
                    # The response is committed; abort without exposing the original error.
                    raise RuntimeError("Response stream failed") from None
                await error_response(500, "internal_error", "Internal server error", request_id)(
                    scope, receive, send_with_context
                )
            finally:
                elapsed = perf_counter() - started
                route = getattr(scope.get("route"), "path", "unmatched")
                if self.telemetry is not None:
                    self.telemetry.observe_request(method, route, status, elapsed, failed=failed)
                    span.update_name(f"{method} {route}")
                    span.set_attribute("http.request.method", method)
                    if route != "unmatched":
                        span.set_attribute("http.route", route)
                    if status is not None:
                        span.set_attribute("http.response.status_code", status)
                    if failed or (status is not None and status >= 500):
                        span.set_status(StatusCode.ERROR)
                self.logger.info(
                    "request_completed",
                    route=route,
                    status=status,
                    duration_ms=round(elapsed * 1000, 2),
                )
