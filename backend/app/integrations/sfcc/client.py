import asyncio
import random
from collections.abc import Mapping
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from string import Formatter
from time import monotonic
from typing import cast
from urllib.parse import quote

import httpx
import structlog
from pydantic import BaseModel, ValidationError

from app.integrations.sfcc import registry as r
from app.integrations.sfcc import wire as w
from app.integrations.sfcc.config import Site, TransportPolicy
from app.integrations.sfcc.errors import ScapiError
from app.integrations.sfcc.oauth import AccountManager
from app.telemetry import Outcome, Telemetry, current_telemetry, dependency_span, finish_dependency

_LOG = structlog.get_logger(__name__)
_RETRYABLE = frozenset({429, 500, 502, 503, 504})
_STATUS_CODES = {
    400: "invalid_request",
    401: "unauthenticated",
    403: "forbidden",
    404: "not_found",
    409: "conflict",
    429: "rate_limited",
}


def _retry_after(header: str | None) -> float | None:
    if header is None:
        return None
    try:
        if header.isascii() and header.isdecimal():
            return float(header)
        when = parsedate_to_datetime(header)
        if when.tzinfo is None:
            when = when.replace(tzinfo=UTC)
        return max(0, (when - datetime.now(UTC)).total_seconds())
    except (ValueError, OverflowError):
        return None


class ScapiClient:
    def __init__(
        self,
        http: httpx.AsyncClient,
        oauth: AccountManager,
        site: Site,
        policy: TransportPolicy,
        *,
        telemetry: Telemetry | None = None,
    ) -> None:
        self._http = http
        self._oauth = oauth
        self.site = site
        self._policy = policy
        self._slots = asyncio.Semaphore(policy.concurrency)
        self._telemetry = telemetry

    def _url(self, op: r.Operation[BaseModel | None], path: Mapping[str, str]) -> str:
        keys = {key for _, key, _, _ in Formatter().parse(op.path) if key}
        if set(path) != keys - {"organizationId"} or any(
            not value
            or value in {".", ".."}
            or len(value) > 256
            or any(ord(char) < 32 or ord(char) == 127 for char in value)
            for value in path.values()
        ):
            raise ScapiError("invalid_path", op.id)
        return self.site.origin + op.path.format(
            organizationId=self.site.organization_id,
            **{key: quote(value, safe="") for key, value in path.items()},
        )

    async def execute[T: BaseModel | None](
        self,
        op: r.Operation[T],
        *,
        path: Mapping[str, str] | None = None,
        body: w.WireInput | None = None,
        page: w.OffsetQuery | None = None,
        request_id: str | None = None,
    ) -> T:
        known = r.OPERATIONS.get(op.id) is op
        operation = op.id if known else "unknown"
        telemetry = current_telemetry(self._telemetry)
        logger = telemetry.logger if telemetry else _LOG
        started = monotonic()
        outcome: Outcome = "ok"
        status: int | None = None
        with dependency_span(telemetry, "scapi", operation) as span:
            try:
                if not known:
                    raise ScapiError("unknown_operation", "scapi")
                result, status = await self._execute(op, path, body, page, request_id)
                return result
            except ScapiError as error:
                outcome, status = "error", error.status
                raise
            except asyncio.CancelledError:
                outcome = "cancelled"
                raise
            except Exception:
                outcome = "error"
                raise
            finally:
                elapsed = monotonic() - started
                if telemetry is not None:
                    telemetry.observe_scapi(operation, outcome, elapsed)
                    finish_dependency(span, outcome)
                    if status is not None:
                        span.set_attribute("http.response.status_code", status)
                logger.info(
                    "scapi_request",
                    operation=operation,
                    outcome=outcome,
                    status=status,
                    duration_ms=round(elapsed * 1000),
                )

    async def _execute[T: BaseModel | None](
        self,
        op: r.Operation[T],
        path: Mapping[str, str] | None,
        body: w.WireInput | None,
        page: w.OffsetQuery | None,
        request_id: str | None,
    ) -> tuple[T, int]:
        # Passing the DTO type exactly prevents a create payload being passed to PATCH.
        if (type(body) if body is not None else None) is not op.request:
            raise ScapiError("invalid_payload_type", op.id)
        if page is not None and op.pagination != "query":
            raise ScapiError("unsupported_pagination", op.id)
        if isinstance(body, w.Search) and op.id == r.PROMOTIONS_SEARCH.id:
            self._validate_promotion_search(op.id, body)
        route = path or {}
        if isinstance(body, w.CouponWrite) and route.get("couponId") != body.couponId:
            raise ScapiError("invalid_payload_identity", op.id)
        url = self._url(op, route)
        params: dict[str, str | int] = {"siteId": self.site.site_id} if op.site else {}
        if page is not None:
            params.update(limit=page.limit, offset=page.offset)
        headers = {"Accept": "application/json"}
        if (
            request_id
            and len(request_id) <= 128
            and request_id.isascii()
            and all(c.isalnum() or c in "-_." for c in request_id)
        ):
            headers["correlation-id"] = request_id
        dispatched = False
        try:
            async with asyncio.timeout(self._policy.total_timeout), self._slots:
                token = await self._oauth.token(op.scope)
                renewed = False
                attempt = 0
                while True:
                    headers["Authorization"] = f"Bearer {token.value.get_secret_value()}"
                    try:
                        dispatched = True
                        response = await self._http.request(
                            op.method,
                            url,
                            params=params,
                            headers=headers,
                            json=body.model_dump(mode="json", exclude_none=True) if body else None,
                            follow_redirects=False,
                        )
                    except httpx.RequestError as exc:
                        code = (
                            "timeout" if isinstance(exc, httpx.TimeoutException) else "unavailable"
                        )
                        if not op.replay_safe or attempt + 1 >= self._policy.attempts:
                            raise ScapiError(code, op.id, uncertain=not op.replay_safe) from None
                        await self._backoff(attempt)
                        attempt += 1
                        continue
                    status = response.status_code
                    if status in op.success:
                        return self._decode(op, response, route), status
                    if status == 401 and op.replay_safe and not renewed:
                        token = await self._oauth.token(op.scope, rejected=token)
                        renewed = True
                        continue
                    delay = _retry_after(response.headers.get("Retry-After"))
                    if (
                        op.replay_safe
                        and status in _RETRYABLE
                        and attempt + 1 < self._policy.attempts
                        and (delay is None or delay <= self._policy.max_retry_delay)
                    ):
                        await self._backoff(attempt, delay)
                        attempt += 1
                        continue
                    default = "unavailable" if status >= 500 else "unexpected_status"
                    uncertain = not op.replay_safe and (status >= 500 or 200 <= status < 300)
                    raise ScapiError(
                        _STATUS_CODES.get(status, default), op.id, status, uncertain=uncertain
                    )
        except TimeoutError:
            raise ScapiError(
                "timeout", op.id, uncertain=dispatched and not op.replay_safe
            ) from None

    async def _backoff(self, attempt: int, minimum: float | None = None) -> None:
        ceiling = min(0.25 * 2**attempt, self._policy.max_retry_delay)
        # Backoff jitter does not require cryptographic randomness.
        jitter = random.uniform(0, ceiling)  # nosec B311
        await asyncio.sleep(min(self._policy.max_retry_delay, (minimum or 0) + jitter))

    @staticmethod
    def _decode[T: BaseModel | None](
        op: r.Operation[T], response: httpx.Response, route: Mapping[str, str]
    ) -> T:
        if op.response is type(None):
            return cast(T, None)
        if not issubclass(op.response, BaseModel):
            raise AssertionError("Invalid response model")
        try:
            parsed = op.response.model_validate_json(response.content)
        except ValidationError:
            raise ScapiError(
                "invalid_response", op.id, response.status_code, uncertain=not op.replay_safe
            ) from None
        for field in ("id", "promotionId", "campaignId", "couponId", "catalogId"):
            attribute = "id" if field == "catalogId" else field
            if field in route and attribute in type(parsed).model_fields:
                if getattr(parsed, attribute) != route[field]:
                    raise ScapiError(
                        "response_identity_mismatch",
                        op.id,
                        response.status_code,
                        uncertain=not op.replay_safe,
                    )
        return parsed

    @staticmethod
    def _validate_promotion_search(operation: str, body: w.Search) -> None:
        query = body.query
        if isinstance(query, (w.TermQuery, w.TextQuery)):
            fields = (
                query.termQuery.fields if isinstance(query, w.TermQuery) else query.textQuery.fields
            )
            operator = query.termQuery.operator if isinstance(query, w.TermQuery) else "text"
            if any(operator not in r.PROMOTION_SEARCH_FIELDS.get(field, ()) for field in fields):
                raise ScapiError("unsupported_search_filter", operation)
            if isinstance(query, w.TermQuery):
                values = query.termQuery.values or []
                if any(
                    not isinstance(value, bool if field == "enabled" else str)
                    for field in fields
                    for value in values
                ) or (operator == "is" and len(values) != 1):
                    raise ScapiError("invalid_search_values", operation)
        if any(sort.field not in r.PROMOTION_SORT_FIELDS for sort in body.sorts or []):
            raise ScapiError("unsupported_search_sort", operation)
