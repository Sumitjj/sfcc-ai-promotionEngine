import argparse
import asyncio
from pathlib import Path

import httpx
from sqlalchemy.exc import SQLAlchemyError

from app.ai.provider import GeminiProvider, ProviderError
from app.config import Settings
from app.rag.ingest import Ingestor, load_manifest
from app.rag.postgres import PostgresIndex, PostgresIndexError
from app.rag.runtime import create_knowledge_engine


async def run(path: Path, reindex: bool) -> int:
    config = Settings()
    if config.rag_database_url is None or config.gemini is None:
        raise ValueError("Database and embedding settings are required")
    engine = create_knowledge_engine(config.rag_database_url)
    try:
        async with httpx.AsyncClient(trust_env=False) as http:
            provider = GeminiProvider(http, config.gemini)
            indexer = Ingestor(PostgresIndex(engine), provider, config.gemini.embedding_model)
            entries = await asyncio.to_thread(load_manifest, path)
            for entry in entries:
                await indexer.ingest_snapshot(entry, reindex=reindex)
            return len(entries)
    finally:
        await engine.dispose()


def main() -> None:
    parser = argparse.ArgumentParser(description="Index approved local knowledge snapshots")
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--reindex", action="store_true")
    args = parser.parse_args()
    try:
        count = asyncio.run(run(args.manifest, args.reindex))
    except (OSError, ValueError, SQLAlchemyError, ProviderError, PostgresIndexError):
        parser.exit(1, "Indexing failed; check the approved manifest and provider settings.\n")
    else:
        print(f"Checked {count} approved documents.")


if __name__ == "__main__":
    main()
