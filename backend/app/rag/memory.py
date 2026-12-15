"""Deterministic process-local Index for small corpora and offline evaluation."""

import math
import re
import unicodedata
from collections import Counter
from collections.abc import Iterator, Sequence
from dataclasses import dataclass

from app.rag.ingest import validate_vector
from app.rag.models import Chunk, Filters, RankedChunk, Source

_WORD = re.compile(r"[^\W_]+")


def _words(text: str) -> list[str]:
    return _WORD.findall(unicodedata.normalize("NFC", text.casefold()))


def _unit(values: Sequence[float]) -> tuple[float, ...]:
    vector = validate_vector(values)
    magnitude = max(map(abs, vector))
    scaled = tuple(value / magnitude for value in vector)
    norm = math.sqrt(math.fsum(value * value for value in scaled))
    return tuple(value / norm for value in scaled)


@dataclass(frozen=True, slots=True)
class _Record:
    chunk: Chunk
    terms: Counter[str]
    normalized_vector: tuple[float, ...]


@dataclass(frozen=True, slots=True)
class _Document:
    fingerprint: str
    records: tuple[_Record, ...]


class MemoryIndex:
    def __init__(self) -> None:
        self._documents: dict[tuple[str, str, str], _Document] = {}

    @staticmethod
    def _key(source: Source, model: str) -> tuple[str, str, str]:
        return (source.scope, source.id, model)

    async def fingerprint(self, source: Source, model: str) -> str | None:
        document = self._documents.get(self._key(source, model))
        return document.fingerprint if document else None

    async def prior(self, source: Source, model: str) -> Sequence[Chunk]:
        document = self._documents.get(self._key(source, model))
        return tuple(record.chunk for record in document.records) if document else ()

    async def replace(
        self,
        source: Source,
        model: str,
        fingerprint: str,
        chunks: Sequence[Chunk],
        *,
        force: bool = False,
    ) -> None:
        if source.approved is not True:
            raise ValueError("Document source must be explicitly approved")
        previous = self._documents.get(self._key(source, model))
        if not force and previous is not None and previous.fingerprint == fingerprint:
            return
        # Materialize before publishing; there is no await in this transaction.
        records: list[_Record] = []
        ids: set[str] = set()
        ordinals: set[int] = set()
        dimensions: set[int] = set()
        for chunk in chunks:
            if chunk.source != source or chunk.id in ids or chunk.ordinal in ordinals:
                raise ValueError("Replacement chunks must belong to one source and be unique")
            ids.add(chunk.id)
            ordinals.add(chunk.ordinal)
            vector = _unit(chunk.vector) if chunk.vector else ()
            if vector:
                dimensions.add(len(vector))
            records.append(_Record(chunk, Counter(_words(chunk.text)), vector))
        if len(dimensions) > 1:
            raise ValueError("Replacement chunks must share one embedding dimension")
        self._documents[self._key(source, model)] = _Document(
            fingerprint, tuple(sorted(records, key=lambda record: record.chunk.ordinal))
        )

    def _scoped(self, model: str, filters: Filters) -> Iterator[_Record]:
        for (scope, _, document_model), document in self._documents.items():
            if scope in filters.allowed_scopes and document_model == model:
                for record in document.records:
                    source = record.chunk.source
                    if (
                        source.approved is True
                        and (not filters.kinds or source.kind in filters.kinds)
                        and (filters.category is None or source.category == filters.category)
                    ):
                        yield record

    @staticmethod
    def _top(hits: list[RankedChunk], limit: int) -> Sequence[RankedChunk]:
        return tuple(sorted(hits, key=lambda hit: (-hit.score, hit.chunk.id))[:limit])

    async def keyword(
        self, query: str, model: str, filters: Filters, limit: int
    ) -> Sequence[RankedChunk]:
        terms = set(_words(query))
        if limit <= 0 or not terms:
            return ()
        hits: list[RankedChunk] = []
        for record in self._scoped(model, filters):
            matched = terms.intersection(record.terms)
            if matched:
                coverage = len(matched) / len(terms)
                density = sum(record.terms[term] for term in matched) / record.terms.total()
                hits.append(RankedChunk(chunk=record.chunk, score=coverage + density))
        return self._top(hits, limit)

    async def semantic(
        self,
        vector: Sequence[float],
        model: str,
        filters: Filters,
        limit: int,
        threshold: float,
    ) -> Sequence[RankedChunk]:
        if limit <= 0:
            return ()
        if not -1 <= threshold <= 1:
            raise ValueError("Invalid cosine threshold")
        query = _unit(vector)
        hits: list[RankedChunk] = []
        for record in self._scoped(model, filters):
            if len(record.normalized_vector) != len(query):
                continue
            dot = math.fsum(
                left * right for left, right in zip(query, record.normalized_vector, strict=True)
            )
            score = max(-1.0, min(1.0, dot))
            if score >= threshold:
                hits.append(RankedChunk(chunk=record.chunk, score=score))
        return self._top(hits, limit)
