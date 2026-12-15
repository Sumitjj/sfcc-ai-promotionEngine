import httpx
import pytest

from app.config import Settings
from app.integrations.sfcc import wire as w
from app.integrations.sfcc.adapters import Promotions, collect
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.errors import ScapiError
from app.main import create_app


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("second", "complete", "reason"),
    [
        ({"hits": [{"id": "p2"}], "offset": 1, "total": 2}, True, None),
        ({"hits": [{"id": "p1"}], "offset": 1, "total": 2}, False, "duplicate_rows"),
        ({"hits": [], "offset": 1, "total": 2}, False, "short_collection"),
        ({"hits": [{"id": "p2"}], "offset": 0, "total": 2}, False, "inconsistent_page"),
        (None, False, "unavailable"),
    ],
)
async def test_collect_reports_snapshot_completeness(
    second: dict[str, object] | None,
    complete: bool,
    reason: str | None,
) -> None:
    offsets: list[int] = []

    async def fetch(offset: int, limit: int) -> w.SearchPage[w.Promotion]:
        assert limit == 1
        offsets.append(offset)
        if offset == 0:
            return w.SearchPage[w.Promotion](hits=[w.Promotion(id="p1")], offset=0, total=2)
        if second is None:
            raise ScapiError("unavailable", "promotionsSearch")
        return w.SearchPage[w.Promotion].model_validate(second)

    result = await collect(fetch, lambda row: row.id, limit=1)
    assert offsets == [0, 1]
    assert result.total == 2
    assert [row.id for row in result.records] == (["p1", "p2"] if complete else ["p1"])
    assert result.complete is complete
    assert result.reason == reason


@pytest.mark.asyncio
async def test_lifespan_owns_scapi_pool_and_does_not_authenticate_on_startup() -> None:
    calls: list[httpx.Request] = []

    def dispatch(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.url.host == "account.demandware.com":
            return httpx.Response(200, json={"access_token": "fixture", "expires_in": 300})
        return httpx.Response(200, json={"id": "p1"})

    config = Settings.model_validate(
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
    app = create_app(config, transport=httpx.MockTransport(dispatch))
    assert app.state.scapi is None
    async with app.router.lifespan_context(app):
        assert calls == []
        client = app.state.http_client
        scapi = getattr(app.state, "scapi", None)
        assert isinstance(scapi, ScapiClient)
        assert (await Promotions(scapi, "req-1").get("p1")).id == "p1"
        assert len(calls) == 2
        assert calls[-1].headers["correlation-id"] == "req-1"
    assert client.is_closed
    assert app.state.scapi is None
