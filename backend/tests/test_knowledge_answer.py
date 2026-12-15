from pathlib import Path

import httpx
import pytest
from fastapi import Request

from app.api.deps import READ, Access, get_access
from app.config import Settings
from app.integrations.sfcc.client import ScapiClient
from app.main import create_app
from app.rag.answer import GroundedAnswers
from app.rag.evaluate import FixtureEmbedder, evaluate
from app.rag.ingest import Ingestor
from app.rag.memory import MemoryIndex
from app.rag.models import Source
from app.rag.retrieval import Retriever


@pytest.mark.asyncio
async def test_replay_measures_cited_answers_and_live_refusal() -> None:
    root = Path(__file__).parents[1]
    metrics = await evaluate(
        root / "knowledge" / "manifest.json", root / "tests" / "fixtures" / "rag_golden.json"
    )
    for mode in ("keyword", "hybrid"):
        assert metrics[mode]["cases"] == 6
        assert metrics[mode]["recall_at_k"] == 1
        assert metrics[mode]["citation_accuracy"] == 1
        assert metrics[mode]["answer_correctness"] == 1


@pytest.mark.asyncio
async def test_knowledge_route_filters_before_answer_and_never_uses_salesforce() -> None:
    scope = "f_ecom_eval_s01/Fixture"
    settings = Settings.model_validate(
        {
            "sfcc": {
                "site": {
                    "short_code": "abcd1234",
                    "organization_id": "f_ecom_eval_s01",
                    "site_id": "Fixture",
                },
                "reader": {"client_id": "reader", "client_secret": "fixture"},
            },
        }
    )

    def forbidden_request(_req: httpx.Request) -> httpx.Response:
        raise AssertionError("This test must never make a remote request")

    app = create_app(settings, transport=httpx.MockTransport(forbidden_request))

    async def fixture_access(request: Request) -> Access:
        scapi = request.app.state.scapi
        assert isinstance(scapi, ScapiClient)
        return Access(scapi, "knowledge-test", "actor", frozenset({READ}), scope)

    app.dependency_overrides[get_access] = fixture_access
    corpus = MemoryIndex()
    embedder, model = FixtureEmbedder(), "fixture-term-hash-v1"
    index = Ingestor(corpus, embedder, model)
    for entry_scope, kind, fact in [
        ("public", "project", "Promotion shell documentation explains the eligible fields."),
        (scope, "internal", "Promotion shell support is handled by the Catalog team."),
        (
            "f_ecom_zzzz_s01/Other",
            "internal",
            "Promotion shell support is handled by Private team.",
        ),
    ]:
        source = Source.model_validate(
            {
                "id": "shell",
                "uri": "project://docs/shell",
                "title": "Shell reference",
                "version": "v1",
                "kind": kind,
                "category": "shell",
                "scope": entry_scope,
                "approved": True,
            }
        )
        await index.ingest(source, fact)

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
        ) as client,
    ):
        app.state.knowledge = GroundedAnswers(Retriever(corpus, None, model))
        route = "/api/v1/knowledge/answer"
        result = await client.post(route, json={"question": "Who handles promotion shell support?"})
        assert result.status_code == 200
        assert result.json()["retrieval_mode"] == "keyword_degraded"
        assert "Catalog team" in result.json()["answer"]
        assert "Private team" not in result.text
        assert {item["provenance"] for item in result.json()["citations"]} == {
            "project",
            "internal",
        }
        selected = await client.post(
            route,
            json={
                "question": "Who handles promotion shell support?",
                "kinds": ["internal"],
            },
        )
        assert all(cite["provenance"] == "internal" for cite in selected.json()["citations"])
        live = await client.post(
            route, json={"question": "Which enabled promotions are active now?"}
        )
        assert live.json()["status"] == "live_data_required"
        assert live.json()["citations"] == []
