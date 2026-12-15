import asyncio
import hashlib
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Protocol
from uuid import uuid4

from pydantic import TypeAdapter, ValidationError
from redis.exceptions import RedisError

from app.integrations.sfcc.adapters import Promotions
from app.integrations.sfcc.errors import ScapiError
from app.observability import build_logger
from app.services.promotions import Catalog, CatalogResult, PromotionCache

_RELEASE = """
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
"""
_PUBLISH = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
    redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
    return 1
end
return 0
"""
_FAILURES = (RedisError, OSError)
_CATALOG = TypeAdapter(Catalog)
_SIZE_LIMIT = 2_000_000


class SharedStore(Protocol):
    async def get(self, name: str) -> bytes | None: ...

    async def set(self, name: str, value: str, *, ex: int, nx: bool) -> bool | None: ...

    async def eval(self, script: str, numkeys: int, *keys_and_args: str | bytes | int) -> int: ...

    async def delete(self, *names: str) -> int: ...


class RedisPromotionCache(PromotionCache):
    """Redis caches only complete membership; the lease is not a write authorization lock."""

    def __init__(
        self,
        store: SharedStore,
        namespace: str,
        *,
        ttl_seconds: int = 120,
        stale_seconds: int = 900,
    ) -> None:
        super().__init__(
            ttl=timedelta(seconds=ttl_seconds), stale_window=timedelta(seconds=stale_seconds)
        )
        self._store = store
        self._namespace = namespace
        self._ttl_seconds = ttl_seconds
        self._stale_seconds = stale_seconds
        self._bypass_until = datetime.min.replace(tzinfo=UTC)
        self._logger = build_logger("WARNING")

    def _keys(self, scope: str) -> tuple[str, str]:
        # A hash tag keeps both keys in one Redis Cluster slot.
        tag = hashlib.sha256(f"{self._namespace}/{scope}".encode()).hexdigest()[:32]
        prefix = f"promotion:catalog:v1:{{{tag}}}"
        return f"{prefix}:snapshot", f"{prefix}:lease"

    async def invalidate_shared(self, scope: str) -> None:
        super().invalidate(scope)
        try:
            await self._store.delete(*self._keys(scope))
        except _FAILURES:
            # Redis is advisory. Disable cache reuse in this process for the maximum stale window.
            self._bypass_until = datetime.now(UTC) + timedelta(
                seconds=self._stale_seconds + self._ttl_seconds + 80
            )
            self._logger.warning("catalog_invalidation_unavailable")

    async def _read(self, key: str) -> Catalog | None:
        raw = await self._store.get(key)
        if not raw or len(raw) > _SIZE_LIMIT:
            return None
        try:
            catalog = _CATALOG.validate_json(raw)
        except ValidationError:
            return None
        if (
            not catalog.complete
            or catalog.expires_at.utcoffset() is None
            or catalog.fetched_at.utcoffset() is None
            or catalog.fetched_at > catalog.expires_at
            or catalog.fetched_at > datetime.now(UTC) + timedelta(seconds=5)
        ):
            return None
        return catalog

    async def get(
        self, scope: str, promotions: Promotions, *, force: bool, allow_stale: bool
    ) -> CatalogResult:
        if datetime.now(UTC) < self._bypass_until:
            return CatalogResult(await self._refresh(promotions), False, False, False)
        snapshot, lock = self._keys(scope)
        token = uuid4().hex
        stale: Catalog | None = None
        try:
            if not force:
                cached = await self._read(snapshot)
                now = datetime.now(UTC)
                if cached is not None and now < cached.expires_at:
                    return CatalogResult(cached, True, False, True, "redis")
                if (
                    allow_stale
                    and cached is not None
                    and cached.enrichment_reason is None
                    and now < cached.expires_at + timedelta(seconds=self._stale_seconds)
                ):
                    stale = cached
            # A full SCAPI scan can take 45s plus 25s for detail enrichment.
            acquired = await self._store.set(lock, token, ex=80, nx=True)
            if not acquired and not force:
                for _ in range(8):
                    await asyncio.sleep(0.05)
                    candidate = await self._read(snapshot)
                    if candidate and candidate.expires_at > datetime.now(UTC):
                        return CatalogResult(candidate, True, False, True, "redis")
        except _FAILURES:
            return CatalogResult(await self._refresh(promotions), False, False, False)
        if not acquired:
            if stale is not None:
                return CatalogResult(stale, True, True, True, "redis")
            raise ScapiError("unavailable", "searchPromotions")

        try:
            try:
                catalog = await self._refresh(promotions)
            except ScapiError as failure:
                if stale is not None and failure.code in {"timeout", "unavailable", "rate_limited"}:
                    return CatalogResult(stale, True, True, True, "redis")
                raise
            if not catalog.complete:
                return CatalogResult(catalog, False, False, False)
            raw = _CATALOG.dump_json(catalog)
            if len(raw) > _SIZE_LIMIT:
                return CatalogResult(catalog, False, False, False)
            ttl = max(1, int((catalog.expires_at - datetime.now(UTC)).total_seconds()))
            if catalog.enrichment_reason is None:
                ttl += self._stale_seconds
            try:
                if catalog.enrichment_reason is not None:
                    prior = await self._read(snapshot)
                    if (
                        prior is not None
                        and prior.enrichment_reason is None
                        and prior.expires_at > datetime.now(UTC)
                    ):
                        return CatalogResult(catalog, False, False, False)
                stored = await self._store.eval(_PUBLISH, 2, lock, snapshot, token, raw, ttl)
            except _FAILURES:
                return CatalogResult(catalog, False, False, False)
            if not stored:
                catalog = replace(
                    catalog, total=None, complete=False, collection_reason="concurrent_change"
                )
            return CatalogResult(catalog, False, False, bool(stored), "redis" if stored else None)
        finally:
            try:
                await self._store.eval(_RELEASE, 1, lock, token)
            except _FAILURES:
                pass
