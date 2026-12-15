from pydantic import SecretStr
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine


def create_knowledge_engine(url: SecretStr) -> AsyncEngine:
    return create_async_engine(
        url.get_secret_value(),
        pool_pre_ping=True,
        pool_size=4,
        max_overflow=2,
        pool_timeout=3,
        pool_recycle=900,
        hide_parameters=True,
        connect_args={"timeout": 3.0, "command_timeout": 8.0},
    )
