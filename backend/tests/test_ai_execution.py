import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from pydantic import SecretStr

from app.ai.advanced import PromotionIntelligence
from app.ai.examples import ExampleMemory
from app.ai.planner import AttributeRegistry, Field, FieldKind
from app.ai.provider import GeminiProvider, GeminiSettings
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.config import Credentials, Site, TransportPolicy
from app.integrations.sfcc.oauth import AccountManager
from app.services.chat import ChatContext, ChatResult, ChatScope, ChatService

PROMOTIONS = [
    {
        "id": "p1",
        "enabled": True,
        "promotionClass": "order",
        "c_offerType": "cashback",
        "startDate": "2020-01-01T00:00:00+00:00",
        "endDate": "2099-01-01T00:00:00+00:00",
    },
    {
        "id": "p2",
        "enabled": True,
        "promotionClass": "shipping",
        "c_offerType": "fill the bag",
        "startDate": "2099-01-01T00:00:00+00:00",
        "endDate": "2100-01-01T00:00:00+00:00",
    },
    {
        "id": "p3",
        "enabled": False,
        "promotionClass": "product",
        "startDate": "2010-01-01T00:00:00+00:00",
        "endDate": "2011-01-01T00:00:00+00:00",
    },
]


@asynccontextmanager
async def fixture(
    proposal: dict[str, object] | None = None,
    promotions: list[dict[str, object]] | None = None,
    examples: ExampleMemory | None = None,
) -> AsyncIterator[tuple[ChatService, ChatContext, list[httpx.Request]]]:
    requests: list[httpx.Request] = []

    def dispatch(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if request.url.host == "generativelanguage.googleapis.com":
            assert request.headers["x-goog-api-key"] == "fixture-only"
            sent = json.loads(request.content)
            assert sent["generationConfig"]["responseMimeType"] == "application/json"
            assert "tools" not in sent
            return httpx.Response(
                200,
                json={
                    "candidates": [
                        {
                            "finishReason": "STOP",
                            "content": {"parts": [{"text": json.dumps(proposal)}]},
                        }
                    ],
                    "usageMetadata": {"promptTokenCount": 13, "candidatesTokenCount": 8},
                },
            )
        if request.url.host == "account.demandware.com":
            return httpx.Response(200, json={"access_token": "fixture", "expires_in": 300})
        catalog = promotions if promotions is not None else PROMOTIONS
        assert request.url.host == "abcde123.api.commercecloud.salesforce.com"
        assert request.url.params["siteId"] == "RefArch"
        if request.method == "POST":
            body = json.loads(request.content)
            for resource, key in (("campaigns", "campaignId"), ("coupons", "couponId")):
                if f"/pricing/{resource}/" in request.url.path:
                    mandatory = (
                        {"type": "single_code", "enabled": True, "singleCode": "private-fixture"}
                        if resource == "coupons"
                        else {}
                    )
                    return httpx.Response(
                        200,
                        json={
                            "total": 2,
                            "offset": body["offset"],
                            "hits": [
                                {
                                    **mandatory,
                                    key: f"{resource}-available",
                                    "description": "spring",
                                },
                                {**mandatory, key: f"{resource}-unknown"},
                            ],
                        },
                    )
            hits = catalog
            if term := body["query"].get("termQuery"):
                hits = [hit for hit in hits if hit.get(term["fields"][0]) in term["values"]]
            return httpx.Response(
                200,
                json={
                    "total": len(hits),
                    "offset": body["offset"],
                    "hits": hits[body["offset"] : body["offset"] + body["limit"]],
                },
            )
        assert request.method == "GET"
        if request.url.path.endswith("/p1/discount-rule"):
            return httpx.Response(
                200, json={"promotionRule": {"discount": {"type": "percentage", "percentage": 10}}}
            )
        row = next(item for item in catalog if item["id"] == request.url.path.split("/")[-1])
        return httpx.Response(200, json=row)

    creds = Credentials.model_validate({"client_id": "read", "client_secret": "fixture"})
    site = Site(short_code="abcde123", organization_id="f_ecom_zzzz_001", site_id="RefArch")
    async with httpx.AsyncClient(transport=httpx.MockTransport(dispatch)) as http:
        scapi = ScapiClient(http, AccountManager(http, site, creds), site, TransportPolicy())
        provider = (
            GeminiProvider(http, GeminiSettings(api_key=SecretStr("fixture-only")))
            if proposal
            else None
        )
        registry = AttributeRegistry([Field("c_offerType", FieldKind.STRING)])
        yield (
            ChatService(advanced=PromotionIntelligence(registry, provider, examples)),
            ChatContext(ChatScope("actor", "f_ecom_zzzz_001/RefArch"), scapi, "req-1"),
            requests,
        )


async def turn(chat: ChatService, context: ChatContext, text: str) -> dict[str, Any]:
    async for event in chat.stream_turn(context, text, "gemini_session"):
        if isinstance(event, ChatResult):
            return event.payload()
    raise AssertionError("Missing chat result")


@pytest.mark.asyncio
async def test_gemini_typed_fallback_executes_only_validated_scapi_plan() -> None:
    proposal = {
        "needs_clarification": False,
        "plan": {
            "intent": "PROMOTION_SEARCH",
            "nodes": [
                {"kind": "comparison", "field": "enabled", "op": "equals", "value": True},
                {
                    "kind": "comparison",
                    "field": "c_offerType",
                    "op": "equals",
                    "value": "cashback",
                },
                {"kind": "and", "children": [0, 1]},
            ],
        },
    }
    async with fixture(proposal) as (chat, ctx, served):
        result = await turn(chat, ctx, "Which enabled promotions offer cashback?")
        assert result["parseSource"] == "llm"
        assert result["verified"] is True, result
        assert [row["id"] for row in result["explorerHits"]] == ["p1"]
        assert result["catalogTotal"] == 3
        assert served[0].url.host == "generativelanguage.googleapis.com"
        instructions = json.loads(served[0].content)["systemInstruction"]["parts"][0]["text"]
        assert "class exclusive" in instructions
        assert "schedule active_now" in instructions
        assert "search_sfcc_promotions" not in instructions
        assert "ai_delete_promotion" not in instructions
        query_bodies = [
            json.loads(req.content)
            for req in served
            if req.url.host.startswith("abcde123") and req.method == "POST"
        ]
        assert query_bodies[0]["query"] == {
            "termQuery": {"fields": ["enabled"], "operator": "is", "values": [True]}
        }
        assert query_bodies[1]["query"] == {"matchAllQuery": {}}


@pytest.mark.asyncio
async def test_prompt_schedule_filters_live_promotions() -> None:
    proposal = {
        "needs_clarification": False,
        "plan": {
            "intent": "PROMOTION_SEARCH",
            "schedule": "active_now",
            "nodes": [{"kind": "comparison", "field": "enabled", "op": "equals", "value": True}],
        },
    }
    async with fixture(proposal) as (chat, ctx, _served):
        result = await turn(chat, ctx, "Which promotions are live in the store right now?")
        assert result["parseSource"] == "llm"
        assert [row["id"] for row in result["explorerHits"]] == ["p1"]


@pytest.mark.asyncio
async def test_open_ended_promotions_stay_in_an_active_list(tmp_path: Path) -> None:
    catalog = [
        {"id": "open", "enabled": True, "promotionClass": "order"},
        {
            "id": "ended",
            "enabled": True,
            "promotionClass": "order",
            "startDate": "2010-01-01",
            "endDate": "2011-01-01",
        },
        {"id": "off", "enabled": False, "promotionClass": "product"},
    ]
    memory = ExampleMemory(tmp_path / "examples.json")
    async with fixture(None, catalog, memory) as (chat, ctx, _served):
        result = await turn(chat, ctx, "active promotion list")
        assert [row["id"] for row in result["explorerHits"]] == ["open"]
        stored = json.loads((tmp_path / "examples.json").read_text(encoding="utf-8"))
        assert stored["examples"][0]["question"] == "active promotion list"
        assert stored["examples"][0]["plan"]["schedule"] == "active_now"


@pytest.mark.asyncio
async def test_next_question_receives_training_and_learned_examples(tmp_path: Path) -> None:
    proposal = {
        "needs_clarification": False,
        "plan": {
            "intent": "PROMOTION_SEARCH",
            "nodes": [
                {"kind": "comparison", "field": "enabled", "op": "equals", "value": True},
                {"kind": "comparison", "field": "c_offerType", "op": "equals", "value": "cashback"},
                {"kind": "and", "children": [0, 1]},
            ],
        },
    }
    memory = ExampleMemory(tmp_path / "examples.json")
    async with fixture(proposal, None, memory) as (chat, _ctx, served):
        await turn(chat, _ctx, "Which enabled promotions offer cashback?")
        sent = json.loads(next(req.content for req in served if "googleapis" in req.url.host))
        text = sent["contents"][0]["parts"][0]["text"]
        assert "running promotions" in text
        assert "verified_examples" in text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "plan",
    [
        {
            "intent": "PROMOTION_SEARCH",
            "nodes": [
                {
                    "kind": "comparison",
                    "field": "c_unregistered",
                    "op": "equals",
                    "value": "x",
                }
            ],
        },
        {"intent": "PROMOTION_DELETE", "entities": {"promotion_id": "p1"}},
        {"intent": "PROMOTION_DETAILS", "entities": {"promotion_id": "invented-id"}},
    ],
)
async def test_rejected_plan_and_write_suggestion_do_not_dispatch_scapi(
    plan: dict[str, object],
) -> None:
    async with fixture({"needs_clarification": False, "plan": plan}) as (chat, ctx, served):
        result = await turn(chat, ctx, "Explain or remove promotion p1")
        assert result["verified"] is False
        assert result["awaitingConfirmation"] is False
        assert [request.url.host for request in served] == ["generativelanguage.googleapis.com"]


@pytest.mark.asyncio
async def test_metadata_driven_multiword_query_marks_missing_values_partial() -> None:
    async with fixture() as (chat, ctx, _):
        result = await turn(
            chat, ctx, "how many promotion are not having the offer type as fill the bag"
        )
        assert result["returnedCount"] == 1
        assert result["verified"] is False
        assert "partial" in result["reply"]
        follow = await turn(chat, ctx, "now only the shipping ones")
        assert follow["returnedCount"] == 0
        other = ChatContext(ChatScope("other", ctx.scope.site), ctx.scapi, "req-2")
        unrelated = await turn(chat, other, "now only the shipping ones")
        assert "returnedCount" not in unrelated


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("resource", "intent"),
    [
        ("campaigns", "CAMPAIGN_SEARCH"),
        ("coupons", "COUPON_SEARCH"),
    ],
)
async def test_catalog_metadata_queries_filter_without_claiming_unknown_matches(
    resource: str, intent: str
) -> None:
    proposal = {
        "needs_clarification": False,
        "plan": {
            "intent": intent,
            "nodes": [
                {"kind": "comparison", "field": "description", "op": "equals", "value": "spring"}
            ],
        },
    }
    async with fixture(proposal) as (chat, ctx, served):
        complete = await turn(chat, ctx, f"list all {resource}")
        assert complete["verified"] is True
        assert f"Found 2 matching {resource}" in complete["reply"]
        limited = await turn(chat, ctx, f"Which {resource} are described as spring?")
        assert limited["parseSource"] == "llm"
        assert limited["verified"] is False
        assert f"Found 1 matching {resource}" in limited["reply"]
        assert "partial" in limited["reply"] and "-unknown" not in limited["reply"]
        assert "private-fixture" not in json.dumps(complete | limited)
        assert sum(f"/pricing/{resource}/" in request.url.path for request in served) == 2


@pytest.mark.asyncio
async def test_comparison_reads_only_two_bound_promotion_ids() -> None:
    proposal = {
        "needs_clarification": False,
        "plan": {
            "intent": "PROMOTION_COMPARISON",
            "entities": {"promotion_ids": ["p1", "p2"]},
            "evidence": ["promotionClass", "enabled"],
        },
    }
    async with fixture(proposal) as (chat, ctx, served):
        result = await turn(chat, ctx, "Compare p1 and p2")
        assert result["verified"] is True
        assert [row["id"] for row in result["explorerHits"]] == ["p1", "p2"]
        assert {
            request.url.path.rsplit("/", 1)[-1] for request in served if request.method == "GET"
        } == {"p1", "p2"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("percentage", "expected"),
    [
        (10, "10%"),
        (20, "does not match"),
    ],
)
async def test_rule_query_reads_structured_discount(percentage: int, expected: str) -> None:
    proposal = {
        "needs_clarification": False,
        "plan": {
            "intent": "PROMOTION_RULE_SEARCH",
            "entities": {"promotion_id": "p1"},
            "nodes": [
                {
                    "kind": "comparison",
                    "field": "discountPercentage",
                    "op": "equals",
                    "value": percentage,
                }
            ],
        },
    }
    async with fixture(proposal) as (chat, ctx, served):
        result = await turn(chat, ctx, f"Does the discount rule for p1 offer {percentage}%?")
        assert result["verified"] is True and expected in result["reply"]
        assert [
            request.url.path.rsplit("/", 1)[-1] for request in served if request.method == "GET"
        ] == ["discount-rule"]
