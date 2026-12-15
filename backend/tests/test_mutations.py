import asyncio
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from time import time

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app.config import Settings
from app.guards import ActorRateLimit
from app.main import create_app

ISSUER = "https://issuer.example"
SCOPE = "f_ecom_mock_s01/Site"
BASE = {
    "promotion": {
        "promotionId": "p1",
        "name": "Summer",
        "enabled": True,
        "promotionClass": "order",
        "customAttributes": {"c_region": "West"},
    },
}


@dataclass
class Harness:
    client: httpx.AsyncClient
    key: rsa.RSAPrivateKey
    write_calls: list[tuple[str, object]]
    state: dict[str, object]
    outage: list[bool]

    def auth(
        self,
        subject: str = "operator",
        *,
        roles: list[str] | None = None,
        scope: str = SCOPE,
        aud: str = "promotion-app",
    ) -> dict[str, str]:
        token = jwt.encode(
            {
                "iss": ISSUER,
                "aud": aud,
                "sub": subject,
                "exp": int(time()) + 600,
                "iat": int(time()),
                "promotion_sites": {
                    scope: roles
                    if roles is not None
                    else [
                        "promotion:read",
                        "promotion:write",
                        "promotion:delete",
                    ]
                },
            },
            self.key,
            algorithm="RS256",
            headers={"kid": "test-key"},
        )
        return {"Authorization": f"Bearer {token}"}


@pytest.fixture(scope="module")
def signing_key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@asynccontextmanager
async def setup(
    tmp_path: Path, signing_key: rsa.RSAPrivateKey, *, limit: int | None = None
) -> AsyncIterator[Harness]:
    state: dict[str, object] = {}
    writes: list[tuple[str, object]] = []
    outage: list[bool] = []
    key = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(signing_key.public_key()))
    key["kid"] = "test-key"

    def mock(request: httpx.Request) -> httpx.Response:
        if request.url.host == "issuer.example":
            return httpx.Response(200, json={"keys": [key]})
        if request.url.host == "account.demandware.com":
            return httpx.Response(200, json={"access_token": "fixture", "expires_in": 300})
        assert request.url.host == "mock0001.api.commercecloud.salesforce.com"
        assert request.url.params["siteId"] == "Site"
        if request.method == "GET":
            return httpx.Response(200, json=state) if state else httpx.Response(404)
        document = json.loads(request.content) if request.content else None
        writes.append((request.method, document))
        if outage:
            raise httpx.ReadTimeout("fixture interrupted after dispatch")
        if request.method == "DELETE":
            state.clear()
            return httpx.Response(204)
        assert isinstance(document, dict)
        state.update(document)
        state["id"] = "p1"
        return httpx.Response(200, json=state)

    settings = Settings.model_validate(
        {
            "sfcc": {
                "site": {
                    "short_code": "mock0001",
                    "organization_id": "f_ecom_mock_s01",
                    "site_id": "Site",
                },
                "reader": {"client_id": "read-id", "client_secret": "fixture"},
                "writer": {"client_id": "write-id", "client_secret": "fixture"},
            },
            "identity": {
                "issuer": ISSUER,
                "jwks_url": f"{ISSUER}/jwks",
                "audience": "promotion-app",
                "browser_origin": "https://workbench.example",
            },
            "mutation_journal": tmp_path / "mutations.sqlite3",
        }
    )
    app = create_app(settings, transport=httpx.MockTransport(mock))
    if limit is not None:
        app.state.actor_rate_limit = ActorRateLimit(limit, limit)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client,
    ):
        yield Harness(client, signing_key, writes, state, outage)


@pytest.mark.asyncio
async def test_authentication_audience_site_roles_and_origin(
    tmp_path: Path,
    signing_key: rsa.RSAPrivateKey,
) -> None:
    async with setup(tmp_path, signing_key) as app:
        route = "/api/promotions/upsert"
        assert (await app.client.post(route, json=BASE)).status_code == 401
        assert (
            await app.client.get("/api/defaults", headers=app.auth(aud="other"))
        ).status_code == 401
        assert (
            await app.client.get("/api/defaults", headers=app.auth(scope="other"))
        ).status_code == 403
        read = app.auth(roles=["promotion:read"])
        assert (await app.client.get("/api/v1/defaults", headers=read)).status_code == 200
        assert (await app.client.post(route, json=BASE, headers=read)).status_code == 403
        headers = {**app.auth(), "Origin": "https://other.example"}
        assert (await app.client.post(route, json=BASE, headers=headers)).status_code == 403
        assert app.write_calls == []


@pytest.mark.asyncio
async def test_authorized_callers_share_limits_across_aliases_not_actors(
    tmp_path: Path, signing_key: rsa.RSAPrivateKey
) -> None:
    async with setup(tmp_path, signing_key, limit=1) as app:
        headers = app.auth()
        assert (await app.client.get("/api/defaults")).status_code == 401
        assert (await app.client.get("/api/defaults", headers=headers)).is_success
        limited = await app.client.get("/api/v1/defaults", headers=headers)
        assert limited.status_code == 429
        assert limited.headers["retry-after"] == "60"
        assert limited.headers["cache-control"] == "no-store"
        assert (await app.client.get("/api/defaults", headers=app.auth("other"))).is_success
        assert (
            await app.client.post("/api/promotions/upsert", headers=headers, json=BASE)
        ).is_success
        assert app.write_calls == []


@pytest.mark.asyncio
async def test_preview_confirms_only_server_payload_and_cannot_replay(
    tmp_path: Path,
    signing_key: rsa.RSAPrivateKey,
) -> None:
    async with setup(tmp_path, signing_key) as app:
        route = "/api/promotions/upsert"
        headers = app.auth()
        preview = await app.client.post(
            route,
            json={**BASE, "sfccConfig": {"siteId": "other"}, "confirmed": True},
            headers=headers,
        )
        assert preview.status_code == 200
        assert not app.write_calls
        token = preview.json()["confirmation"]["token"]
        confirm = {
            "promotion": {"promotionId": "p1", "enabled": False},
            "confirmationToken": token,
        }
        assert (
            await app.client.post(route, json=confirm, headers=app.auth("different"))
        ).status_code == 409
        done = await app.client.post("/api/v1/promotions/upsert", json=confirm, headers=headers)
        assert done.status_code == 200
        assert done.json()["enabled"] is True
        assert app.write_calls == [
            (
                "PUT",
                {
                    "enabled": True,
                    "name": {"default": "Summer"},
                    "promotionClass": "order",
                    "c_region": "West",
                },
            )
        ]
        assert (await app.client.post(route, json=confirm, headers=headers)).status_code == 409
        edit = {"promotion": {"promotionId": "p1", "enabled": False}}
        token = (await app.client.post(route, json=edit, headers=headers)).json()["confirmation"][
            "token"
        ]
        done = await app.client.post(
            route, json={**edit, "confirmationToken": token}, headers=headers
        )
        assert done.status_code == 200
        assert app.write_calls[-1] == ("PATCH", {"enabled": False})


@pytest.mark.asyncio
async def test_destructive_confirmation_and_uncertain_lock(
    tmp_path: Path,
    signing_key: rsa.RSAPrivateKey,
) -> None:
    async with setup(tmp_path, signing_key) as app:
        app.state.update(id="p1", enabled=True)
        app.outage.append(True)
        route = "/api/promotions/delete"
        headers = app.auth()
        target = {"promotionId": "p1"}
        write_only = app.auth(roles=["promotion:read", "promotion:write"])
        assert (await app.client.post(route, json=target, headers=write_only)).status_code == 403
        preview = await app.client.post(route, json=target, headers=headers)
        token = preview.json()["confirmation"]["token"]
        confirm = {**target, "confirmationToken": token}
        assert (await app.client.post(route, json=confirm, headers=headers)).status_code == 422
        confirm["typedPromotionId"] = "p1"
        response = await app.client.post(route, json=confirm, headers=headers)
        assert response.json()["code"] == "write_outcome_unknown"
        token = (await app.client.post(route, json=target, headers=headers)).json()["confirmation"][
            "token"
        ]
        response = await app.client.post(
            route, json={**confirm, "confirmationToken": token}, headers=headers
        )
        assert response.json()["code"] == "mutation_in_progress"
        assert app.write_calls == [("DELETE", None)]


@pytest.mark.asyncio
async def test_stale_preview_and_simultaneous_delete(
    tmp_path: Path, signing_key: rsa.RSAPrivateKey
) -> None:
    async with setup(tmp_path, signing_key) as app:
        app.state.update(id="p1", enabled=True)
        route, headers = "/api/promotions/delete", app.auth()
        target = {"promotionId": "p1"}
        first = await app.client.post(route, json=target, headers=headers)
        app.state["enabled"] = False
        confirmation = {
            **target,
            "typedPromotionId": "p1",
            "confirmationToken": first.json()["confirmation"]["token"],
        }
        stale = await app.client.post(route, json=confirmation, headers=headers)
        assert stale.json()["code"] == "stale_preview"
        assert app.write_calls == []

        fresh = await app.client.post(route, json=target, headers=headers)
        confirmation["confirmationToken"] = fresh.json()["confirmation"]["token"]
        results = await asyncio.gather(
            *[app.client.post(route, json=confirmation, headers=headers) for _ in range(2)]
        )
        assert sorted(result.status_code for result in results) == [200, 409]
        assert next(result.json() for result in results if result.status_code == 200)["deleted"]
        assert app.write_calls == [("DELETE", None)]
