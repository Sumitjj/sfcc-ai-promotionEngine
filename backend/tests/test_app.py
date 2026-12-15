import asyncio
import json
import re
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI, HTTPException
from starlette.responses import StreamingResponse

from app.config import Settings
from app.main import create_app


@pytest.fixture
def app(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> FastAPI:
    monkeypatch.chdir(tmp_path)
    return create_app(Settings(environment="testing", log_level="INFO"))


@pytest_asyncio.fixture
async def client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        yield client


@pytest.mark.asyncio
async def test_health_and_http_client_lifespan(app: FastAPI, client: httpx.AsyncClient) -> None:
    async with app.router.lifespan_context(app):
        upstream = app.state.http_client
        assert isinstance(upstream, httpx.AsyncClient)
        assert not upstream.is_closed
        for path, state in (("/healthz", "ok"), ("/livez", "alive"), ("/readyz", "ready")):
            response = await client.get(path)
            assert response.status_code == 200
            assert response.json() == {"status": state}
            assert re.fullmatch(r"[a-f0-9]{32}", response.headers["X-Request-ID"])
    assert upstream.is_closed
    assert app.state.http_client is None


@pytest.mark.asyncio
async def test_readiness_without_startup(client: httpx.AsyncClient) -> None:
    response = await client.get("/readyz")
    assert response.status_code == 503
    assert response.json() == {"status": "not_ready"}
    assert (await client.get("/livez")).status_code == 200


@pytest.mark.asyncio
async def test_request_id_is_forwarded_or_replaced(client: httpx.AsyncClient) -> None:
    response = await client.get("/healthz", headers={"X-Request-ID": "proxy.123"})
    assert response.headers["X-Request-ID"] == "proxy.123"
    for headers in [
        [("X-Request-ID", "invalid value")],
        [("X-Request-ID", "a" * 65)],
        [("X-Request-ID", "one"), ("X-Request-ID", "two")],
    ]:
        response = await client.get("/healthz", headers=headers)
        assert re.fullmatch(r"[a-f0-9]{32}", response.headers["X-Request-ID"])


@pytest.mark.asyncio
async def test_not_found_and_wrong_method_preserve_safe_http_metadata(
    client: httpx.AsyncClient,
) -> None:
    request_id = "missing-route"
    missing = await client.get("/api/promotions/missing", headers={"X-Request-ID": request_id})
    method = await client.post("/healthz")
    assert missing.status_code == 404
    assert missing.json() == {"code": "not_found", "error": "Not found", "requestId": request_id}
    assert missing.headers["X-Request-ID"] == request_id
    assert method.status_code == 405
    assert method.headers["Allow"] == "GET"


@pytest.mark.asyncio
async def test_validation_and_framework_errors_hide_private_details(
    app: FastAPI, client: httpx.AsyncClient
) -> None:
    @app.get("/__test/typed")
    async def typed(count: int) -> dict[str, int]:
        return {"count": count}

    @app.get("/__test/denied")
    async def denied() -> None:
        raise HTTPException(
            401,
            detail="private-auth-detail",
            headers={"WWW-Authenticate": "Bearer", "X-Private": "private-value"},
        )

    invalid = await client.get("/__test/typed", params={"count": "private-user-input"})
    blocked = await client.get("/__test/denied")
    assert invalid.status_code == 422
    assert invalid.json() == {
        "code": "validation_error",
        "error": "Request validation failed",
        "requestId": invalid.headers["X-Request-ID"],
    }
    assert blocked.status_code == 401
    assert blocked.headers["WWW-Authenticate"] == "Bearer"
    assert "X-Private" not in blocked.headers
    assert "private-auth-detail" not in blocked.text


@pytest.mark.asyncio
async def test_unexpected_error_is_sanitized_in_response_and_logs(
    app: FastAPI, client: httpx.AsyncClient, capsys: pytest.CaptureFixture[str]
) -> None:
    @app.get("/__test/failure/{value}")
    async def fail(value: str) -> None:
        raise RuntimeError(value)

    response = await client.get(
        "/__test/failure/private-path-value?token=private-query-value",
        headers={"Authorization": "Bearer private-header-value", "X-Request-ID": "incident-1"},
    )
    assert response.status_code == 500
    assert response.json() == {
        "code": "internal_error",
        "error": "Internal server error",
        "requestId": "incident-1",
    }
    output = capsys.readouterr().out
    assert "private-" not in response.text + output
    events = [json.loads(line) for line in output.splitlines()]
    failed = next(event for event in events if event["event"] == "request_failed")
    completed = next(event for event in events if event["event"] == "request_completed")
    assert failed["request_id"] == completed["request_id"] == "incident-1"
    assert completed["status"] == 500
    assert completed["route"] == "/__test/failure/{value}"


@pytest.mark.asyncio
async def test_a_committed_stream_failure_does_not_expose_exception(
    app: FastAPI, client: httpx.AsyncClient
) -> None:
    async def chunks() -> AsyncIterator[str]:
        yield "first frame"
        raise RuntimeError("private-stream-error")

    @app.get("/__test/stream")
    async def stream() -> StreamingResponse:
        return StreamingResponse(chunks())

    with pytest.raises(RuntimeError, match="^Response stream failed$"):
        await client.get("/__test/stream")


@pytest.mark.asyncio
async def test_correlation_ids_stay_separate_across_overlapping_requests(
    app: FastAPI, client: httpx.AsyncClient, capsys: pytest.CaptureFixture[str]
) -> None:
    entered = asyncio.Event()
    release = asyncio.Event()

    @app.get("/__test/hold")
    async def hold() -> None:
        entered.set()
        await release.wait()

    async with asyncio.timeout(5), asyncio.TaskGroup() as group:
        held = group.create_task(client.get("/__test/hold", headers={"X-Request-ID": "first"}))
        await entered.wait()
        other = await client.get("/healthz", headers={"X-Request-ID": "second"})
        release.set()

    assert held.result().headers["X-Request-ID"] == "first"
    assert other.headers["X-Request-ID"] == "second"
    events = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [(event["route"], event["request_id"]) for event in events] == [
        ("/healthz", "second"),
        ("/__test/hold", "first"),
    ]


@pytest.mark.asyncio
async def test_local_loopback_reads_defaults_without_a_login_token(tmp_path: Path) -> None:
    settings = Settings.model_validate(
        {
            "environment": "local",
            "sfcc": {
                "site": {
                    "short_code": "mock0001",
                    "organization_id": "f_ecom_mock_s01",
                    "site_id": "RefArch",
                },
                "reader": {"client_id": "read-id", "client_secret": "fixture"},
            },
        }
    )
    app = create_app(settings, transport=httpx.MockTransport(lambda request: httpx.Response(500)))

    async def defaults_from(host: str) -> httpx.Response:
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app, client=(host, 50000)),
                base_url="http://test",
            ) as local_client,
        ):
            return await local_client.get("/api/defaults")

    allowed = await defaults_from("127.0.0.1")
    assert allowed.status_code == 200
    assert allowed.json()["siteId"] == "RefArch"
    refused = await defaults_from("10.1.1.8")
    assert refused.status_code == 503
