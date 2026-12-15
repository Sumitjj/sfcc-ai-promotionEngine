import asyncio
import socket

import httpx
import pytest
import uvicorn

from app.api.deps import READ, Access, get_access
from app.config import Settings
from app.integrations.sfcc.client import ScapiClient
from app.main import create_app


@pytest.mark.asyncio
async def test_http_stream_flushes_and_disconnect_cancels_salesforce() -> None:
    entered, cancelled = asyncio.Event(), asyncio.Event()

    async def dispatch(request: httpx.Request) -> httpx.Response:
        if request.url.host == "account.demandware.com":
            return httpx.Response(200, json={"access_token": "fixture", "expires_in": 300})
        assert request.url.host == "mock0001.api.commercecloud.salesforce.com"
        entered.set()
        try:
            await asyncio.Future[None]()
        finally:
            cancelled.set()
        raise AssertionError("The mock request must be cancelled")

    settings = Settings.model_validate(
        {
            "sfcc": {
                "site": {
                    "short_code": "mock0001",
                    "organization_id": "f_ecom_mock_s01",
                    "site_id": "Site",
                },
                "reader": {"client_id": "reader", "client_secret": "fixture"},
            },
        }
    )
    app = create_app(settings, transport=httpx.MockTransport(dispatch))

    async def access() -> Access:
        scapi = app.state.scapi
        assert isinstance(scapi, ScapiClient)
        return Access(scapi, "network-test", "actor", frozenset({READ}), "f_ecom_mock_s01/Site")

    app.dependency_overrides[get_access] = access
    ready = asyncio.Event()

    class TestServer(uvicorn.Server):
        async def startup(self, sockets: list[socket.socket] | None = None) -> None:
            await super().startup(sockets)
            ready.set()

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = TestServer(uvicorn.Config(app, access_log=False, log_level="warning"))
        task = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(5):
                await ready.wait()
                assert server.started
                async with httpx.AsyncClient(
                    base_url=f"http://127.0.0.1:{port}", trust_env=False
                ) as client:
                    async with client.stream(
                        "POST",
                        "/api/chat/stream",
                        json={"message": "List all promotions", "sessionId": "network-test"},
                    ) as stream:
                        assert stream.headers["content-type"].startswith("text/event-stream")
                        assert stream.headers["x-accel-buffering"] == "no"
                        frames = stream.aiter_lines()
                        assert await anext(frames) == "event: status"
                        await entered.wait()
                    await cancelled.wait()
                    history = await client.get("/api/chat/history?sessionId=network-test")
                    assert history.json()["turns"] == []
        finally:
            server.should_exit = True
            await asyncio.wait_for(task, 5)
