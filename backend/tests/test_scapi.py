import asyncio
import base64
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from inspect import isawaitable
from types import SimpleNamespace
from unittest.mock import AsyncMock, call
from urllib.parse import parse_qsl

import httpx
import pytest
from pydantic import BaseModel, SecretStr, ValidationError

from app.integrations.sfcc import client as transport
from app.integrations.sfcc import oauth
from app.integrations.sfcc import registry as r
from app.integrations.sfcc import wire as w
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.config import Credentials, Site, TransportPolicy
from app.integrations.sfcc.errors import ScapiError

pytestmark = pytest.mark.asyncio

TOKEN_URL = "https://account.demandware.com/dwsso/oauth2/access_token"
SCAPI_HOST = "mock0001.api.commercecloud.salesforce.com"
ORG = "f_ecom_mock_s01"
SITE_ID = "Shop US/East"
SITE = Site(short_code="mock0001", organization_id=ORG, site_id=SITE_ID)
PROMOTIONS = f"/pricing/promotions/v1/organizations/{ORG}/promotions"
CAMPAIGNS = f"/pricing/campaigns/v1/organizations/{ORG}/campaigns"
ASSIGNMENTS = f"/pricing/assignments/v1/organizations/{ORG}/assignments"
COUPONS = f"/pricing/coupons/v1/organizations/{ORG}/coupons"
CATALOGS = f"/product/catalogs/v1/organizations/{ORG}/catalogs"
ATTRIBUTES = f"/dx/object-definitions/v1/organizations/{ORG}/system/object-types"
PROMO = {"id": "p1", "enabled": False}
PROMO_PATH = {"id": "p1"}

type Responder = Callable[[httpx.Request], httpx.Response | Awaitable[httpx.Response]]


@dataclass
class MockScapi:
    client: ScapiClient
    oauth_calls: list[httpx.Request]
    scapi_calls: list[httpx.Request]


@asynccontextmanager
async def mock_scapi(
    respond: Responder | None = None,
    *,
    token_response: Responder | None = None,
    policy: TransportPolicy | None = None,
    allow_writes: bool = True,
) -> AsyncIterator[MockScapi]:
    oauth_calls: list[httpx.Request] = []
    scapi_calls: list[httpx.Request] = []

    async def dispatch(request: httpx.Request) -> httpx.Response:
        if request.url.host == "account.demandware.com":
            oauth_calls.append(request)
            response = (
                token_response(request)
                if token_response
                else httpx.Response(
                    200,
                    json={"access_token": f"mock-token-{len(oauth_calls)}", "expires_in": 300},
                )
            )
        else:
            assert request.url.host == SCAPI_HOST, str(request.url)
            scapi_calls.append(request)
            response = respond(request) if respond else httpx.Response(200, json=PROMO)
        return await response if isawaitable(response) else response

    read = Credentials(client_id=SecretStr("mock-read"), client_secret=SecretStr("read-secret"))
    write = Credentials(client_id=SecretStr("mock-write"), client_secret=SecretStr("write-secret"))
    async with httpx.AsyncClient(transport=httpx.MockTransport(dispatch), trust_env=False) as http:
        manager = oauth.AccountManager(http, SITE, read, write if allow_writes else None)
        yield MockScapi(
            ScapiClient(http, manager, SITE, policy or TransportPolicy.model_validate({})),
            oauth_calls,
            scapi_calls,
        )


def assert_oauth_request(request: httpx.Request, scope: str) -> None:
    assert str(request.url) == TOKEN_URL
    assert request.method == "POST"
    assert request.headers["Content-Type"] == "application/x-www-form-urlencoded"
    credentials = b"mock-write:write-secret" if scope.endswith(".rw") else b"mock-read:read-secret"
    assert request.headers["Authorization"] == f"Basic {base64.b64encode(credentials).decode()}"
    assert sorted(parse_qsl(request.content.decode())) == [
        ("grant_type", "client_credentials"),
        ("scope", f"SALESFORCE_COMMERCE_API:mock_s01 {scope}"),
    ]


@dataclass(frozen=True)
class Contract:
    op: r.Operation[BaseModel | None]
    method: str
    url_path: str
    response: object
    path: dict[str, str] = field(default_factory=dict)
    body: w.WireInput | None = None
    payload: object = None
    page: w.OffsetQuery | None = None
    query: tuple[tuple[str, str], ...] = (("siteId", SITE_ID),)
    scope: str = "sfcc.promotions"
    status: int = 200


CAMPAIGN = {"campaignId": "c1", "enabled": False, "coupons": []}
ASSIGNMENT = {"campaignId": "c1", "promotionId": "p1"}
COUPON = {"couponId": "code1", "enabled": True, "type": "single_code"}
RULE_PAYLOAD = {
    "promotionRule": {
        "promotionClass": "order",
        "discount": {"type": "percentage", "percentage": 10.0},
    }
}
COMPATIBILITY = {"exclusivity": "class", "combinablePromotions": ["p2"]}


@pytest.mark.parametrize(
    "case",
    [
        Contract(
            r.PROMOTIONS_SEARCH,
            "POST",
            PROMOTIONS,
            {"hits": [PROMO], "total": 9, "offset": 4},
            body=w.Search(
                query=w.TermQuery(
                    termQuery=w.Term(fields=["enabled"], operator="is", values=[False])
                ),
                limit=3,
                offset=4,
                sorts=[w.Sort(field="promotionClass", sortOrder="desc")],
            ),
            payload={
                "query": {
                    "termQuery": {"fields": ["enabled"], "operator": "is", "values": [False]}
                },
                "offset": 4,
                "limit": 3,
                "sorts": [{"field": "promotionClass", "sortOrder": "desc"}],
            },
        ),
        Contract(
            r.GET_PROMOTION,
            "GET",
            PROMOTIONS + "/%C3%A9%2Fdeal%3F%23%25",
            {"id": "é/deal?#%"},
            path={"id": "é/deal?#%"},
        ),
        Contract(
            r.CREATE_PROMOTION,
            "PUT",
            PROMOTIONS + "/p1",
            PROMO,
            path=PROMO_PATH,
            body=w.PromotionCreate.model_validate(
                {
                    "name": {"default": "Ten off"},
                    "enabled": False,
                    "promotionClass": "order",
                    "tags": [],
                    "c_channel": "web",
                }
            ),
            payload={
                "name": {"default": "Ten off"},
                "enabled": False,
                "promotionClass": "order",
                "tags": [],
                "c_channel": "web",
            },
            scope="sfcc.promotions.rw",
        ),
        Contract(
            r.UPDATE_PROMOTION,
            "PATCH",
            PROMOTIONS + "/p1",
            PROMO,
            path=PROMO_PATH,
            body=w.PromotionUpdate(enabled=False),
            payload={"enabled": False},
            scope="sfcc.promotions.rw",
        ),
        Contract(
            r.DELETE_PROMOTION,
            "DELETE",
            PROMOTIONS + "/p1",
            None,
            path=PROMO_PATH,
            scope="sfcc.promotions.rw",
            status=204,
        ),
        Contract(
            r.GET_RULE,
            "GET",
            PROMOTIONS + "/p1/discount-rule",
            RULE_PAYLOAD,
            path=PROMO_PATH,
        ),
        Contract(
            r.CREATE_RULE,
            "PUT",
            PROMOTIONS + "/p1/discount-rule",
            RULE_PAYLOAD,
            path=PROMO_PATH,
            body=w.RuleWrite.model_validate(RULE_PAYLOAD),
            payload=RULE_PAYLOAD,
            scope="sfcc.promotions.rw",
            status=201,
        ),
        Contract(
            r.GET_COMPATIBILITY,
            "GET",
            PROMOTIONS + "/p1/compatibility",
            COMPATIBILITY,
            path=PROMO_PATH,
        ),
        Contract(
            r.UPDATE_COMPATIBILITY,
            "PATCH",
            PROMOTIONS + "/p1/compatibility",
            COMPATIBILITY,
            path=PROMO_PATH,
            body=w.CompatibilityWrite.model_validate(COMPATIBILITY),
            payload=COMPATIBILITY,
            scope="sfcc.promotions.rw",
        ),
        Contract(
            r.CAMPAIGNS_SEARCH,
            "POST",
            CAMPAIGNS,
            {"hits": [CAMPAIGN]},
            body=w.Search(),
            payload={"query": {"matchAllQuery": {}}, "limit": 50, "offset": 0},
        ),
        Contract(
            r.UPDATE_CAMPAIGN,
            "PATCH",
            CAMPAIGNS + "/c1",
            CAMPAIGN,
            path={"campaignId": "c1"},
            body=w.CampaignWrite(enabled=False, coupons=[]),
            payload={"enabled": False, "coupons": []},
            scope="sfcc.promotions.rw",
        ),
        Contract(
            r.GET_CAMPAIGN_ASSIGNMENTS,
            "GET",
            CAMPAIGNS + "/c1/promotions",
            {"data": [ASSIGNMENT]},
            path={"campaignId": "c1"},
        ),
        Contract(
            r.CREATE_ASSIGNMENT,
            "PUT",
            CAMPAIGNS + "/c1/promotions/p1",
            ASSIGNMENT,
            path={"campaignId": "c1", "promotionId": "p1"},
            body=w.AssignmentCreate(
                schedule=w.Schedule(startDate=datetime(2027, 1, 1, tzinfo=UTC)),
                rank=0,
            ),
            payload={"schedule": {"startDate": "2027-01-01T00:00:00Z"}, "rank": 0},
            scope="sfcc.promotions.rw",
            status=201,
        ),
        Contract(
            r.ASSIGNMENTS_SEARCH,
            "POST",
            ASSIGNMENTS,
            {"hits": [ASSIGNMENT]},
            body=w.Search(limit=10, offset=30),
            payload={"query": {"matchAllQuery": {}}, "limit": 10, "offset": 30},
        ),
        Contract(
            r.GET_COUPON,
            "GET",
            COUPONS + "/code1",
            {**COUPON, "singleCode": "mock-private-code"},
            path={"couponId": "code1"},
        ),
        Contract(
            r.CREATE_COUPON,
            "PUT",
            COUPONS + "/code1",
            COUPON,
            path={"couponId": "code1"},
            body=w.CouponWrite(
                couponId="code1", enabled=True, type="single_code", singleCode="MOCK"
            ),
            payload={**COUPON, "singleCode": "MOCK"},
            scope="sfcc.promotions.rw",
        ),
        Contract(
            r.GET_COUPON_CODES,
            "GET",
            COUPONS + "/code1/codes",
            {"data": [{"code": "MOCK", "issued": False, "redemptionCount": 0}]},
            path={"couponId": "code1"},
            page=w.OffsetQuery(limit=2, offset=4),
            query=(("siteId", SITE_ID), ("limit", "2"), ("offset", "4")),
        ),
        Contract(
            r.GET_CATALOGS,
            "GET",
            CATALOGS,
            {"data": [{"id": "catalog1"}], "offset": 4},
            page=w.OffsetQuery(limit=2, offset=4),
            query=(("limit", "2"), ("offset", "4")),
            scope="sfcc.catalogs",
        ),
        Contract(
            r.GET_ATTRIBUTE_DEFINITIONS,
            "GET",
            ATTRIBUTES + "/Promotion/attribute-definitions",
            {"data": [{"id": "c_channel"}]},
            path={"objectType": "Promotion"},
            page=w.OffsetQuery(limit=100, offset=0),
            query=(("limit", "100"), ("offset", "0")),
            scope="sfcc.object-definitions",
        ),
    ],
    ids=lambda case: case.op.id,
)
async def test_published_request_contract(case: Contract) -> None:
    def respond(_: httpx.Request) -> httpx.Response:
        return (
            httpx.Response(case.status)
            if case.response is None
            else httpx.Response(case.status, json=case.response)
        )

    async with mock_scapi(respond) as mock:
        result = await mock.client.execute(
            case.op,
            path=case.path,
            body=case.body,
            page=case.page,
            request_id="phase2.123",
        )

    [token_call] = mock.oauth_calls
    assert_oauth_request(token_call, case.scope)
    [request] = mock.scapi_calls
    assert request.method == case.method
    assert request.url.scheme == "https"
    assert request.url.raw_path.split(b"?", 1)[0] == case.url_path.encode()
    assert sorted(request.url.params.multi_items()) == sorted(case.query)
    if ("siteId", SITE_ID) in case.query:
        assert b"siteId=Shop+US%2FEast" in request.url.query
    assert request.headers["Accept"] == "application/json"
    assert request.headers["Authorization"] == "Bearer mock-token-1"
    assert request.headers["correlation-id"] == "phase2.123"
    if case.payload is None:
        assert request.content == b""
        assert "Content-Type" not in request.headers
    else:
        assert request.headers["Content-Type"] == "application/json"
        assert json.loads(request.content) == case.payload
    if case.response is None:
        assert result is None
    else:
        assert isinstance(result, case.op.response)
        assert isinstance(result, BaseModel)
        expected = COUPON if case.op is r.GET_COUPON else case.response
        assert result.model_dump(mode="json", exclude_unset=True) == expected


@pytest.mark.parametrize(
    ("op", "path", "body", "page", "code"),
    [
        (r.GET_PROMOTION, {"id": ".."}, None, None, "invalid_path"),
        (r.GET_PROMOTION, {"id": "p1", "siteId": "other"}, None, None, "invalid_path"),
        (
            r.UPDATE_PROMOTION,
            PROMO_PATH,
            w.PromotionCreate(
                name={"default": "New"},
                enabled=True,
                promotionClass="order",
            ),
            None,
            "invalid_payload_type",
        ),
        (r.PROMOTIONS_SEARCH, {}, w.Search(), w.OffsetQuery(), "unsupported_pagination"),
        (
            r.PROMOTIONS_SEARCH,
            {},
            w.Search(
                query=w.TermQuery(
                    termQuery=w.Term(
                        fields=["promotionClass"],
                        operator="is",
                        values=["order"],
                    )
                )
            ),
            None,
            "unsupported_search_filter",
        ),
        (
            r.PROMOTIONS_SEARCH,
            {},
            w.Search(
                query=w.TermQuery(
                    termQuery=w.Term(
                        fields=["enabled"],
                        operator="is",
                        values=["false"],
                    )
                )
            ),
            None,
            "invalid_search_values",
        ),
        (
            r.PROMOTIONS_SEARCH,
            {},
            w.Search(sorts=[w.Sort(field="startDate")]),
            None,
            "unsupported_search_sort",
        ),
        (
            r.UPDATE_COUPON,
            {"couponId": "other"},
            w.CouponWrite(
                couponId="code1",
                enabled=True,
                type="single_code",
            ),
            None,
            "invalid_payload_identity",
        ),
    ],
)
async def test_invalid_operation_input_never_reaches_oauth_or_scapi(
    op: r.Operation[BaseModel | None],
    path: dict[str, str],
    body: w.WireInput | None,
    page: w.OffsetQuery | None,
    code: str,
) -> None:
    async with mock_scapi() as mock:
        with pytest.raises(ScapiError, match=f"^{code}$") as error:
            await mock.client.execute(op, path=path, body=body, page=page)
    assert error.value.operation == op.id
    assert mock.oauth_calls == mock.scapi_calls == []


async def test_write_dtos_enforce_assignment_and_promotion_constraints() -> None:
    with pytest.raises(ValidationError, match="schedule"):
        w.AssignmentCreate.model_validate({"rank": 1})
    with pytest.raises(ValidationError, match="Unsupported promotion write field"):
        w.PromotionUpdate.model_validate({"promotionClass": "order"})


async def test_tokens_are_cached_separately_by_scope() -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        if request.method == "DELETE":
            return httpx.Response(204)
        if request.url.path == CATALOGS or request.url.path.startswith(ATTRIBUTES):
            return httpx.Response(200, json={"data": []})
        return httpx.Response(200, json=PROMO)

    async with mock_scapi(respond) as mock:
        for _ in range(2):
            await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
            await mock.client.execute(r.DELETE_PROMOTION, path=PROMO_PATH)
            await mock.client.execute(r.GET_CATALOGS)
            await mock.client.execute(r.GET_ATTRIBUTE_DEFINITIONS, path={"objectType": "Promotion"})

    scopes = ("sfcc.promotions", "sfcc.promotions.rw", "sfcc.catalogs", "sfcc.object-definitions")
    for request, scope in zip(mock.oauth_calls, scopes, strict=True):
        assert_oauth_request(request, scope)
    assert [request.headers["Authorization"] for request in mock.scapi_calls] == [
        f"Bearer mock-token-{index}" for index in (1, 2, 3, 4) * 2
    ]


async def test_write_never_falls_back_to_read_credentials() -> None:
    async with mock_scapi(allow_writes=False) as mock:
        await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
        with pytest.raises(ScapiError, match="^write_credentials_missing$"):
            await mock.client.execute(r.DELETE_PROMOTION, path=PROMO_PATH)
    assert len(mock.oauth_calls) == len(mock.scapi_calls) == 1
    assert_oauth_request(mock.oauth_calls[0], "sfcc.promotions")


async def test_short_lived_token_reuses_then_refreshes_before_expiry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = 100.0
    monkeypatch.setattr(oauth, "monotonic", lambda: clock)
    issued = 0

    def mint(_: httpx.Request) -> httpx.Response:
        nonlocal issued
        issued += 1
        return httpx.Response(200, json={"access_token": f"short-{issued}", "expires_in": 2})

    async with mock_scapi(token_response=mint) as mock:
        await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
        clock = 101.0
        await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
        clock = 101.9
        await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
    assert len(mock.oauth_calls) == 2
    assert [request.headers["Authorization"] for request in mock.scapi_calls] == [
        "Bearer short-1",
        "Bearer short-1",
        "Bearer short-2",
    ]


async def test_concurrent_reads_single_flight_and_ignore_late_401() -> None:
    first_token_entered = asyncio.Event()
    both_reads_dispatched = asyncio.Event()
    release_initial_token = asyncio.Event()
    refreshed_read_dispatched = asyncio.Event()
    second_started = asyncio.Event()
    mints = 0

    async def mint(_: httpx.Request) -> httpx.Response:
        nonlocal mints
        mints += 1
        if mints == 1:
            first_token_entered.set()
            await release_initial_token.wait()
        return httpx.Response(200, json={"access_token": f"token-{mints}", "expires_in": 300})

    async def respond(request: httpx.Request) -> httpx.Response:
        label = request.headers["correlation-id"]
        if request.headers["Authorization"] == "Bearer token-1":
            if label == "first":
                await both_reads_dispatched.wait()
            else:
                both_reads_dispatched.set()
                await refreshed_read_dispatched.wait()
            return httpx.Response(401)
        refreshed_read_dispatched.set()
        return httpx.Response(200, json=PROMO)

    async with mock_scapi(respond, token_response=mint) as mock:

        async def second() -> w.Promotion:
            second_started.set()
            return await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH, request_id="second")

        async with asyncio.timeout(5), asyncio.TaskGroup() as group:
            first = group.create_task(
                mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH, request_id="first"),
            )
            await first_token_entered.wait()
            other = group.create_task(second())
            await second_started.wait()
            release_initial_token.set()

    assert first.result().id == other.result().id == "p1"
    assert len(mock.oauth_calls) == 2
    assert sorted(
        (request.headers["correlation-id"], request.headers["Authorization"])
        for request in mock.scapi_calls
    ) == [
        ("first", "Bearer token-1"),
        ("first", "Bearer token-2"),
        ("second", "Bearer token-1"),
        ("second", "Bearer token-2"),
    ]


@pytest.mark.parametrize(
    ("status", "payload", "code"),
    [
        (401, {"detail": "private-upstream-detail"}, "oauth_rejected"),
        (503, {"detail": "private-upstream-detail"}, "oauth_unavailable"),
        (
            200,
            {"access_token": "private-upstream-detail", "expires_in": 0},
            "oauth_invalid_response",
        ),
        (
            200,
            {"access_token": "private-upstream-detail", "expires_in": "5"},
            "oauth_invalid_response",
        ),
        (
            200,
            {"access_token": "private-upstream-detail", "expires_in": 5, "token_type": "Basic"},
            "oauth_invalid_response",
        ),
        (
            200,
            {"access_token": "private-upstream-detail\n", "expires_in": 5},
            "oauth_invalid_response",
        ),
    ],
)
async def test_failed_token_refresh_does_not_dispatch_or_cache_failure(
    status: int,
    payload: object,
    code: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = 100.0
    monkeypatch.setattr(oauth, "monotonic", lambda: clock)
    replies = iter(
        [
            httpx.Response(200, json={"access_token": "initial", "expires_in": 2}),
            httpx.Response(status, json=payload),
            httpx.Response(200, json={"access_token": "replacement", "expires_in": 300}),
        ]
    )
    async with mock_scapi(token_response=lambda _: next(replies)) as mock:
        await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
        clock = 103.0
        with pytest.raises(ScapiError, match=f"^{code}$") as error:
            await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
        await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
    assert error.value.operation == "account_manager"
    assert error.value.status == (None if status == 200 else status)
    assert error.value.uncertain is False
    assert "private-upstream-detail" not in repr(error.value)
    assert len(mock.oauth_calls) == 3
    assert [request.headers["Authorization"] for request in mock.scapi_calls] == [
        "Bearer initial",
        "Bearer replacement",
    ]


@pytest.mark.parametrize(
    ("method", "status", "code", "attempts", "token_calls", "uncertain"),
    [
        ("read", 401, "unauthenticated", 2, 2, False),
        ("read", 403, "forbidden", 1, 1, False),
        ("read", 429, "rate_limited", 3, 1, False),
        ("read", 503, "unavailable", 3, 1, False),
        ("read", 302, "unexpected_status", 1, 1, False),
        ("write", 401, "unauthenticated", 1, 1, False),
        ("write", 403, "forbidden", 1, 1, False),
        ("write", 429, "rate_limited", 1, 1, False),
        ("write", 503, "unavailable", 1, 1, True),
    ],
)
async def test_status_errors_and_retry_limits(
    method: str,
    status: int,
    code: str,
    attempts: int,
    token_calls: int,
    uncertain: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backoff = AsyncMock()
    monkeypatch.setattr(ScapiClient, "_backoff", backoff)
    async with mock_scapi(
        lambda _: httpx.Response(
            status,
            json={"detail": "mock-private-body"},
            headers={"Location": "https://example.test/"},
        )
    ) as mock:
        expected_op = "getPromotion" if method == "read" else "updatePromotion"
        with pytest.raises(ScapiError, match=f"^{code}$") as error:
            if method == "read":
                await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
            else:
                await mock.client.execute(
                    r.UPDATE_PROMOTION,
                    path=PROMO_PATH,
                    body=w.PromotionUpdate(enabled=False),
                )
    assert (error.value.operation, error.value.status, error.value.uncertain) == (
        expected_op,
        status,
        uncertain,
    )
    assert "mock-private-body" not in repr(error.value)
    assert len(mock.scapi_calls) == attempts
    assert len(mock.oauth_calls) == token_calls
    assert backoff.await_count == (2 if method == "read" and status in {429, 503} else 0)


@pytest.mark.parametrize(("retry_after", "delay"), [("2", 2), ("date", 3), ("invalid", None)])
async def test_read_only_search_post_retries_using_retry_after(
    retry_after: str,
    delay: float | None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backoff = AsyncMock()
    monkeypatch.setattr(ScapiClient, "_backoff", backoff)
    if retry_after == "date":
        now = datetime(2026, 12, 14, tzinfo=UTC)
        monkeypatch.setattr(transport, "datetime", SimpleNamespace(now=lambda tz: now))
        retry_after = format_datetime(now + timedelta(seconds=3), usegmt=True)
    replies = iter(
        [
            httpx.Response(429, headers={"Retry-After": retry_after}),
            httpx.Response(502),
            httpx.Response(200, json={"hits": [], "total": 0}),
        ]
    )
    async with mock_scapi(lambda _: next(replies)) as mock:
        result = await mock.client.execute(r.PROMOTIONS_SEARCH, body=w.Search(offset=50))
    assert result.hits == [] and result.total == 0
    assert backoff.await_args_list == [call(0, delay), call(1, None)]
    assert len(mock.oauth_calls) == 1
    assert [request.method for request in mock.scapi_calls] == ["POST", "POST", "POST"]
    assert len({request.content for request in mock.scapi_calls}) == 1


async def test_retry_after_above_budget_returns_rate_limit_without_another_dispatch() -> None:
    async with mock_scapi(
        lambda _: httpx.Response(429, headers={"Retry-After": "60"}),
        policy=TransportPolicy.model_validate({"max_retry_delay": 1.0}),
    ) as mock:
        with pytest.raises(ScapiError, match="^rate_limited$") as error:
            await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
    assert error.value.status == 429
    assert len(mock.scapi_calls) == 1


@pytest.mark.parametrize(
    ("failure", "code"),
    [(httpx.ReadTimeout, "timeout"), (httpx.ConnectError, "unavailable")],
)
@pytest.mark.parametrize("safe", [True, False], ids=["read", "write"])
async def test_network_failures_retry_only_safe_operations(
    failure: type[httpx.RequestError],
    code: str,
    safe: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backoff = AsyncMock()
    monkeypatch.setattr(ScapiClient, "_backoff", backoff)

    def fail(request: httpx.Request) -> httpx.Response:
        raise failure("mock-private-transport-detail", request=request)

    async with mock_scapi(fail, policy=TransportPolicy.model_validate({"attempts": 2})) as mock:
        with pytest.raises(ScapiError, match=f"^{code}$") as error:
            if safe:
                await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
            else:
                await mock.client.execute(r.DELETE_PROMOTION, path=PROMO_PATH)
    assert error.value.status is None
    assert error.value.uncertain is not safe
    assert backoff.await_count == (1 if safe else 0)
    assert len(mock.scapi_calls) == (2 if safe else 1)


@pytest.mark.parametrize("during_oauth", [True, False], ids=["before-write", "dispatched-write"])
async def test_total_deadline_distinguishes_undispatched_and_uncertain_writes(
    during_oauth: bool,
) -> None:
    async def stall(_: httpx.Request) -> httpx.Response:
        await asyncio.Event().wait()
        pytest.fail("the total deadline should cancel the stalled mock")

    async with mock_scapi(
        stall,
        token_response=stall if during_oauth else None,
        policy=TransportPolicy.model_validate({"total_timeout": 0.2}),
    ) as mock:
        with pytest.raises(ScapiError, match="^timeout$") as error:
            await mock.client.execute(r.DELETE_PROMOTION, path=PROMO_PATH)
    assert error.value.uncertain is not during_oauth
    assert len(mock.oauth_calls) == 1
    assert len(mock.scapi_calls) == (0 if during_oauth else 1)


async def test_partial_promotion_data_preserves_unknown_fields_and_known_false() -> None:
    replies = iter(
        [
            httpx.Response(
                200,
                json={
                    "hits": [
                        {"hit": {"id": "p1", "enabled": False, "c_channel": "web"}},
                        {"id": "p2"},
                    ],
                    "total": 5,
                    "offset": 0,
                },
            ),
            httpx.Response(404, json={"detail": "rule not available"}),
            httpx.Response(200, json=PROMO),
        ]
    )
    async with mock_scapi(lambda _: next(replies)) as mock:
        page = await mock.client.execute(r.PROMOTIONS_SEARCH, body=w.Search(limit=2))
        with pytest.raises(ScapiError, match="^not_found$") as error:
            await mock.client.execute(r.GET_RULE, path=PROMO_PATH)
        detail = await mock.client.execute(r.GET_PROMOTION, path=PROMO_PATH)
    assert page.total == 5 and page.offset == 0
    assert [row.model_dump(exclude_unset=True) for row in page.hits] == [
        {"id": "p1", "enabled": False, "c_channel": "web"},
        {"id": "p2"},
    ]
    assert error.value.operation == "getPromotionDiscountRule" and error.value.status == 404
    assert detail.model_dump(exclude_unset=True) == PROMO
    assert len(mock.oauth_calls) == 1


@pytest.mark.parametrize(
    "content",
    [
        b"<html>mock-private-body</html>",
        b'{"total":1}',
        b'{"hits":[{"id":"p1"},{"enabled":true}]}',
        b'{"hits":[{"id":"p1","enabled":"false"}]}',
        b'{"hits":[],"total":-1}',
    ],
    ids=["non-json", "missing-hits", "invalid-row", "wrong-field-type", "negative-total"],
)
async def test_malformed_page_is_neither_partial_success_nor_retried(content: bytes) -> None:
    async with mock_scapi(lambda _: httpx.Response(200, content=content)) as mock:
        with pytest.raises(ScapiError, match="^invalid_response$") as error:
            await mock.client.execute(r.PROMOTIONS_SEARCH, body=w.Search())
    assert error.value.status == 200
    assert error.value.uncertain is False
    assert "mock-private-body" not in repr(error.value)
    assert len(mock.scapi_calls) == 1


@pytest.mark.parametrize(
    ("document", "code"),
    [({}, "invalid_response"), ({"id": "different"}, "response_identity_mismatch")],
)
async def test_invalid_write_receipt_is_uncertain_and_never_replayed(
    document: dict[str, str],
    code: str,
) -> None:
    async with mock_scapi(lambda _: httpx.Response(200, json=document)) as mock:
        with pytest.raises(ScapiError, match=f"^{code}$") as error:
            await mock.client.execute(
                r.UPDATE_PROMOTION,
                path=PROMO_PATH,
                body=w.PromotionUpdate(enabled=True),
            )
    assert error.value.status == 200
    assert error.value.uncertain is True
    assert len(mock.scapi_calls) == 1
