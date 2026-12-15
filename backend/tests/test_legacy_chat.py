import asyncio
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from inspect import isawaitable

import httpx
import pytest
from fastapi import FastAPI, Request
from starlette.types import Message, Scope

from app.api.deps import READ, Access, get_access
from app.config import Settings
from app.main import create_app
from app.services.chat import ChatService, ChatSessionStore

pytestmark = pytest.mark.asyncio

SESSION = "session-12345"
OTHER_SESSION = "other-session"
SITE = "RefArch"
ORG = "f_ecom_mock_s01"
TARGET = f"/pricing/promotions/v1/organizations/{ORG}/promotions"
SALE = {
    "id": "SALE-01",
    "name": {"default": "Été <img src=x onerror=alert(1)>", "fr-FR": "soldes"},
    "enabled": True,
    "promotionClass": "order",
    "archived": False,
    "c_channel": "web",
}
UPSTREAM_SALE = {**SALE, "singleCode": "PRIVATE", "c_clientSecret": "PRIVATE"}
ROWS = [
    UPSTREAM_SALE,
    {"id": "OFF-01", "name": {"default": "Été"}, "enabled": False, "promotionClass": "order"},
    {"id": "SHIP-01", "name": {"default": "Été"}, "enabled": True, "promotionClass": "shipping"},
]

type Upstream = Callable[[httpx.Request], httpx.Response | Awaitable[httpx.Response]]


@dataclass(frozen=True)
class Harness:
    app: FastAPI
    http: httpx.AsyncClient
    calls: list[httpx.Request]


def salesforce(request: httpx.Request) -> httpx.Response:
    if request.url.path == TARGET and request.method == "POST":
        assert json.loads(request.content)["query"] == {"matchAllQuery": {}}
        return httpx.Response(200, json={"hits": ROWS, "total": len(ROWS), "offset": 0})
    if request.url.path == f"{TARGET}/SALE-01" and request.method == "GET":
        return httpx.Response(200, json=UPSTREAM_SALE)
    if request.url.path == f"{TARGET}/MISSING" and request.method == "GET":
        return httpx.Response(404, text="PRIVATE upstream body")
    raise AssertionError(f"Unexpected SCAPI method or URL: {request.method} {request.url}")


@asynccontextmanager
async def harness(
    *, respond: Upstream = salesforce, service: ChatService | None = None
) -> AsyncIterator[Harness]:
    calls: list[httpx.Request] = []

    async def dispatch(request: httpx.Request) -> httpx.Response:
        if request.url.host == "account.demandware.com":
            assert request.method == "POST" and b"sfcc.promotions" in request.content
            assert b"sfcc.promotions.rw" not in request.content
            return httpx.Response(200, json={"access_token": "fixture-token", "expires_in": 300})
        assert request.url.host == "mock0001.api.commercecloud.salesforce.com"
        assert request.url.params["siteId"] == SITE
        assert request.headers["Authorization"] == "Bearer fixture-token"
        calls.append(request)
        response = respond(request)
        return await response if isawaitable(response) else response

    app = create_app(
        Settings.model_validate(
            {
                "environment": "testing",
                "identity": None,
                "mutation_journal": None,
                "frontend_dir": None,
                "sfcc": {
                    "site": {"short_code": "mock0001", "organization_id": ORG, "site_id": SITE},
                    "reader": {"client_id": "read-fixture", "client_secret": "fixture-value"},
                },
                "sfcc_transport": {"attempts": 1},
            }
        ),
        transport=httpx.MockTransport(dispatch),
    )

    async def test_access(request: Request) -> Access:
        return Access(
            scapi=request.app.state.scapi,
            request_id=request.state.request_id,
            subject=request.headers.get("X-Test-Subject", "merchant"),
            roles=frozenset({READ}) if request.headers.get("X-Test-Deny") is None else frozenset(),
            scope=request.headers.get("X-Test-Site", f"{ORG}/{SITE}"),
        )

    app.dependency_overrides[get_access] = test_access
    async with app.router.lifespan_context(app):
        if service is not None:
            app.state.chat = service
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as http:
            yield Harness(app, http, calls)


def parse_frames(text: str) -> list[tuple[str, dict[str, object]]]:
    assert text.endswith("\n\n")
    events = []
    for frame in text[:-2].split("\n\n"):
        event, data = frame.split("\n")
        assert event.startswith("event: ") and data.startswith("data: ")
        events.append((event[7:], json.loads(data[6:])))
    return events


async def test_count_question_with_existential_suffix_reaches_stream_result() -> None:
    async with harness() as work:
        stream = await work.http.post(
            "/api/chat/stream",
            json={
                "sessionId": SESSION,
                "message": "How many enabled order promotions are there?",
            },
        )
        event, result = parse_frames(stream.text)[-1]
        assert event == "result"
        assert result["returnedCount"] == 1
        assert result["catalogTotal"] == 3


async def test_search_sse_order_payloads_and_versioned_detail() -> None:
    async with harness() as work:
        stream = await work.http.post(
            "/api/chat/stream",
            headers={"X-Request-ID": "chat-search-id"},
            json={
                "message": "list enabled order promotions matching soldes",
                "sessionId": SESSION,
                "cacheEnabled": False,
                "sfccConfig": {"siteId": "attacker", "shortCode": "untrusted"},
                "pendingConfirmation": {"retainedIntent": {"statusFilter": "disabled"}},
            },
        )
        assert stream.status_code == 200
        assert stream.headers["content-type"] == "text/event-stream; charset=utf-8"
        assert stream.headers["cache-control"] == "no-store, no-transform"
        assert stream.headers["x-accel-buffering"] == "no"
        assert "content-length" not in stream.headers
        events = parse_frames(stream.text)
        assert events[:2] == [
            ("status", {"stage": "retrieving"}),
            ("catalog", {"explorerHits": [SALE], "catalogTotal": 3, "returnedCount": 1}),
        ]
        result = events[-1][1]
        assert events[-1][0] == "result"
        assert result["route"] == "direct_promotion_query"
        assert result["parseSource"] == "heuristic"
        assert result["sessionId"] == SESSION
        assert result["awaitingConfirmation"] is False
        assert result["verified"] is True
        assert result["explorerHits"] == [SALE]
        chunks = [payload["text"] for kind, payload in events[2:-1] if kind == "token"]
        assert len(chunks) == len(events) - 3
        assert "".join(str(chunk) for chunk in chunks) == result["reply"]
        assert work.calls[0].headers["correlation-id"] == "chat-search-id"

        detail = await work.http.post(
            "/api/v1/chat", json={"sessionId": SESSION, "message": "show promotion SALE-01"}
        )
        assert detail.status_code == 200
        reply = detail.json()["reply"]
        assert "Été" in reply
        assert "<img" not in reply
        assert "&lt;img" in reply
        assert detail.json()["explorerHits"] == [SALE]
        assert "catalogTotal" not in detail.json()
        history = (await work.http.get(f"/api/chat/history?sessionId={SESSION}")).json()
        assert [turn["role"] for turn in history["turns"]] == ["user", "model"] * 2
        assert history["turns"][-1] == {"role": "model", "text": reply}
        assert [request.method for request in work.calls] == ["POST", "GET"]


@pytest.mark.parametrize(
    ("body", "snippet"),
    [
        ({"message": "help"}, "I can read promotions"),
        ({"message": "list active promotions"}, "does not make changes"),
        ({"message": "list enabled disabled promotions"}, "does not make changes"),
        ({"message": "delete promotion SALE-01"}, "does not make changes"),
        (
            {
                "message": "Use enabled = true",
                "pendingConfirmation": {"phrase": "enabled", "retainedIntent": {"kind": "list"}},
                "confirmationChoice": {"attributeKey": "enabled", "value": True},
            },
            "no server-side confirmation",
        ),
    ],
)
async def test_nonreads_and_forged_confirmations_never_call_salesforce(
    body: dict[str, object], snippet: str
) -> None:
    async with harness() as work:
        response = await work.http.post("/api/chat/stream", json={"sessionId": "!", **body})
        events = parse_frames(response.text)
        assert events[0] == ("status", {"stage": "planning"})
        tokens = [str(payload["text"]) for kind, payload in events[1:-1] if kind == "token"]
        assert len(tokens) == len(events) - 2
        assert tokens and all(len(token) <= 48 for token in tokens)
        assert events[-1][0] == "result"
        result = events[-1][1]
        assert "".join(tokens) == result["reply"]
        assert snippet in str(result["reply"])
        session_id = result["sessionId"]
        assert isinstance(session_id, str) and len(session_id) == 36
        assert result["awaitingConfirmation"] is False
        assert result["verified"] is False
        assert work.calls == []


async def test_session_scope_clear_ttl_capacity_and_turn_limit() -> None:
    now = [0.0]
    store = ChatSessionStore(ttl_seconds=10, max_sessions=2, max_turns=4, clock=lambda: now[0])
    async with harness(service=ChatService(store=store)) as work:
        path = f"/api/chat/history?sessionId={SESSION}"
        blank: dict[str, object] = {"sessionId": SESSION, "turns": [], "pendingConfirmation": None}
        assert (await work.http.get("/api/chat/history?sessionId=bad!")).json() == {
            **blank,
            "sessionId": None,
        }
        assert (await work.http.post("/api/chat/clear")).json() == {"ok": True}
        for message in ["hi", "hello", "help"]:
            response = await work.http.post(
                "/api/chat", json={"sessionId": SESSION, "message": message}
            )
            assert response.status_code == 200
        for headers in [
            {"X-Test-Subject": "another-merchant"},
            {"X-Test-Site": f"{ORG}/AnotherSite"},
            {"X-Test-Site": f"{ORG}2/{SITE}"},
        ]:
            assert (await work.http.get(path, headers=headers)).json() == blank
            response = await work.http.post(
                "/api/chat/clear", headers=headers, json={"sessionId": SESSION}
            )
            assert response.json() == {"ok": True}
        data = (await work.http.get(path)).json()
        assert [turn["text"] for turn in data["turns"] if turn["role"] == "user"] == [
            "hello",
            "help",
        ]
        assert (await work.http.get(path, headers={"X-Test-Deny": "1"})).status_code == 403
        for identity in (OTHER_SESSION, "third-session"):
            await work.http.post("/api/chat", json={"sessionId": identity, "message": "help"})
        assert (await work.http.get(path)).json() == blank  # Oldest exchange was evicted.
        await work.http.post("/api/chat", json={"sessionId": SESSION, "message": "help"})
        now[0] = 9
        assert (await work.http.get(path)).json()["turns"]
        now[0] = 10
        assert (await work.http.get(path)).json() == blank  # Reading history did not renew TTL.
        await work.http.post("/api/chat", json={"sessionId": SESSION, "message": "help"})
        assert (await work.http.post("/api/v1/chat/clear", json={"sessionId": SESSION})).json() == {
            "ok": True
        }
        assert (await work.http.get(path)).json() == blank


async def test_partial_catalog_and_legacy_safe_errors() -> None:
    def incomplete(request: httpx.Request) -> httpx.Response:
        if request.url.path == TARGET:
            if json.loads(request.content)["offset"] == 0:
                return httpx.Response(200, json={"hits": [SALE], "total": 9, "offset": 0})
            return httpx.Response(200, json={"hits": [], "total": 9, "offset": 1})
        return salesforce(request)

    async with harness(respond=incomplete) as work:
        partial = (await work.http.post("/api/chat", json={"message": "count promotions"})).json()
        assert partial["catalogTotal"] == 9
        assert partial["returnedCount"] == 1
        assert partial["verified"] is False
        assert "partial" in partial["reply"]

        missing = {"message": "show promotion MISSING", "sessionId": SESSION}
        old = await work.http.post("/api/chat", json=missing)
        new = await work.http.post("/api/v1/chat", json=missing)
        streamed = await work.http.post("/api/chat/stream", json=missing)
        assert old.status_code == 500
        assert new.status_code == 404 and new.json()["code"] == "not_found"
        assert "error" in old.json() and "PRIVATE" not in old.text
        assert parse_frames(streamed.text) == [
            ("status", {"stage": "retrieving"}),
            ("error", {"error": "Promotion not found"}),
        ]
        assert (await work.http.get(f"/api/chat/history?sessionId={SESSION}")).json()["turns"] == []


async def test_stream_and_json_timeout_cancel_salesforce_without_storing_turn() -> None:
    cancelled = 0

    async def upstream(_: httpx.Request) -> httpx.Response:
        nonlocal cancelled
        try:
            await asyncio.Future[httpx.Response]()
        finally:
            cancelled += 1
        raise AssertionError("Unexpected upstream completion")

    async with harness(respond=upstream, service=ChatService(timeout_seconds=0.05)) as work:
        query = {"message": "list promotions", "sessionId": SESSION}
        async with asyncio.timeout(3):
            stream = await work.http.post("/api/chat/stream", json=query)
            versioned = await work.http.post("/api/v1/chat", json=query)
        assert stream.status_code == 200
        assert parse_frames(stream.text) == [
            ("status", {"stage": "retrieving"}),
            ("error", {"error": "Chat request timed out"}),
        ]
        assert versioned.status_code == 504 and versioned.json()["code"] == "timeout"
        assert cancelled == 2
        assert (await work.http.get(f"/api/chat/history?sessionId={SESSION}")).json()["turns"] == []


@pytest.mark.parametrize("spec", ["2.3", "2.4"])
async def test_asgi_flushes_status_and_disconnect_cancels_pending_read(spec: str) -> None:
    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def upstream(_: httpx.Request) -> httpx.Response:
        started.set()
        try:
            return await asyncio.Future[httpx.Response]()
        finally:
            cancelled.set()

    incoming: asyncio.Queue[Message] = asyncio.Queue()
    outgoing: asyncio.Queue[Message] = asyncio.Queue()
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": spec},
        "http_version": "1.1",
        "scheme": "http",
        "method": "POST",
        "path": "/api/chat/stream",
        "query_string": b"",
        "headers": [(b"content-type", b"application/json")],
    }
    incoming.put_nowait(
        {
            "type": "http.request",
            "body": json.dumps({"message": "list promotions", "sessionId": SESSION}).encode(),
            "more_body": False,
        }
    )
    async with harness(respond=upstream) as work, asyncio.timeout(3):
        async with asyncio.TaskGroup() as group:
            group.create_task(work.app(scope, incoming.get, outgoing.put))
            headers = await outgoing.get()
            status = await outgoing.get()
            assert headers["type"] == "http.response.start" and headers["status"] == 200
            assert status["more_body"] is True
            assert parse_frames(status["body"].decode()) == [("status", {"stage": "retrieving"})]
            await started.wait()
            assert outgoing.empty()  # No catalog, token, or result before the read completes.
            incoming.put_nowait({"type": "http.disconnect"})
            await cancelled.wait()
        assert outgoing.empty()  # Disconnect is not a terminal error frame.
        assert (await work.http.get(f"/api/chat/history?sessionId={SESSION}")).json()["turns"] == []


async def test_clear_during_completed_read_does_not_restore_history() -> None:
    started, release = asyncio.Event(), asyncio.Event()

    async def upstream(request: httpx.Request) -> httpx.Response:
        started.set()
        await release.wait()
        return salesforce(request)

    async with harness(respond=upstream) as work, asyncio.timeout(3):
        async with asyncio.TaskGroup() as group:
            pending = group.create_task(
                work.http.post(
                    "/api/chat", json={"message": "list promotions", "sessionId": SESSION}
                )
            )
            await started.wait()
            assert (await work.http.post("/api/chat/clear", json={"sessionId": SESSION})).is_success
            release.set()
        assert pending.result().json()["returnedCount"] == 3
        assert (await work.http.get(f"/api/chat/history?sessionId={SESSION}")).json()["turns"] == []
