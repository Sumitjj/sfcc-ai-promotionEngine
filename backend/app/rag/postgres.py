from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from math import isfinite

from asyncpg import InterfaceError, PostgresError  # type: ignore[import-untyped]
from pgvector.sqlalchemy import VECTOR
from sqlalchemy import (
    Boolean,
    Column,
    Float,
    Integer,
    MetaData,
    String,
    Table,
    Text,
    Tuple,
    bindparam,
    cast,
    delete,
    func,
    insert,
    literal,
    literal_column,
    null,
    select,
    true,
)
from sqlalchemy.dialects.postgresql import TSVECTOR
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.engine import RowMapping
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine
from sqlalchemy.sql import Select
from sqlalchemy.sql.elements import ColumnClause

from app.rag.models import Chunk, Filters, RankedChunk, Source

_metadata = MetaData()
_sources = Table(
    "rag_sources",
    _metadata,
    Column("scope", String(96), primary_key=True),
    Column("id", String(100), primary_key=True),
    Column("model", Text, primary_key=True),
    Column("uri", String(512), nullable=False),
    Column("title", String(160), nullable=False),
    Column("version", String(80), nullable=False),
    Column("kind", String(16), nullable=False),
    Column("category", String(80), nullable=False),
    Column("approved", Boolean, nullable=False),
    Column("fingerprint", Text, nullable=False),
)
_chunks = Table(
    "rag_chunks",
    _metadata,
    Column("scope", String(96), primary_key=True),
    Column("source_id", String(100), primary_key=True),
    Column("model", Text, primary_key=True),
    Column("id", String(64), primary_key=True),
    Column("digest", String(64), nullable=False),
    Column("ordinal", Integer, nullable=False),
    Column("text", Text, nullable=False),
    Column("embedding", VECTOR()),
    Column("dimensions", Integer),
    Column("search_vector", TSVECTOR, nullable=False),
)
_corpus = _chunks.join(
    _sources,
    Tuple(_chunks.c.scope, _chunks.c.source_id, _chunks.c.model)
    == Tuple(_sources.c.scope, _sources.c.id, _sources.c.model),
)
_fields = (
    _chunks.c.id,
    _chunks.c.digest,
    _chunks.c.ordinal,
    _chunks.c.text,
    _chunks.c.embedding,
    _chunks.c.source_id,
    _sources.c.scope,
    _sources.c.uri,
    _sources.c.title,
    _sources.c.version,
    _sources.c.kind,
    _sources.c.category,
    _sources.c.approved,
)
# Keep in sync with the stored tsvector.
_language: ColumnClause[str] = literal_column("'english'::regconfig", String())


class PostgresIndexError(Exception):
    """The index operation could not complete; safe to handle at the application boundary."""


def _chunk(row: RowMapping) -> Chunk:
    embedding = row["embedding"]
    return Chunk(
        id=row["id"],
        digest=row["digest"],
        ordinal=row["ordinal"],
        text=row["text"],
        vector=tuple(float(value) for value in embedding) if embedding is not None else (),
        source=Source(
            id=row["source_id"],
            scope=row["scope"],
            uri=row["uri"],
            title=row["title"],
            version=row["version"],
            kind=row["kind"],
            category=row["category"],
            approved=row["approved"],
        ),
    )


def _ranked_query(model: str, filters: Filters) -> Select[tuple[object, ...]]:
    statement = (
        select(*_fields)
        .select_from(_corpus)
        .where(
            _sources.c.scope.in_(filters.allowed_scopes),
            _sources.c.model == model,
            _sources.c.approved.is_(true()),
        )
    )
    if filters.kinds:
        statement = statement.where(_sources.c.kind.in_(filters.kinds))
    if filters.category is not None:
        statement = statement.where(_sources.c.category == filters.category)
    return statement


def _keyword_query(
    query: str, model: str, filters: Filters, limit: int
) -> Select[tuple[object, ...]]:
    terms = func.websearch_to_tsquery(_language, bindparam("query", query, type_=Text()))
    score = func.ts_rank_cd(_chunks.c.search_vector, terms).label("score")
    return (
        _ranked_query(model, filters)
        .add_columns(score)
        .where(_chunks.c.search_vector.bool_op("@@")(terms))
        .order_by(score.desc(), _chunks.c.id, _chunks.c.source_id, _chunks.c.scope)
        .limit(limit)
    )


def _semantic_query(
    vector: Sequence[float], model: str, filters: Filters, limit: int, threshold: float
) -> Select[tuple[object, ...]]:
    # This PostgreSQL optimization fence prevents evaluation of <=> against any row
    # that does not match model, scope, metadata and dimensionality.
    eligible = (
        _ranked_query(model, filters)
        .where(_chunks.c.dimensions == len(vector))
        .cte("eligible")
        .prefix_with("MATERIALIZED", dialect="postgresql")
    )
    query_vector = bindparam("query_vector", list(vector), type_=VECTOR())
    distance = eligible.c.embedding.op("<=>", return_type=Float())(query_vector)
    score = (literal(1.0) - distance).label("score")
    ranked = select(*eligible.c, score).subquery()
    # pgvector similarity is at most 1; the upper bound also excludes NaN (zero vectors).
    return (
        select(ranked)
        .where(ranked.c.score >= threshold, ranked.c.score <= 1.0)
        .order_by(ranked.c.score.desc(), ranked.c.id, ranked.c.source_id, ranked.c.scope)
        .limit(limit)
    )


class PostgresIndex:
    """Persistent retrieval over an externally managed async PostgreSQL engine."""

    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine

    @asynccontextmanager
    async def _connection(self, *, write: bool = False) -> AsyncIterator[AsyncConnection]:
        try:
            context = self._engine.begin() if write else self._engine.connect()
            async with context as connection:
                yield connection
                return
        except (SQLAlchemyError, PostgresError, InterfaceError, OSError):
            pass
        # Do not chain driver details, DSNs or SQL parameters to an app-facing error.
        raise PostgresIndexError("RAG index unavailable")

    async def health(self) -> bool:
        try:
            async with asyncio.timeout(2), self._connection() as connection:
                await connection.execute(
                    select(
                        cast(null(), VECTOR()),
                        *_fields,
                        _chunks.c.search_vector,
                        _chunks.c.dimensions,
                    )
                    .select_from(_corpus)
                    .limit(0)
                )
        except (TimeoutError, PostgresIndexError):
            return False
        return True

    async def fingerprint(self, source: Source, model: str) -> str | None:
        statement = select(_sources.c.fingerprint).where(
            _sources.c.scope == source.scope, _sources.c.id == source.id, _sources.c.model == model
        )
        async with self._connection() as connection:
            return (await connection.execute(statement)).scalar_one_or_none()

    async def prior(self, source: Source, model: str) -> Sequence[Chunk]:
        statement = (
            _ranked_query(model, Filters(scope=source.scope))
            .where(_chunks.c.source_id == source.id)
            .order_by(_chunks.c.ordinal, _chunks.c.id)
        )
        async with self._connection() as connection:
            rows = (await connection.execute(statement)).mappings()
            return [_chunk(row) for row in rows]

    async def replace(
        self,
        source: Source,
        model: str,
        fingerprint: str,
        chunks: Sequence[Chunk],
        *,
        force: bool = False,
    ) -> None:
        # Ingestion skips unchanged snapshots before calling replace; an explicit
        # replacement may refresh embeddings even when the content fingerprint is unchanged.
        if any(chunk.source != source for chunk in chunks):
            raise ValueError("Replacement chunks must belong to the supplied source")
        statement = pg_insert(_sources).values(
            **source.model_dump(), model=model, fingerprint=fingerprint
        )
        upsert = statement.on_conflict_do_update(
            index_elements=(_sources.c.scope, _sources.c.id, _sources.c.model),
            set_={
                column.name: statement.excluded[column.name]
                for column in _sources.c
                if not column.primary_key
            },
            where=None
            if force
            else _sources.c.fingerprint.is_distinct_from(statement.excluded.fingerprint),
        )
        async with self._connection(write=True) as connection:
            # The upsert serializes concurrent writers of the same scoped source/model.
            await connection.execute(upsert)
            await connection.execute(
                delete(_chunks).where(
                    _chunks.c.scope == source.scope,
                    _chunks.c.source_id == source.id,
                    _chunks.c.model == model,
                )
            )
            if chunks:
                await connection.execute(
                    insert(_chunks),
                    [
                        {
                            "scope": source.scope,
                            "source_id": source.id,
                            "model": model,
                            "id": chunk.id,
                            "digest": chunk.digest,
                            "ordinal": chunk.ordinal,
                            "text": chunk.text,
                            "embedding": list(chunk.vector) if chunk.vector else None,
                        }
                        for chunk in chunks
                    ],
                )

    async def keyword(
        self, query: str, model: str, filters: Filters, limit: int
    ) -> Sequence[RankedChunk]:
        if not query.strip() or limit <= 0:
            return []
        return await self._rank(_keyword_query(query, model, filters, limit))

    async def semantic(
        self, vector: Sequence[float], model: str, filters: Filters, limit: int, threshold: float
    ) -> Sequence[RankedChunk]:
        if (
            not 0 < len(vector) <= 4096
            or limit <= 0
            or not isfinite(threshold)
            or not all(isfinite(value) for value in vector)
            or not any(vector)
        ):
            return []
        return await self._rank(_semantic_query(vector, model, filters, limit, threshold))

    async def _rank(self, statement: Select[tuple[object, ...]]) -> Sequence[RankedChunk]:
        async with self._connection() as connection:
            rows = (await connection.execute(statement)).mappings()
            return [RankedChunk(chunk=_chunk(row), score=float(row["score"])) for row in rows]
