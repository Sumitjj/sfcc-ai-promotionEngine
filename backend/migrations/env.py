import asyncio
import os

from alembic import context
from asyncpg import InterfaceError, PostgresError  # type: ignore[import-untyped]
from pydantic import SecretStr
from sqlalchemy.engine import URL, Connection, make_url
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

_DATABASE_URL = "PROMO_APP_RAG_DATABASE_URL"


def _migration_url() -> URL:
    secret = SecretStr(os.environ.get(_DATABASE_URL, ""))
    try:
        url = make_url(secret.get_secret_value())
        if url.drivername in {"postgres", "postgresql"}:
            url = url.set(drivername="postgresql+asyncpg")
        if url.drivername == "postgresql+asyncpg":
            return url
    except (SQLAlchemyError, ValueError):
        pass
    raise RuntimeError(f"Configure {_DATABASE_URL} with a PostgreSQL DSN")


def _migrate(connection: Connection) -> None:
    context.configure(
        connection=connection,
        version_table_schema=context.config.attributes.get("version_table_schema"),
    )
    with context.begin_transaction():
        context.run_migrations()


async def _migrate_online() -> None:
    url = _migration_url()
    try:
        engine = create_async_engine(url, poolclass=NullPool, hide_parameters=True)
        try:
            async with engine.connect() as connection:
                await connection.run_sync(_migrate)
        finally:
            await engine.dispose()
        return
    except (SQLAlchemyError, PostgresError, InterfaceError, OSError, ValueError):
        pass
    raise RuntimeError("RAG migration could not complete; verify PostgreSQL access and pgvector")


if context.is_offline_mode():
    context.configure(dialect_name="postgresql", literal_binds=True)
    with context.begin_transaction():
        context.run_migrations()
else:
    provided = context.config.attributes.get("connection")
    if isinstance(provided, Connection):
        _migrate(provided)
    else:
        asyncio.run(_migrate_online())
