import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from time import monotonic


@dataclass(frozen=True)
class Check:
    name: str
    run: Callable[[], Awaitable[bool]]
    required: bool = True


class Readiness:
    def __init__(self, checks: list[Check], *, ttl: float = 10, budget: float = 2) -> None:
        self._checks = checks
        self._ttl = ttl
        self._budget = budget
        self._lock = asyncio.Lock()
        self._expires = 0.0
        self._result: dict[str, str] = {}

    async def status(self) -> dict[str, str]:
        if not self._checks:
            return {"status": "ready"}
        if monotonic() < self._expires:
            return self._result
        async with self._lock:
            if monotonic() >= self._expires:
                results = await asyncio.gather(*(self._probe(check) for check in self._checks))
                summary = "ready"
                if any(
                    not ok and check.required
                    for check, ok in zip(self._checks, results, strict=True)
                ):
                    summary = "not_ready"
                elif not all(results):
                    summary = "degraded"
                self._result = {
                    "status": summary,
                    **{
                        check.name: "ok" if ok else "unavailable"
                        for check, ok in zip(self._checks, results, strict=True)
                    },
                }
                self._expires = monotonic() + self._ttl
            return self._result

    async def _probe(self, check: Check) -> bool:
        try:
            async with asyncio.timeout(self._budget):
                return await check.run()
        except Exception:
            # Do not expose dependency connection strings or response contents.
            return False
