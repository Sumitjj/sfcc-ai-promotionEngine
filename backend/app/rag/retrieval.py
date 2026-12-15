"""Bounded keyword and semantic retrieval with rank fusion."""

import asyncio
import math
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from time import perf_counter
from typing import Final, Literal, overload

from app.rag.ingest import validate_vector
from app.rag.models import Embedder, Filters, Index, RankedChunk
from app.telemetry import (
    Outcome,
    Telemetry,
    current_telemetry,
    dependency_span,
    finish_dependency,
    telemetry_context,
)

type RetrievalMode = Literal["hybrid", "keyword_only", "keyword_degraded"]
type DegradedReason = Literal["embedding_unavailable", "embedding_failed"]
_MAX_QUESTION_CHARS: Final = 2000


@dataclass(frozen=True, slots=True)
class RetrievalResult(Sequence[RankedChunk]):
    hits: tuple[RankedChunk, ...]
    mode: RetrievalMode
    degraded_reason: DegradedReason | None = None

    @overload
    def __getitem__(self, index: int) -> RankedChunk: ...
    @overload
    def __getitem__(self, index: slice) -> tuple[RankedChunk, ...]: ...
    def __getitem__(self, index: int | slice) -> RankedChunk | tuple[RankedChunk, ...]:
        return self.hits[index]

    def __iter__(self) -> Iterator[RankedChunk]:
        return iter(self.hits)

    def __len__(self) -> int:
        return len(self.hits)


class Retriever:
    def __init__(
        self,
        index: Index,
        embedder: Embedder | None,
        model: str,
        *,
        limit: int = 8,
        candidate_limit: int = 24,
        semantic_threshold: float = 0.45,
        rrf_k: int = 60,
        telemetry: Telemetry | None = None,
    ) -> None:
        if not model.strip():
            raise ValueError("Embedding model identity is required")
        if not 1 <= limit <= 20 or not limit <= candidate_limit <= 100:
            raise ValueError("Invalid retrieval result or candidate limit")
        if not 0 <= semantic_threshold <= 1 or not 1 <= rrf_k <= 100:
            raise ValueError("Invalid semantic threshold or fusion rank constant")
        self._index = index
        self._embedder = embedder
        self._model = model
        self._limit = limit
        self._candidate_limit = candidate_limit
        self._semantic_threshold = semantic_threshold
        self._rrf_k = rrf_k
        self._telemetry = telemetry

    async def retrieve(
        self, question: str, filters: Filters, *, keyword_only: bool = False
    ) -> Sequence[RankedChunk]:
        telemetry = current_telemetry(self._telemetry)
        if telemetry is None:
            return await self._retrieve(question, filters, keyword_only=keyword_only)

        started = perf_counter()
        result: RetrievalResult | None = None
        outcome: Outcome = "ok"
        with telemetry_context(telemetry), dependency_span(telemetry, "rag", "retrieve") as span:
            try:
                result = await self._retrieve(question, filters, keyword_only=keyword_only)
                return result
            except asyncio.CancelledError:
                outcome = "cancelled"
                raise
            except Exception:
                outcome = "error"
                raise
            finally:
                elapsed = perf_counter() - started
                mode = result.mode if result is not None else "unknown"
                reason = result.degraded_reason if result is not None else None
                count = len(result) if result is not None else None
                telemetry.observe_retrieval(mode, outcome, elapsed, count)
                finish_dependency(span, outcome)
                span.set_attribute("app.rag.mode", mode)
                if reason is not None:
                    span.set_attribute("app.rag.degraded_reason", reason)
                if count is not None:
                    span.set_attribute("app.rag.results", count)
                telemetry.logger.info(
                    "rag_retrieval",
                    mode=mode,
                    degraded_reason=reason,
                    outcome=outcome,
                    results=count,
                    duration_ms=round(elapsed * 1000, 2),
                )

    async def _retrieve(
        self, question: str, filters: Filters, *, keyword_only: bool
    ) -> RetrievalResult:
        if len(question) > _MAX_QUESTION_CHARS or "\x00" in question:
            raise ValueError("Invalid retrieval question")
        query = question.strip()
        mode: RetrievalMode = "hybrid"
        reason: DegradedReason | None = None
        if keyword_only:
            mode = "keyword_only"
        elif self._embedder is None:
            mode, reason = "keyword_degraded", "embedding_unavailable"
        if not query:
            return RetrievalResult((), mode, reason)

        keyword = await self._index.keyword(query, self._model, filters, self._candidate_limit)
        semantic: Sequence[RankedChunk] = ()
        if mode == "hybrid" and self._embedder is not None:
            try:
                vector = validate_vector(await self._embedder.embed(query))
            except Exception:
                # Provider failures are not index failures. Do not expose upstream error text.
                mode, reason = "keyword_degraded", "embedding_failed"
            else:
                semantic = await self._index.semantic(
                    vector, self._model, filters, self._candidate_limit, self._semantic_threshold
                )
        return RetrievalResult(self._fuse(keyword, semantic, filters), mode, reason)

    def _fuse(
        self, keyword: Sequence[RankedChunk], semantic: Sequence[RankedChunk], filters: Filters
    ) -> tuple[RankedChunk, ...]:
        scores: dict[str, RankedChunk] = {}
        for hits, is_semantic in ((keyword, False), (semantic, True)):
            seen: set[str] = set()
            rank = 0
            for hit in hits[: self._candidate_limit]:
                chunk = hit.chunk
                source = chunk.source
                if (
                    not math.isfinite(hit.score)
                    or (is_semantic and not self._semantic_threshold <= hit.score <= 1)
                    or (not is_semantic and hit.score <= 0)
                    or source.approved is not True
                    or source.scope not in filters.allowed_scopes
                    or (filters.kinds and source.kind not in filters.kinds)
                    or (filters.category is not None and source.category != filters.category)
                    or chunk.id in seen
                ):
                    continue
                seen.add(chunk.id)
                rank += 1
                previous = scores.get(chunk.id)
                scores[chunk.id] = RankedChunk(
                    chunk=chunk,
                    score=(previous.score if previous else 0.0) + 1 / (self._rrf_k + rank),
                )
        ordered = sorted(scores.values(), key=lambda hit: (-hit.score, hit.chunk.id))
        digests: set[str] = set()
        unique: list[RankedChunk] = []
        for hit in ordered:
            if hit.chunk.digest not in digests:
                unique.append(hit)
                digests.add(hit.chunk.digest)
            if len(unique) == self._limit:
                break
        return tuple(unique)
