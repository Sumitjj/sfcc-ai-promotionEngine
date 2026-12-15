import asyncio
import os
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import cast
from uuid import uuid4

import httpx
import pytest
from redis.asyncio import Redis
from redis.exceptions import ConnectionError

from app.config import Settings
from app.guards import ActorRateLimit
from app.integrations.sfcc.adapters import Promotions
from app.main import create_app
from app.readiness import Check, Readiness
from app.services.promotions import Catalog, CatalogRow
from app.services.shared_cache import _PUBLISH, _RELEASE, RedisPromotionCache, SharedStore


class FixtureRedis:
    def __init__(self) -> None:
        self.data: dict[str, bytes] = {}
        self.down = False

    def _available(self) -> None:
        if self.down:
            raise ConnectionError("redacted fixture")

    async def get(self, name: str) -> bytes | None:
        self._available()
        return self.data.get(name)

    async def set(self, name: str, value: str, *, ex: int, nx: bool) -> bool:
        self._available()
        assert ex > 0 and nx
        if name in self.data:
            return False
        self.data[name] = value.encode()
        return True

    async def delete(self, *names: str) -> int:
        self._available()
        return sum(self.data.pop(name, None) is not None for name in names)

    async def eval(self, script: str, numkeys: int, *args: str | bytes | int) -> int:
        self._available()
        if script == _PUBLISH and numkeys == 2:
            lock, snapshot, token, value, ttl = args
            assert isinstance(value, bytes) and isinstance(ttl, int) and ttl > 0
            if self.data.get(str(lock)) == str(token).encode():
                self.data[str(snapshot)] = value
                return 1
            return 0
        assert script == _RELEASE and numkeys == 1
        lock, token = map(str, args)
        if self.data.get(lock) == token.encode():
            return await self.delete(lock)
        return 0


class FixtureCache(RedisPromotionCache):
    def __init__(self, store: SharedStore, namespace: str = "test/mock0001") -> None:
        super().__init__(store, namespace)
        self.count = 0
        self.reason: str | None = None
        self.entered = asyncio.Event()
        self.resume = asyncio.Event()
        self.resume.set()

    async def _refresh(self, _promotions: Promotions) -> Catalog:
        self.count += 1
        self.entered.set()
        await self.resume.wait()
        now = datetime.now(UTC)
        return Catalog(
            (CatalogRow({"id": "p1"}, True),),
            1,
            True,
            None,
            self.reason,
            now,
            now + timedelta(seconds=120),
            str(self.count),
        )


@pytest.mark.asyncio
async def test_shared_cache_single_flight_and_site_isolation() -> None:
    store = FixtureRedis()
    a, b = FixtureCache(store), FixtureCache(store)
    repo = cast(Promotions, None)
    a.resume.clear()
    async with asyncio.TaskGroup() as group:
        first = group.create_task(a.get("site-one", repo, force=False, allow_stale=False))
        await a.entered.wait()
        next_read = group.create_task(b.get("site-one", repo, force=False, allow_stale=False))
        await asyncio.sleep(0.01)
        a.resume.set()
    assert first.result().stored and first.result().storage == "redis"
    assert next_read.result().cached and b.count == 0
    separate = await b.get("site-two", repo, force=False, allow_stale=False)
    assert separate.stored and not separate.cached and b.count == 1


@pytest.mark.asyncio
async def test_partial_redis_refresh_preserves_the_fresh_fully_enriched_snapshot() -> None:
    cache = FixtureCache(FixtureRedis())
    repo = cast(Promotions, None)
    original = await cache.get("site", repo, force=False, allow_stale=False)
    cache.reason = "detail_unavailable"
    partial = await cache.get("site", repo, force=True, allow_stale=False)
    assert partial.catalog.enrichment_reason == "detail_unavailable" and not partial.stored
    cached = await cache.get("site", repo, force=False, allow_stale=False)
    assert cached.cached and cached.catalog.version == original.catalog.version


@pytest.mark.asyncio
async def test_shared_cache_fences_old_refresh_and_bypasses_redis_on_outage() -> None:
    store = FixtureRedis()
    cache = FixtureCache(store)
    repo = cast(Promotions, None)
    cache.resume.clear()
    task = asyncio.create_task(cache.get("site", repo, force=True, allow_stale=True))
    await cache.entered.wait()
    await cache.invalidate_shared("site")
    cache.resume.set()
    result = await task
    assert result.catalog.collection_reason == "concurrent_change"
    assert result.catalog.total is None and not result.stored and not store.data

    assert (await cache.get("site", repo, force=False, allow_stale=True)).stored
    store.down = True
    fresh = await cache.get("site", repo, force=False, allow_stale=True)
    assert fresh.catalog.version == "3" and not fresh.stored
    await cache.invalidate_shared("site")
    store.down = False
    fresh = await cache.get("site", repo, force=False, allow_stale=True)
    assert fresh.catalog.version == "4" and not fresh.cached and not fresh.stored


@pytest.mark.asyncio
async def test_real_redis_codec_lease_and_invalidation() -> None:
    url = os.getenv("PROMO_APP_TEST_REDIS_URL")
    if not url:
        pytest.skip("Set PROMO_APP_TEST_REDIS_URL to an isolated Redis test database")
    async with Redis.from_url(url, socket_timeout=1, socket_connect_timeout=1) as redis:
        store = cast(SharedStore, redis)
        namespace = f"integration/{uuid4().hex}"
        a, b = FixtureCache(store, namespace), FixtureCache(store, namespace)
        repo = cast(Promotions, None)
        try:
            assert (await a.get("fixture", repo, force=False, allow_stale=False)).stored
            assert (await b.get("fixture", repo, force=False, allow_stale=False)).cached
            assert b.count == 0
            b.resume.clear()
            async with asyncio.timeout(3), asyncio.TaskGroup() as group:
                task = group.create_task(b.get("fixture", repo, force=True, allow_stale=False))
                await b.entered.wait()
                await a.invalidate_shared("fixture")
                b.resume.set()
            assert task.result().catalog.collection_reason == "concurrent_change"
            assert a.count == 1
            assert (await a.get("fixture", repo, force=False, allow_stale=False)).stored
            assert a.count == 2
        finally:
            await a.invalidate_shared("fixture")


def test_actor_limits_are_isolated_and_replenish() -> None:
    now = 0.0
    limit = ActorRateLimit(2, 1, clock=lambda: now)
    assert limit.retry_after("site-a", "actor", expensive=True) is None
    assert limit.retry_after("site-a", "actor", expensive=True) == 60
    assert limit.retry_after("site-a", "actor", expensive=False) is None
    assert limit.retry_after("site-b", "actor", expensive=True) is None
    assert limit.retry_after("site-a", "another", expensive=True) is None
    now = 61
    assert limit.retry_after("site-a", "actor", expensive=True) is None


@pytest.mark.asyncio
async def test_body_limit_is_enforced_for_sized_and_chunked_uploads() -> None:
    app = create_app(Settings(max_body_bytes=1024))

    async def chunks() -> AsyncIterator[bytes]:
        yield b"x" * 800
        yield b"y" * 800

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        for body in (b"x" * 1600, chunks()):
            response = await client.post("/api/chat/stream", content=body)
            assert response.status_code == 413
            assert response.json()["code"] == "payload_too_large"
            assert response.headers["cache-control"] == "no-store"
            assert response.headers["x-request-id"] == response.json()["requestId"]


@pytest.mark.asyncio
async def test_health_checks_are_bounded_cached_and_distinguish_optional_outage() -> None:
    calls = 0

    async def healthy() -> bool:
        nonlocal calls
        calls += 1
        return True

    async def slow() -> bool:
        await asyncio.sleep(10)
        return True

    checks = Readiness([Check("identity", healthy), Check("redis", slow, False)], budget=0.005)
    results = await asyncio.gather(checks.status(), checks.status())
    assert calls == 1
    expected = {"status": "degraded", "identity": "ok", "redis": "unavailable"}
    assert all(result == expected for result in results)
    assert (await Readiness([Check("salesforce", slow)], budget=0.005).status())["status"] == (
        "not_ready"
    )


@pytest.mark.asyncio
async def test_app_readiness_reflects_oauth_outage_without_affecting_liveness() -> None:
    settings = Settings.model_validate(
        {
            "gemini": None,
            "sfcc": {
                "site": {
                    "short_code": "mock0001",
                    "organization_id": "f_ecom_mock_s01",
                    "site_id": "Site",
                },
                "reader": {"client_id": "fixture", "client_secret": "fixture"},
            }
        }
    )
    calls: list[str] = []

    def outage(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.host)
        return httpx.Response(503)

    app = create_app(settings, transport=httpx.MockTransport(outage))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client,
    ):
        for _ in range(2):
            response = await client.get("/readyz")
            assert response.status_code == 503
            assert response.json() == {"status": "not_ready", "salesforce_read": "unavailable"}
        assert (await client.get("/livez")).status_code == 200
    assert calls == ["account.demandware.com"]
