import argparse
import asyncio
import hashlib
import json
import re
from pathlib import Path
from statistics import mean
from time import perf_counter

from pydantic import BaseModel, TypeAdapter

from app.rag.answer import GroundedAnswers
from app.rag.ingest import Ingestor, load_manifest
from app.rag.memory import MemoryIndex
from app.rag.models import Filters
from app.rag.retrieval import Retriever


class FixtureEmbedder:
    """Deterministic signed term hashing for offline plumbing/evaluation, not production."""

    async def embed(self, text: str) -> list[float]:
        values = [0.0] * 96
        aliases = {"authorization": "oauth", "verification": "confirmation", "coupon": "qualifier"}
        for token in re.findall(r"[a-z0-9][a-z0-9_-]+", text.lower()):
            token = aliases.get(token, token)
            digest = hashlib.blake2s(token.encode(), digest_size=4).digest()
            index = int.from_bytes(digest[:2]) % len(values)
            values[index] += -1 if digest[2] & 1 else 1
        if not any(values):
            values[0] = 1.0
        return values


class Scenario(BaseModel):
    question: str
    sources: list[str]
    fact: str
    status: str


async def evaluate(
    manifest: Path,
    dataset: Path,
    *,
    k: int = 3,
) -> dict[str, dict[str, float | int]]:
    data = TypeAdapter(list[Scenario]).validate_json(await asyncio.to_thread(dataset.read_bytes))
    embedder, index, model = FixtureEmbedder(), MemoryIndex(), "fixture-term-hash-v1"
    indexer = Ingestor(index, embedder, model)
    for entry in await asyncio.to_thread(load_manifest, manifest):
        await indexer.ingest_snapshot(entry)
    retriever = Retriever(index, embedder, model)
    answers = GroundedAnswers(retriever)
    filters = Filters(scope="f_ecom_eval_s01/Fixture", include_public=True)
    output: dict[str, dict[str, float | int]] = {}
    for mode in ("keyword", "hybrid"):
        precision, recall, ranks, timings = [], [], [], []
        right_answers, grounded, valid_citations, eligible_citations = 0, 0, 0, 0
        for case in data:
            keyword_only = mode == "keyword"
            started = perf_counter()
            hits = tuple(
                await retriever.retrieve(case.question, filters, keyword_only=keyword_only)
            )
            timings.append((perf_counter() - started) * 1000)
            ids = [row.chunk.source.id for row in hits[:k]]
            relevant = set(ids).intersection(case.sources)
            if case.sources:
                precision.append(len(relevant) / k)
                recall.append(len(relevant) / len(set(case.sources)))
                ranks.append(
                    next((1 / pos for pos, ref in enumerate(ids, 1) if ref in case.sources), 0.0)
                )
            answer = await answers.answer(case.question, filters, keyword_only=keyword_only)
            if answer.status == case.status and (
                not case.fact or case.fact.casefold() in answer.answer.casefold()
            ):
                right_answers += 1
            chunks = {result.chunk.id: result.chunk for result in hits}
            for citation in answer.citations:
                doc = chunks.get(citation.chunk_id)
                valid_citations += int(
                    doc is not None
                    and citation.quote in doc.text
                    and citation.uri == doc.source.uri
                    and citation.version == doc.source.version
                )
                eligible_citations += 1
                grounded += int(citation.source_id in case.sources)
        p95 = sorted(timings)[min(len(timings) - 1, (95 * len(timings)) // 100)]
        output[mode] = {
            "cases": len(data),
            "precision_at_k": mean(precision),
            "recall_at_k": mean(recall),
            "mrr_at_k": mean(ranks),
            "answer_correctness": right_answers / len(data),
            "citation_accuracy": valid_citations / max(1, eligible_citations),
            "context_relevance": grounded / max(1, eligible_citations),
            # With extractive answers this checks each displayed claim literally exists.
            "faithfulness": valid_citations / max(1, eligible_citations),
            "retrieval_p95_ms": round(p95, 3),
        }
    return output


def main() -> None:
    parser = argparse.ArgumentParser(description="Evaluate the offline knowledge fixture corpus")
    parser.add_argument("manifest", type=Path)
    parser.add_argument("dataset", type=Path)
    args = parser.parse_args()
    print(json.dumps(asyncio.run(evaluate(args.manifest, args.dataset)), indent=2))


if __name__ == "__main__":
    main()
