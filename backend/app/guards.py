import asyncio
import math
from collections.abc import Callable
from dataclasses import dataclass
from time import monotonic

from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.errors import error_response


@dataclass
class _Bucket:
    tokens: float
    updated: float


class ActorRateLimit:
    """Local token buckets; no raw client IPs or unverified identities are stored."""

    def __init__(
        self, read: int, expensive: int, *, clock: Callable[[], float] = monotonic
    ) -> None:
        self._burst = {"read": read, "expensive": expensive}
        self._buckets: dict[tuple[str, str, str], _Bucket] = {}
        self._clock = clock
        self._sweep_at = 0.0

    def retry_after(self, scope: str, actor: str, *, expensive: bool) -> int | None:
        now = self._clock()
        if now >= self._sweep_at:
            self._buckets = {
                key: value for key, value in self._buckets.items() if now - value.updated < 60
            }
            self._sweep_at = now + 5
        lane = "expensive" if expensive else "read"
        burst = self._burst[lane]
        key = (scope, actor, lane)
        bucket = self._buckets.get(key)
        if bucket is None:
            if len(self._buckets) >= 4096:
                return 5
            bucket = self._buckets[key] = _Bucket(float(burst), now)
        bucket.tokens = min(burst, bucket.tokens + (now - bucket.updated) * burst / 60)
        bucket.updated = now
        if bucket.tokens < 1:
            return max(1, math.ceil((1 - bucket.tokens) * 60 / burst))
        bucket.tokens -= 1
        return None


class GuardedRequests:
    """Bound API body memory and receive time without buffering outgoing SSE."""

    def __init__(self, app: ASGIApp, max_body_bytes: int, body_timeout: float = 10) -> None:
        self.app = app
        self.max_body_bytes = max_body_bytes
        self.body_timeout = body_timeout
        self._receiving = asyncio.Semaphore(32)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not scope["path"].startswith("/api/"):
            await self.app(scope, receive, send)
            return

        async def secure_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                if headers.get("content-type", "").startswith("text/event-stream"):
                    headers["Cache-Control"] = "no-store, no-transform"
                else:
                    headers["Cache-Control"] = "no-store"
                headers["X-Content-Type-Options"] = "nosniff"
            await send(message)

        async def reject(status: int, code: str, message: str) -> None:
            request_id = str(scope.get("state", {}).get("request_id", ""))
            await error_response(status, code, message, request_id)(scope, receive, secure_send)

        if scope["method"] not in {"POST", "PUT", "PATCH", "DELETE"}:
            await self.app(scope, receive, secure_send)
            return
        lengths = Headers(scope=scope).getlist("content-length")
        if lengths:
            value = lengths[0]
            if len(lengths) != 1 or len(value) > 20 or not value.isascii() or not value.isdecimal():
                await reject(400, "bad_request", "Invalid request length")
                return
            if int(value) > self.max_body_bytes:
                await reject(413, "payload_too_large", "Request body is too large")
                return
        chunks = bytearray()
        try:
            async with asyncio.timeout(self.body_timeout), self._receiving:
                while True:
                    message = await receive()
                    if message["type"] == "http.disconnect":
                        return
                    part = message.get("body", b"")
                    if len(chunks) + len(part) > self.max_body_bytes:
                        await reject(413, "payload_too_large", "Request body is too large")
                        return
                    chunks.extend(part)
                    if not message.get("more_body", False):
                        break
        except TimeoutError:
            await reject(408, "request_timeout", "Request body timed out")
            return
        body = bytes(chunks)
        del chunks
        replayed = False

        async def replay() -> Message:
            nonlocal replayed, body
            if replayed:
                return await receive()
            replayed = True
            first, body = body, b""
            return {"type": "http.request", "body": first, "more_body": False}

        await self.app(scope, replay, secure_send)
