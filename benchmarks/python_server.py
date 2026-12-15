"""Loopback-only test server using the real app and an in-process upstream fixture."""

import json
import os
import socket
import sys
from pathlib import Path

import httpx
import uvicorn
from app.api.deps import READ, Access, get_access, request_id
from app.config import Settings
from app.integrations.sfcc.client import ScapiClient
from app.main import create_app
from fastapi import Request


def main(fixture_path: Path) -> None:
    fixture = json.loads(fixture_path.read_bytes())
    site = fixture["site"]
    org, site_id = site["organization_id"], site["site_id"]
    host = f"{site['short_code']}.api.commercecloud.salesforce.com"
    catalog = f"/pricing/promotions/v1/organizations/{org}/promotions"
    counts = dict.fromkeys(("oauth", "search", "detail", "unexpected"), 0)

    def encode(data: object) -> bytes:
        return json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode()

    oauth = encode(fixture["oauth"])
    details = {doc["id"]: encode(doc) for doc in fixture["promotions"]}
    searches = {page["offset"]: encode(page) for page in fixture["pages"]}

    def upstream(request: httpx.Request) -> httpx.Response:
        url = request.url
        try:
            assert url.scheme == "https"
            auth = request.headers["authorization"]
            if url.host == "account.demandware.com":
                assert url.path == "/dwsso/oauth2/access_token" and request.method == "POST"
                assert auth.startswith("Basic ")
                counts["oauth"] += 1
                content = oauth
            else:
                assert url.host == host and url.params.multi_items() == [("siteId", site_id)]
                assert auth == f"Bearer {fixture['oauth']['access_token']}"
                if request.method == "POST" and url.path == catalog:
                    body = json.loads(request.content)
                    assert body["limit"] == 50 and body["query"] == {"matchAllQuery": {}}
                    content = searches[body["offset"]]
                    counts["search"] += 1
                else:
                    assert request.method == "GET" and url.path.startswith(f"{catalog}/")
                    content = details[url.path.removeprefix(f"{catalog}/")]
                    counts["detail"] += 1
        except Exception:
            counts["unexpected"] += 1
            raise  # No fallback to a network transport.
        return httpx.Response(200, content=content, headers={"content-type": "application/json"})

    settings = Settings(
        _env_file=None,
        environment="testing",
        log_level="WARNING",
        sfcc={
            "site": site,
            "reader": {"client_id": "benchmark-client", "client_secret": "fixture-only"},
        },
        sfcc_transport={"concurrency": 8, "attempts": 1},
    )
    app = create_app(settings, transport=httpx.MockTransport(upstream))

    async def bench_access(request: Request) -> Access:
        client = request.app.state.scapi
        assert isinstance(client, ScapiClient)
        return Access(
            client, request_id(request), "fixture-reader", frozenset({READ}), f"{org}/{site_id}"
        )

    app.dependency_overrides[get_access] = bench_access

    @app.get("/__benchmark/stats")
    async def stats() -> dict[str, int]:
        return counts.copy()

    class Server(uvicorn.Server):
        async def startup(self, sockets=None) -> None:
            await super().startup(sockets)
            if self.started:
                print(
                    "BENCH_READY "
                    + json.dumps(
                        {
                            "port": listener.getsockname()[1],
                            "pid": os.getpid(),
                            "version": sys.version.split()[0],
                            "uvicorn": uvicorn.__version__,
                            "httpx": httpx.__version__,
                        }
                    ),
                    flush=True,
                )

    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        server = Server(
            uvicorn.Config(
                app,
                loop="asyncio",
                http="h11",
                lifespan="on",
                access_log=False,
                proxy_headers=False,
                server_header=True,
                timeout_keep_alive=5,
                workers=1,
            )
        )
        server.run(sockets=[listener])


if __name__ == "__main__":
    main(Path(sys.argv[1]))
