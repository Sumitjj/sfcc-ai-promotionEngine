"""Business Manager service authentication and the read-only chat adapter."""

import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from inspect import isawaitable
from time import time

import httpx
import pytest

from app.bm_auth import canonical, sign
from app.config import Settings
from app.main import create_app

pytestmark = pytest.mark.asyncio

SECRET = "test-bm-secret"
SITE = "RefArch"
ORG = "f_ecom_mock_s01"
USER = "merchant"
CONVERSATION = "conversation-1"
TARGET = f"/pricing/promotions/v1/organizations/{ORG}/promotions"
SALE = {
    "id": "SALE-01",
    "name": "Été <img src=x onerror=alert(1)>",
    "enabled": True,
    "promotionClass": "order",
    "archived": False,
    "c_channel": "web",
}
ROWS = [
    {
        "id": "SALE-01",
        "name": {"default": SALE["name"], "fr-FR": "soldes"},
        "enabled": True,
        "promotionClass": "order",
        "archived": False,
        "c_channel": "web",
        "singleCode": "PRIVATE",
        "c_clientSecret": "PRIVATE",
    },
    {"id": "OFF-01", "name": {"default": "Été"}, "enabled": False, "promotionClass": "order"},
    {"id": "SHIP-01", "name": {"default": "Été"}, "enabled": True, "promotionClass": "shipping"},
]


@dataclass(frozen=True)
class Harness:
    http: httpx.AsyncClient
    calls: list[httpx.Request]


def salesforce(request: httpx.Request) -> httpx.Response:
    if request.method in {"PUT", "PATCH", "DELETE"}:
        raise AssertionError(
            f"Business Manager chat issued a write: {request.method} {request.url}"
        )
    if request.url.path == TARGET and request.method == "POST":
        return httpx.Response(200, json={"hits": ROWS, "total": len(ROWS), "offset": 0})
    if request.url.path == f"{TARGET}/SALE-01" and request.method == "GET":
        return httpx.Response(200, json=ROWS[0])
    raise AssertionError(f"Unexpected SCAPI method or URL: {request.method} {request.url}")


@asynccontextmanager
async def harness(
    *, secret: str = SECRET, post_rate: int = 60, allowed_sites: str = ""
) -> AsyncIterator[Harness]:
    calls: list[httpx.Request] = []

    async def dispatch(request: httpx.Request) -> httpx.Response:
        if request.url.host == "account.demandware.com":
            assert b"sfcc.promotions.rw" not in request.content
            return httpx.Response(200, json={"access_token": "fixture-token", "expires_in": 300})
        calls.append(request)
        response = salesforce(request)
        return await response if isawaitable(response) else response

    app = create_app(
        Settings.model_validate(
            {
                "environment": "testing",
                "identity": None,
                "gemini": None,
                "mutation_journal": None,
                "frontend_dir": None,
                "bm_shared_secret": secret,
                "bm_allowed_sites": allowed_sites,
                "post_rate_per_minute": post_rate,
                "sfcc": {
                    "site": {"short_code": "mock0001", "organization_id": ORG, "site_id": SITE},
                    "reader": {"client_id": "read-fixture", "client_secret": "fixture-value"},
                },
                "sfcc_transport": {"attempts": 1},
            }
        ),
        transport=httpx.MockTransport(dispatch),
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as http,
    ):
        yield Harness(http, calls)


def chat_bytes(
    message: str,
    *,
    site: str = SITE,
    environment: str = "testing",
    user: str = USER,
    conversation: str = CONVERSATION,
    nonce: str = "nonce-1",
    timestamp: str | None = None,
    secret: str = SECRET,
    signature: str | None = None,
    extra: dict[str, object] | None = None,
) -> tuple[bytes, dict[str, str]]:
    body: dict[str, object] = {
        "message": message,
        "conversationId": conversation,
        "context": {
            "siteId": site,
            "environment": environment,
            "locale": "default",
            "bmUser": user,
        },
    }
    if extra:
        body.update(extra)
    raw = json.dumps(body, separators=(",", ":")).encode()
    issued = str(int(time())) if timestamp is None else timestamp
    digest = signature or sign(secret, canonical(issued, nonce, site, user, conversation, raw))
    return raw, {
        "X-BM-Timestamp": issued,
        "X-BM-Nonce": nonce,
        "X-BM-Signature": digest,
        "X-Request-ID": "bm-chat-test",
        "Content-Type": "application/json",
    }


def health_headers(
    *,
    site: str = SITE,
    user: str = USER,
    nonce: str = "health-1",
    timestamp: str | None = None,
    secret: str = SECRET,
    signature: str | None = None,
) -> dict[str, str]:
    issued = str(int(time())) if timestamp is None else timestamp
    digest = signature or sign(secret, canonical(issued, nonce, site, user, "", b""))
    return {
        "X-BM-Timestamp": issued,
        "X-BM-Nonce": nonce,
        "X-BM-Signature": digest,
        "X-BM-Site": site,
        "X-BM-User": user,
        "X-BM-Conversation": "",
        "X-Request-ID": "bm-health-test",
    }


async def test_health_reports_configured_site_and_environment() -> None:
    async with harness() as work:
        response = await work.http.get(
            "/api/v1/bm/promotion-assistant/health", headers=health_headers(site="OtherSite")
        )
        assert response.status_code == 200
        assert response.json() == {
            "status": "ok",
            "site": SITE,
            "environment": "testing",
            "model": "deterministic",
        }
        assert work.calls == []
        missing = await work.http.get(
            "/api/bm/promotion-assistant/health", headers=health_headers()
        )
        assert missing.status_code == 404


async def test_health_rejects_bad_stale_and_replayed_signatures() -> None:
    async with harness() as work:
        bad = await work.http.get(
            "/api/v1/bm/promotion-assistant/health",
            headers=health_headers(nonce="bad-nonce", signature="ab" * 32),
        )
        assert bad.status_code == 401
        assert bad.json()["code"] == "unauthorized"
        stale = await work.http.get(
            "/api/v1/bm/promotion-assistant/health",
            headers=health_headers(nonce="stale-nonce", timestamp=str(int(time()) - 120)),
        )
        assert stale.status_code == 401
        headers = health_headers(nonce="replay-nonce")
        assert (
            await work.http.get("/api/v1/bm/promotion-assistant/health", headers=headers)
        ).status_code == 200
        replay = await work.http.get("/api/v1/bm/promotion-assistant/health", headers=headers)
        assert replay.status_code == 401


async def test_chat_requires_the_configured_site_and_environment() -> None:
    async with harness() as work:
        wrong_site, headers = chat_bytes("list promotions", site="OtherSite", nonce="site-nonce")
        denied = await work.http.post(
            "/api/v1/bm/promotion-assistant/chat", content=wrong_site, headers=headers
        )
        assert denied.status_code == 403
        assert denied.json()["code"] == "forbidden"
        wrong_env, env_headers = chat_bytes(
            "list promotions", environment="production", nonce="env-nonce"
        )
        mismatch = await work.http.post(
            "/api/v1/bm/promotion-assistant/chat", content=wrong_env, headers=env_headers
        )
        assert mismatch.status_code == 403
        assert work.calls == []


async def test_list_returns_a_table_and_a_delete_request_does_not_write() -> None:
    async with harness() as work:
        raw, headers = chat_bytes(
            "list enabled order promotions",
            nonce="list-nonce",
            extra={"confirmationChoice": "confirm"},
        )
        listed = await work.http.post(
            "/api/v1/bm/promotion-assistant/chat", content=raw, headers=headers
        )
        assert listed.status_code == 200
        payload = listed.json()
        assert payload["blocks"][0]["type"] == "table"
        assert payload["blocks"][0]["rows"] == [SALE]
        assert payload["verified"] is True
        assert "PRIVATE" not in listed.text
        assert work.calls[0].method == "POST"
        assert work.calls[0].headers["correlation-id"] == "bm-chat-test"

        delete_raw, delete_headers = chat_bytes("delete promotion SALE-01", nonce="delete-nonce")
        deleted = await work.http.post(
            "/api/v1/bm/promotion-assistant/chat", content=delete_raw, headers=delete_headers
        )
        assert deleted.status_code == 200
        assert "does not make changes" in deleted.json()["reply"]
        assert deleted.json()["blocks"] == []
        assert [call.method for call in work.calls] == ["POST"]


async def test_detail_button_reads_one_promotion() -> None:
    async with harness() as work:
        raw, headers = chat_bytes("Show details for promotion SALE-01", nonce="detail-nonce")
        detail = await work.http.post(
            "/api/v1/bm/promotion-assistant/chat", content=raw, headers=headers
        )
        assert detail.status_code == 200
        block = detail.json()["blocks"][0]
        assert block["type"] == "detail"
        assert block["promotion"]["id"] == "SALE-01"
        assert block["promotion"]["name"] == SALE["name"]
        assert "PRIVATE" not in detail.text
        assert [call.method for call in work.calls] == ["GET"]


async def test_missing_secret_and_rate_limit_fail_closed() -> None:
    async with harness(secret="") as work:
        unavailable = await work.http.get(
            "/api/v1/bm/promotion-assistant/health", headers=health_headers()
        )
        assert unavailable.status_code == 503
        assert unavailable.json()["code"] == "bm_not_configured"
    async with harness(post_rate=1) as limited:
        first, first_headers = chat_bytes("help", nonce="rate-1")
        second, second_headers = chat_bytes("help", nonce="rate-2")
        assert (
            await limited.http.post(
                "/api/v1/bm/promotion-assistant/chat", content=first, headers=first_headers
            )
        ).status_code == 200
        again = await limited.http.post(
            "/api/v1/bm/promotion-assistant/chat", content=second, headers=second_headers
        )
        assert again.status_code == 429
        assert again.json()["code"] == "rate_limited"
