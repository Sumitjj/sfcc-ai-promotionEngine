import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from io import StringIO
from pathlib import Path
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
import pytest_asyncio
from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.dialects.postgresql.asyncpg import PGDialect_asyncpg
from sqlalchemy.engine import Connection, make_url
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, create_async_engine
from sqlalchemy.pool import NullPool

from app.rag.models import Chunk, Filters, Index, Source
from app.rag.postgres import PostgresIndex, PostgresIndexError, _keyword_query, _semantic_query

_INI = Path(__file__).resolve().parents[1] / "alembic.ini"
_TEST_DSN = "PROMO_APP_RAG_TEST_DATABASE_URL"
_MODEL = "gemini-embedding-001"
_DIALECT = PGDialect_asyncpg()  # type: ignore[no-untyped-call]


def _source() -> Source:
    return Source(
        scope="scope-a",
        id="qualification",
        uri="project://docs/qualification",
        title="Promotion qualification",
        version="v1",
        kind="project",
        category="promotions",
        approved=True,
    )


def _chunk(source: Source, number: int, vector: tuple[float, ...], *, body: str = "") -> Chunk:
    return Chunk(
        id=f"{number:064x}",
        digest=f"{number:064x}",
        ordinal=number,
        source=source,
        text=body or "Promotion qualification requires a matching basket.",
        vector=vector,
    )


def test_keyword_query_uses_fts_and_bound_filters() -> None:
    filters = Filters(
        scope="tenant's scope",
        include_public=True,
        kinds=("project", "internal"),
        category="campaigns",
    )
    query = "issuer's eligibility"
    model = "example/model"
    compiled = _keyword_query(query, model, filters, 7).compile(
        dialect=_DIALECT, compile_kwargs={"render_postcompile": True}
    )
    sql = str(compiled)
    assert "ts_rank_cd(rag_chunks.search_vector, websearch_to_tsquery('english'::regconfig" in sql
    assert "rag_chunks.search_vector @@ websearch_to_tsquery" in sql
    assert "rag_sources.scope IN (" in sql and "rag_sources.model = " in sql
    assert "rag_sources.approved IS true" in sql
    assert "rag_sources.kind IN (" in sql and "rag_sources.category = " in sql
    assert "ORDER BY score DESC, rag_chunks.id, rag_chunks.source_id" in sql and " LIMIT $" in sql
    for value in (query, model, "campaigns", *filters.allowed_scopes, *filters.kinds):
        assert value in compiled.params.values()
        assert value not in sql
    assert 7 in compiled.params.values()


def test_semantic_query_materializes_dimension_and_scope_before_cosine() -> None:
    filters = Filters(scope="isolated-scope", kinds=("project",), category="promotions")
    vector = (1.0, *([0.0] * 3071))
    statement = _semantic_query(vector, _MODEL, filters, 7, 0.6)
    compiled = statement.compile(dialect=_DIALECT, compile_kwargs={"render_postcompile": True})
    eligible, rank = str(compiled).split(")\n SELECT", maxsplit=1)
    assert "WITH eligible AS MATERIALIZED" in eligible
    for field in ("scope", "model", "kind", "category", "approved"):
        assert f"rag_sources.{field}" in eligible.split("WHERE", maxsplit=1)[1]
    assert "rag_chunks.dimensions = " in eligible
    assert "<=>" not in eligible and "eligible.embedding <=>" in rank
    assert ".score >= " in rank and ".score <= " in rank and "ORDER BY " in rank
    assert "LIMIT $" in rank
    assert _MODEL not in str(compiled) and filters.scope not in str(compiled)
    assert "public" not in compiled.params.values()
    assert 3072 in compiled.params.values() and 0.6 in compiled.params.values()
    encoded = compiled.binds["query_vector"].type.bind_processor(_DIALECT)
    assert encoded is not None
    assert encoded(compiled.params["query_vector"]).count(",") == 3071


def test_migration_generates_upgrade_and_downgrade_sql(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PROMO_APP_RAG_DATABASE_URL", raising=False)
    upgrade = StringIO()
    command.upgrade(Config(str(_INI), output_buffer=upgrade), "head", sql=True)
    ddl = upgrade.getvalue()
    assert "CREATE EXTENSION IF NOT EXISTS vector" in ddl
    assert "embedding VECTOR," in ddl
    assert "GENERATED ALWAYS AS (vector_dims(embedding)) STORED" in ddl
    assert "GENERATED ALWAYS AS (to_tsvector('english'::regconfig, text)) STORED" in ddl
    assert "USING gin (search_vector)" in ddl
    assert "FOREIGN KEY(scope, source_id, model)" in ddl
    assert "hnsw" not in ddl.lower() and "ivfflat" not in ddl.lower()

    downgrade = StringIO()
    command.downgrade(Config(str(_INI), output_buffer=downgrade), "head:base", sql=True)
    sql = downgrade.getvalue()
    assert sql.index("DROP TABLE rag_chunks") < sql.index("DROP TABLE rag_sources")
    assert "DROP EXTENSION" not in sql


@pytest.mark.asyncio
async def test_index_errors_hide_driver_details_and_health_returns_false() -> None:
    async def unavailable() -> None:
        raise OSError("driver failure with DSN password and document text")

    engine = create_async_engine("postgresql+asyncpg://", async_creator=unavailable)
    try:
        index = PostgresIndex(engine)
        assert await index.health() is False
        with pytest.raises(PostgresIndexError, match="^RAG index unavailable$") as caught:
            await index.fingerprint(_source(), _MODEL)
        assert caught.value.__cause__ is None and caught.value.__context__ is None
        assert await index.keyword("", _MODEL, Filters(scope="scope-a"), 5) == []
        assert await index.semantic((0.0,), _MODEL, Filters(scope="scope-a"), 5, 0.1) == []
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_replace_keeps_the_fingerprint_and_writes_in_one_transaction() -> None:
    connection = Mock(spec=AsyncConnection)
    connection.execute = AsyncMock(return_value=Mock())
    engine = Mock(spec=AsyncEngine)

    @asynccontextmanager
    async def transaction() -> AsyncIterator[AsyncConnection]:
        yield connection

    engine.begin.side_effect = transaction
    index: Index = PostgresIndex(engine)
    source = _source()
    chunks = [_chunk(source, 1, (1.0, 0.0))]

    await index.replace(source, _MODEL, "snapshot-fingerprint", chunks)
    engine.begin.assert_called_once_with()
    assert connection.execute.await_count == 3
    upsert, delete, insert = connection.execute.await_args_list
    insertion = upsert.args[0].compile(dialect=_DIALECT)
    assert "ON CONFLICT (scope, id, model)" in str(insertion)
    assert "snapshot-fingerprint" in insertion.params.values()
    assert "snapshot-fingerprint" not in str(insertion)
    deletion = delete.args[0].compile(dialect=_DIALECT)
    assert "DELETE FROM rag_chunks" in str(deletion)
    assert set(deletion.params.values()) == {source.scope, source.id, _MODEL}
    assert insert.args[1][0]["embedding"] == [1.0, 0.0]
    assert insert.args[1][0]["text"] == chunks[0].text


@pytest_asyncio.fixture
async def postgres_index() -> AsyncIterator[PostgresIndex]:
    dsn = os.getenv(_TEST_DSN)
    if not dsn:
        pytest.skip(f"Set {_TEST_DSN} to an isolated PostgreSQL/pgvector test database")
    url = make_url(dsn)
    assert url.drivername in {"postgres", "postgresql", "postgresql+asyncpg"}
    url = url.set(drivername="postgresql+asyncpg")
    schema = f"rag_test_{uuid4().hex}"
    admin = create_async_engine(url, poolclass=NullPool, hide_parameters=True)
    engine = create_async_engine(
        url,
        poolclass=NullPool,
        hide_parameters=True,
        connect_args={"server_settings": {"search_path": f"{schema},public"}},
    )

    def migrate(connection: Connection, *, downgrade: bool = False) -> None:
        config = Config(
            str(_INI), attributes={"connection": connection, "version_table_schema": schema}
        )
        if downgrade:
            command.downgrade(config, "base")
        else:
            command.upgrade(config, "head")

    try:
        async with admin.begin() as connection:
            await connection.execute(text(f"CREATE SCHEMA {schema}"))
        index = PostgresIndex(engine)
        assert not await index.health()
        async with engine.connect() as connection:
            await connection.run_sync(migrate)
        assert await index.health()
        yield index
        async with engine.connect() as connection:
            await connection.run_sync(migrate, downgrade=True)
        assert not await index.health()
    finally:
        await engine.dispose()
        try:
            async with admin.begin() as connection:
                await connection.execute(text(f"DROP SCHEMA IF EXISTS {schema} CASCADE"))
        finally:
            await admin.dispose()


@pytest.mark.asyncio
async def test_postgres_scopes_ranks_and_replaces_atomic_snapshots(
    postgres_index: PostgresIndex,
) -> None:
    index = postgres_index
    source = _source()
    filters = Filters(scope=source.scope, kinds=("project",), category="promotions")
    vector = (1.0, *([0.0] * 3071))
    best = _chunk(source, 1, vector)
    other_dim = _chunk(source, 3, (1.0, 0.0), body="Basket conditions only.")
    opposite = _chunk(source, 4, (-1.0, *vector[1:]), body="Basket conditions only.")
    zero = _chunk(source, 5, tuple(0.0 for _ in vector), body="Basket conditions only.")
    assert await index.fingerprint(source, _MODEL) is None
    await index.replace(source, _MODEL, "one", [other_dim, opposite, zero, best])
    await index.replace(source, "other-model", "other", [_chunk(source, 6, vector)])
    for number, update in enumerate(
        (
            {"scope": "scope-b"},
            {"id": "other-category", "category": "campaign"},
            {"id": "other-kind", "kind": "internal"},
        ),
        start=7,
    ):
        excluded = Source.model_validate(source.model_dump() | update)
        await index.replace(excluded, _MODEL, "one", [_chunk(excluded, number, vector)])

    keyword = await index.keyword("qualified promotion OR qualification", _MODEL, filters, 10)
    assert [item.chunk for item in keyword] == [best]
    assert keyword[0].score > 0
    semantic = await index.semantic(vector, _MODEL, filters, 10, 0.5)
    assert [item.chunk for item in semantic] == [best]
    assert semantic[0].score == pytest.approx(1.0)
    assert await index.keyword("promotion", _MODEL, Filters(scope="empty"), 2) == []
    assert await index.semantic(vector, _MODEL, Filters(scope="empty"), 2, 0.5) == []
    public = Source.model_validate(source.model_dump() | {"scope": "public"})
    public_chunk = _chunk(public, 10, vector)
    await index.replace(public, _MODEL, "one", [public_chunk])
    assert [item.chunk for item in await index.keyword("promotion", _MODEL, filters, 2)] == [best]
    with_public = Filters(scope=source.scope, include_public=True)
    assert [item.chunk for item in await index.semantic(vector, _MODEL, with_public, 10, 0.5)] == [
        best,
        public_chunk,
    ]

    new_source = Source.model_validate(source.model_dump() | {"version": "v2"})
    replacement = _chunk(new_source, 2, (), body="New coupon requirements.")
    with pytest.raises(PostgresIndexError, match="^RAG index unavailable$"):
        await index.replace(new_source, _MODEL, "two", [replacement, replacement])
    assert await index.fingerprint(source, _MODEL) == "one"
    assert await index.prior(source, _MODEL) == [best, other_dim, opposite, zero]

    await index.replace(new_source, _MODEL, "two", [replacement])
    assert await index.fingerprint(source, _MODEL) == "two"
    assert await index.prior(source, _MODEL) == [replacement]
    assert await index.semantic(vector, _MODEL, filters, 10, 0.5) == []
    assert await index.fingerprint(source, "other-model") == "other"

    refreshed = Chunk.model_validate(replacement.model_dump() | {"vector": vector})
    await index.replace(new_source, _MODEL, "two", [refreshed])
    assert await index.fingerprint(source, _MODEL) == "two"
    assert [item.chunk for item in await index.semantic(vector, _MODEL, filters, 10, 0.5)] == [
        refreshed
    ]

    await index.replace(new_source, _MODEL, "three", [])
    assert await index.fingerprint(source, _MODEL) == "three"
    assert await index.prior(source, _MODEL) == []
