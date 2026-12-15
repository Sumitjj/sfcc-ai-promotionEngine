"""Serve the existing browser bundle with a read-only, loopback-only SCAPI fixture."""

import argparse
from pathlib import Path

import httpx
import uvicorn
from fastapi import Request

from app.api.deps import READ, Access, get_access
from app.config import Settings
from app.main import create_app

_SITE = "Fixture"
_ORG = "f_ecom_mock_s01"
_SHORT_CODE = "mock0001"
_PROMOTIONS = [
    {
        "id": "fixture-spring",
        "name": {"default": "Spring Fixture"},
        "enabled": True,
        "promotionClass": "order",
        "c_offerType": "spring",
    },
    {
        "id": "fixture-fall",
        "name": {"default": "Fall Fixture"},
        "enabled": False,
        "promotionClass": "product",
    },
]


def _mock(request: httpx.Request) -> httpx.Response:
    if request.url.host == "account.demandware.com" and request.method == "POST":
        return httpx.Response(200, json={"access_token": "fixture", "expires_in": 300})
    assert request.url.host == f"{_SHORT_CODE}.api.commercecloud.salesforce.com"
    assert request.url.params["siteId"] == _SITE
    target = request.url.path.rsplit("/", 1)[-1]
    if request.method == "POST" and target == "promotions":
        return httpx.Response(200, json={"hits": _PROMOTIONS, "total": 2, "offset": 0})
    if request.method == "GET":
        for promotion in _PROMOTIONS:
            if promotion["id"] == target:
                return httpx.Response(200, json=promotion)
        return httpx.Response(404)
    raise AssertionError("Unexpected write or nonfixture operation")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8786)
    args = parser.parse_args()
    settings = Settings(
        _env_file=None,
        environment="testing",
        frontend_dir=Path(__file__).resolve().parents[1] / "public",
        identity=None,
        gemini=None,
        redis_url=None,
        rag_database_url=None,
        mutation_journal=None,
        otlp_trace_endpoint=None,
        sfcc={
            "site": {"short_code": _SHORT_CODE, "organization_id": _ORG, "site_id": _SITE},
            "reader": {"client_id": "fixture", "client_secret": "fixture"},
            "writer": None,
        },
    )
    app = create_app(settings, transport=httpx.MockTransport(_mock))

    async def fixture_access(request: Request) -> Access:
        return Access(
            request.app.state.scapi,
            "browser-fixture",
            "reader",
            frozenset({READ}),
            f"{_ORG}/{_SITE}",
        )

    app.dependency_overrides[get_access] = fixture_access
    uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False, proxy_headers=False)


if __name__ == "__main__":
    main()
