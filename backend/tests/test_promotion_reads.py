import asyncio
import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import patch

import httpx
import pytest
from pydantic import JsonValue

from app.api.deps import READ, Access, get_access
from app.config import Settings
from app.integrations.sfcc.adapters import Promotions
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.wire import JsonObject
from app.main import create_app
from app.services.promotions import (
    Catalog,
    CustomFilter,
    Operator,
    PromotionCache,
    PromotionReads,
    _custom_match,
)

_ORG = "f_ecom_mock_s01"
_SCOPE = f"{_ORG}/AuthorizedSite"
_TOKEN = "fixture-scapi-token"


@asynccontextmanager
async def mounted_mock(
    dispatch: Callable[[httpx.Request], httpx.Response],
    cache: PromotionCache | None = None,
) -> AsyncIterator[tuple[httpx.AsyncClient, ScapiClient]]:
    settings = Settings.model_validate(
        {
            "sfcc": {
                "site": {
                    "short_code": "mock0001",
                    "organization_id": _ORG,
                    "site_id": "AuthorizedSite",
                },
                "reader": {"client_id": "reader", "client_secret": "fixture-oauth-secret"},
            },
            "sfcc_transport": {"attempts": 1},
        }
    )

    def upstream(request: httpx.Request) -> httpx.Response:
        if request.url.host == "account.demandware.com":
            assert request.headers["authorization"].startswith("Basic ")
            assert b"SALESFORCE_COMMERCE_API%3Amock_s01+sfcc.promotions" in request.content
            return httpx.Response(200, json={"access_token": _TOKEN, "expires_in": 300})
        assert request.url.host == "mock0001.api.commercecloud.salesforce.com"
        assert f"/organizations/{_ORG}/" in request.url.path
        assert request.url.params == httpx.QueryParams(siteId="AuthorizedSite")
        assert request.headers["authorization"] == f"Bearer {_TOKEN}"
        assert request.headers["correlation-id"] == "read-fixture"
        return dispatch(request)

    app = create_app(settings, transport=httpx.MockTransport(upstream))
    if cache is not None:
        app.state.promotion_cache = cache
    async with app.router.lifespan_context(app):
        scapi = app.state.scapi
        assert isinstance(scapi, ScapiClient)
        access = Access(scapi, "read-fixture", "reader", frozenset({READ}), _SCOPE)
        app.dependency_overrides[get_access] = lambda: access
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            yield client, scapi


@pytest.mark.asyncio
async def test_list_cache_scope_freshness_flags_and_legacy_filter() -> None:
    now = datetime(2026, 12, 14, tzinfo=UTC)
    cache = PromotionCache(
        ttl=timedelta(seconds=10), stale_window=timedelta(seconds=20), clock=lambda: now
    )
    searches: list[dict[str, Any]] = []

    def dispatch(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            searches.append(json.loads(request.content))
            return httpx.Response(
                200,
                json={
                    "hits": [{"hit": {"id": "p1"}}, {"id": "p2"}, {"id": "p3"}],
                    "total": 3,
                    "offset": 0,
                },
            )
        identity = request.url.path.rsplit("/", 1)[-1]
        promotions: dict[str, JsonObject] = {
            "p1": {
                "enabled": False,
                "archived": False,
                "name": {"default": "Holiday", "fr-FR": "Fêtes"},
                "c_featuredFlag": "off",
            },
            "p2": {"enabled": True, "archived": True, "c_featuredFlag": False},
            "p3": {"enabled": True, "archived": False},
        }
        return httpx.Response(
            200, json={"id": identity, "promotionClass": "order", **promotions[identity]}
        )

    async with mounted_mock(dispatch, cache) as (client, scapi):
        response = await client.post(
            "/api/promotions/list?siteId=untrusted",
            json={
                "sfccConfig": {"siteId": "foreign", "basicAuth": "browser-credential"},
                "organizationId": "foreign-org",
                "filter": {
                    "statusFilter": "enabled",
                    "classFilter": "order",
                    "archivedFilter": "not_archived",
                    "scheduleFilter": "expired",
                    "match": "or",
                    "textSearch": "holiday",
                    "customAttributeFilters": [
                        {"attribute": "Featured flag", "operator": "false_only"}
                    ],
                },
            },
        )
        assert response.status_code == 200
        filtered = response.json()
        assert filtered["total"] == 3
        assert filtered["returnedCount"] == 1
        assert filtered["appliedVia"] == "cache"
        assert filtered["matchesComplete"] is True
        assert [hit["id"] for hit in filtered["hits"]] == ["p1"]
        assert filtered["hits"][0]["name"]["fr-FR"] == "Fêtes"
        initial = filtered["cache"]
        assert initial["source"] == "refreshed"
        assert initial["storage"] == "memory"
        assert initial["enrichmentLevel"] == "full"
        assert searches == [{"query": {"matchAllQuery": {}}, "limit": 50, "offset": 0}]

        fresh = (await client.post("/api/v1/promotions/list", json={})).json()
        assert fresh["cache"]["source"] == "cache"
        assert fresh["cache"]["fetchedAt"] == initial["fetchedAt"]
        assert "returnedCount" not in fresh

        now += timedelta(seconds=11)
        assert (await client.post("/api/promotions/get", json={"promotionId": "p1"})).is_success
        stale = (await client.post("/api/promotions/list", json={"filter": {}})).json()
        assert stale["cache"]["stale"] is True
        assert stale["cache"]["fetchedAt"] == initial["fetchedAt"]
        assert stale["matchesComplete"] is False
        assert len(searches) == 1
        expired = (await client.post("/api/promotions/list", json={"allowStale": False})).json()
        assert expired["cache"]["source"] == "refreshed"
        assert expired["cache"]["stale"] is False

        for flag in ("cacheEnabled", "forceRefresh"):
            option = flag == "forceRefresh"
            forced = (await client.post("/api/promotions/list", json={flag: option})).json()
            assert forced["cache"]["source"] == "refreshed"
        assert len(searches) == 4
        scoped = await PromotionReads(scapi, "read-fixture").list(cache, "another-scope")
        assert scoped["total"] == 3
        assert len(searches) == 5

        now += timedelta(seconds=31)
        past_window = (await client.post("/api/promotions/list", json={})).json()
        assert past_window["cache"]["source"] == "refreshed"
        assert past_window["cache"]["stale"] is False
        assert len(searches) == 6


@pytest.mark.parametrize(
    ("actual", "operator", "value", "value_to", "matches"),
    [
        (None, "not_exists", None, None, True),
        ("", "unset_only", None, None, True),
        (False, "exists", None, None, True),
        (0, "false_only", None, None, True),
        (None, "false_or_unset", None, None, True),
        (False, "true_only", None, None, False),
        ("yes", "equals", True, None, True),
        ("yes", "equals", "true", None, False),
        ({"default": "VIP Early Access"}, "starts_with", "VIP", None, True),
        ("VIP Early Access", "ends_with", "ACCESS", None, True),
        ("VIP Early Access", "contains", "early", None, True),
        ("VIP Early Access", "not_contains", "late", None, True),
        (None, "not_contains", "late", None, False),
        (False, "not_equals", True, None, True),
        ("2026-01-02", "before", "2026-01-03", None, True),
        ("2026-01-02", "after", "2026-01-02", None, False),
        ("2026-01-02T03:00:00+03:00", "between", "2026-01-02", "2026-01-03", True),
        ("invalid", "between", "2026-01-02", "2026-01-03", False),
    ],
)
def test_custom_operator_semantics(
    actual: JsonValue,
    operator: Operator,
    value: str | bool | int | float | None,
    value_to: str | None,
    matches: bool,
) -> None:
    assert (
        _custom_match(
            actual, CustomFilter(attribute="test", operator=operator, value=value, valueTo=value_to)
        )
        is matches
    )


@pytest.mark.asyncio
async def test_partial_scan_keeps_total_and_does_not_cache_incomplete_membership() -> None:
    calls: list[int] = []

    def dispatch(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(503, json={"detail": "private upstream detail"})
        offset = json.loads(request.content)["offset"]
        calls.append(offset)
        if offset == 0:
            return httpx.Response(200, json={"total": 3, "hits": [{"id": "p1"}], "offset": 0})
        return httpx.Response(503, json={"detail": "private upstream error"})

    async with mounted_mock(dispatch) as (client, _):
        for _attempt in range(2):
            response = await client.post(
                "/api/promotions/list",
                json={
                    "filter": {
                        "customAttributeFilters": [
                            {"attribute": "c_test", "operator": "not_exists"}
                        ]
                    }
                },
            )
            result = response.json()
            assert response.status_code == 200
            assert "private upstream" not in response.text
            assert result["total"] == 3
            assert result["hits"] == []
            assert result["returnedCount"] == 0
            assert result["matchesComplete"] is False
            assert result["cache"]["complete"] is False
            assert result["cache"]["partialReason"] == "unavailable"
            assert result["cache"]["enrichmentLevel"] == "search"
        assert calls == [0, 1, 0, 1]


@pytest.mark.asyncio
async def test_partial_enrichment_distinguishes_unknown_fields_from_unset_fields() -> None:
    def dispatch(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            offset = json.loads(request.content)["offset"]
            return httpx.Response(
                200,
                json={
                    "offset": offset,
                    "hits": []
                    if offset
                    else [{"id": "p1", "c_test": True}, {"id": "p2", "enabled": False}],
                },
            )
        if request.url.path.endswith("/p1"):
            return httpx.Response(200, json={"id": "p1", "enabled": False})
        return httpx.Response(404, json={"detail": "Not found"})

    async with mounted_mock(dispatch) as (client, _):
        response = await client.post(
            "/api/promotions/list",
            json={
                "filter": {
                    "customAttributeFilters": [{"attribute": "c_test", "operator": "unset_only"}]
                }
            },
        )
        assert response.status_code == 200
        result = response.json()
        assert result["total"] is None
        assert result["hits"] == [{"id": "p1", "enabled": False}]
        assert result["returnedCount"] == 1
        assert result["matchesComplete"] is False
        assert result["cache"]["complete"] is True
        assert result["cache"]["enrichmentLevel"] == "partial"
        assert result["cache"]["enrichmentReason"] == "detail_unavailable"


@pytest.mark.asyncio
async def test_invalidation_during_refresh_prevents_republishing_pre_write_snapshot() -> None:
    entered, finish = asyncio.Event(), asyncio.Event()
    cache = PromotionCache()
    calls = 0

    def dispatch(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        assert request.method == "POST"
        calls += 1
        return httpx.Response(200, json={"total": 0, "hits": []})

    async with mounted_mock(dispatch, cache) as (client, _):
        original = cache._refresh

        async def hold(promotions: Promotions) -> Catalog:
            result = await original(promotions)
            entered.set()
            await finish.wait()
            return result

        with patch.object(cache, "_refresh", side_effect=hold):
            reading = asyncio.create_task(client.post("/api/promotions/list", json={}))
            async with asyncio.timeout(5):
                await entered.wait()
            cache.invalidate(_SCOPE)
            finish.set()
            response = await reading
        assert response.json()["cache"]["partialReason"] == "concurrent_change"
        assert response.json()["total"] is None
        next_response = await client.post("/api/promotions/list", json={})
        assert next_response.json()["cache"]["source"] == "refreshed"
        assert calls == 2


@pytest.mark.asyncio
async def test_detail_and_rule_sanitized_legacy_contract() -> None:
    def dispatch(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET"
        path = request.url.path
        if path.endswith("/missing"):
            return httpx.Response(404, json={"detail": "vendor failure secret"})
        if path.endswith("/missing/discount-rule"):
            return httpx.Response(404, json={"detail": "vendor rule secret"})
        if path.endswith("/p1/discount-rule"):
            return httpx.Response(
                200,
                json={
                    "promotionRule": {
                        "promotionClass": "order",
                        "discount": {"type": "percentage", "percentage": 10, "apiKey": "hidden"},
                    },
                    "qualifyingProducts": {"productIds": ["sku1"]},
                    "unexpected": "hidden",
                },
            )
        return httpx.Response(
            200,
            json={
                "id": "p1",
                "name": {"default": " Holiday "},
                "promotionClass": "order",
                "enabled": False,
                "accessToken": "hidden",
                "assignmentInformation": {"campaignId": "c1", "clientSecret": "hidden"},
                "c_channel": {"default": "Web", "fr-FR": "Internet", "Authorization": "hidden"},
                "c_privateApiKey": "hidden",
                "c_flag": False,
                "tags": [{"id": "tag1"}],
            },
        )

    async with mounted_mock(dispatch) as (client, _):
        result = await client.post("/api/promotions/get", json={"promotionId": " p1 "})
        assert result.status_code == 200
        assert "hidden" not in result.text
        detail = result.json()
        assert detail["refined"] == {
            "id": "p1",
            "name": "Holiday",
            "promotionClass": "order",
            "enabled": False,
            "campaignId": "c1",
            "tags": ["tag1"],
            "customAttributes": {"c_channel": "Web", "c_flag": False},
        }
        assert detail["promotion"]["c_channel"]["fr-FR"] == "Internet"
        assert detail["call"]["response"] == detail["promotion"]
        assert detail["call"]["status"] == 200
        assert detail["call"]["request"]["query"] == {"siteId": "AuthorizedSite"}
        assert _TOKEN not in result.text

        for prefix, status in (("/api", 400), ("/api/v1", 422)):
            invalid = await client.post(f"{prefix}/promotions/get", json={"promotionId": " "})
            assert invalid.status_code == status
        for prefix, status in (("/api", 400), ("/api/v1", 404)):
            missing = await client.post(f"{prefix}/promotions/get", json={"promotionId": "missing"})
            assert missing.status_code == status
            assert "vendor failure secret" not in missing.text
        missing_rule = await client.post(
            "/api/promotions/discount-rule", json={"promotionId": "missing"}
        )
        assert missing_rule.status_code == 200
        assert "vendor rule secret" not in missing_rule.text
        assert missing_rule.json()["discountRule"]["ok"] is False
        assert missing_rule.json()["discountRule"]["status"] == 404
        assert missing_rule.json()["call"]["response"] is None
        rule = await client.post("/api/v1/promotions/discount-rule", json={"promotionId": "p1"})
        assert rule.status_code == 200
        assert "hidden" not in rule.text
        discount = rule.json()["discountRule"]
        assert discount["ok"] is True
        assert discount["body"]["promotionRule"]["discount"]["percentage"] == 10
        assert discount["body"]["qualifyingProducts"]["productIds"] == ["sku1"]


@pytest.mark.asyncio
async def test_campaign_and_coupons_keep_safe_partial_results() -> None:
    calls: list[str] = []

    def dispatch(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        calls.append(path)
        if path.endswith("/campaigns/c1"):
            return httpx.Response(503, json={"detail": "sensitive campaign response"})
        if path.endswith("/campaigns/c1/promotions"):
            return httpx.Response(
                200,
                json={
                    "total": 3,
                    "data": [
                        {"campaignId": "c1", "promotionId": "p1", "rank": 0},
                        {"campaignId": "wrong", "promotionId": "foreign"},
                    ],
                },
            )
        if path.endswith("/campaigns/c1/promotions/p1"):
            return httpx.Response(
                200,
                json={
                    "campaignId": "c1",
                    "promotionId": "p1",
                    "coupons": ["coupon1"],
                    "customerGroups": [" Registered ", "Registered", "VIP"],
                },
            )
        if path.endswith("/campaigns/c2"):
            return httpx.Response(200, json={"campaignId": "c2", "enabled": True})
        if path.endswith("/campaigns/c2/promotions"):
            return httpx.Response(200, json={"data": [], "total": 0})
        if path.endswith("/campaigns/c2/promotions/p1"):
            return httpx.Response(200, json={"campaignId": "c2", "promotionId": "p1"})
        coupon_id = path.rsplit("/", 1)[-1]
        if coupon_id == "missing":
            return httpx.Response(404, json={"detail": "sensitive coupon response"})
        return httpx.Response(
            200,
            json={
                "couponId": coupon_id,
                "enabled": True,
                "type": "single_code",
                "singleCode": "sensitive single code",
                "couponCodes": ["sensitive code"],
                "totalCodesCount": 1,
                "redemptionLimits": {"perCustomer": 1, "couponCode": "sensitive nested code"},
            },
        )

    async with mounted_mock(dispatch) as (client, _):
        blank = await client.post("/api/promotions/campaign", json={"promotionId": "p1"})
        empty = await client.post("/api/promotions/coupons")
        assert blank.json() == {"promotionId": "p1", "commercial": {}}
        assert empty.json() == {"coupons": [], "couponErrors": []}
        assert calls == []

        partial = await client.post(
            "/api/promotions/campaign", json={"promotionId": "p1", "campaignId": "c1"}
        )
        assert partial.status_code == 200
        assert all(fragment not in partial.text for fragment in ("sensitive", "foreign"))
        commercial = partial.json()["commercial"]
        assert "campaignError" in commercial
        assert "assignmentsError" in commercial
        assert commercial["assignmentsTotal"] == 3
        assert commercial["assignments"] == [{"campaignId": "c1", "promotionId": "p1", "rank": 0}]
        assert commercial["assignment"]["coupons"] == ["coupon1"]
        assert commercial["customerGroups"] == [
            {"id": "Registered", "description": "Registered", "type": "system"},
            {"id": "VIP", "description": "VIP"},
        ]
        assert "customerGroupError" in commercial

        complete = await client.post(
            "/api/v1/promotions/campaign", json={"promotionId": "p1", "campaignId": "c2"}
        )
        assert complete.json()["commercial"]["customerGroups"][0]["implicitDefault"] is True
        coupons = await client.post(
            "/api/promotions/coupons",
            json={
                "couponIds": [" coupon1 ", "", "coupon1", "missing", *[f"c{i}" for i in range(7)]]
            },
        )
        assert coupons.status_code == 200
        assert "sensitive" not in coupons.text
        documents = coupons.json()
        assert len([path for path in calls if "/coupons/" in path]) == 8
        assert len(documents["coupons"]) == 7
        assert documents["coupons"][0]["redemptionLimits"] == {"perCustomer": 1}
        assert documents["couponErrors"][0].startswith("missing:")
        assert "first 8 unique coupons" in documents["couponErrors"][1]
