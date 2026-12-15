import json
from collections.abc import Sequence
from pathlib import Path

import pytest

from app.rag.ingest import Ingestor, chunk_text, load_manifest, parse_snapshot
from app.rag.memory import MemoryIndex
from app.rag.models import Filters, Index, RankedChunk, Source
from app.rag.retrieval import RetrievalResult, Retriever

_MODEL = "fixture-v1"
_SCOPE = "realm/site"


def _source(
    name: str = "promo", *, scope: str = _SCOPE, version: str = "1", category: str = "rules"
) -> Source:
    return Source(
        id=name,
        uri=f"project://knowledge/{name}",
        title=name.capitalize(),
        version=version,
        kind="project",
        category=category,
        scope=scope,
        approved=True,
    )


class FixtureEmbedder:
    def __init__(self) -> None:
        self.calls: list[str] = []
        self.vector = [1.0, 0.0]
        self.fail_on: str | None = None

    async def embed(self, text: str) -> list[float]:
        self.calls.append(text)
        if self.fail_on and self.fail_on in text:
            raise RuntimeError("test provider failure")
        return self.vector.copy()


def _manifest(root: Path, *rows: tuple[str, dict[str, object]]) -> Path:
    path = root / "manifest.json"
    path.write_text(
        json.dumps({"sources": [{"path": name, "source": source} for name, source in rows]}),
        encoding="utf-8",
    )
    return path


def test_heading_windows_preserve_hierarchy_overlap_and_fences() -> None:
    text = parse_snapshot(
        "\ufeff# Promotions\r\nRules\r\n-----\r\none two three four five   \r\n"
        "## NEXT\r\n```js\r\n# literal\r\n```\r\n"
    )
    assert chunk_text(text, max_tokens=4, overlap_tokens=1) == (
        "# Promotions\n## Rules\n\none two three four",
        "# Promotions\n## Rules\n\nfour five",
        "# Promotions\n## NEXT\n\n```js\n# literal\n```",
    )
    assert chunk_text("# Same\none two\n# Same\none two") == ("# Same\n\none two",)
    assert chunk_text("# Intro\n## Empty") == ("# Intro\n\n## Empty",)
    long_word = "x" * 8000 + "y" * 8000 + "z" * 8000
    windows = chunk_text(long_word, max_tokens=1000, overlap_tokens=0)
    assert "".join(windows) == long_word
    assert all(len(window) <= 6000 for window in windows)


@pytest.mark.asyncio
async def test_ingest_manifest_uses_local_format_and_drops_html_noise(tmp_path: Path) -> None:
    (tmp_path / "promotion.html").write_text(
        "<header>Reference</header><nav>Skip menu</nav><script>Skip script</script>"
        '<h1>Rules &amp; limits</h1><p>Read the <a href="https://invalid.example/doc">'
        "promotion reference</a>.</p><pre><code># literal\n  field</code></pre>",
        encoding="utf-8",
    )
    (tmp_path / "notes.md").write_text("\ufeff## Note\nReviewed project note.", encoding="utf-8")
    (tmp_path / "literal.txt").write_text("<p>Literal text tag</p>", encoding="utf-8")
    rows = (("promotion.html", "promo"), ("notes.md", "notes"), ("literal.txt", "literal"))
    manifest = _manifest(tmp_path, *((path, _source(name).model_dump()) for path, name in rows))
    index = MemoryIndex()
    ingestor = Ingestor(index, FixtureEmbedder(), _MODEL)
    entries = load_manifest(manifest)
    for entry in entries:
        await ingestor.ingest_snapshot(entry)

    html_chunks = await index.prior(entries[0].source, _MODEL)
    text = "\n".join(chunk.text for chunk in html_chunks)
    assert "# Rules & limits" in text
    assert "Read the promotion reference." in text
    assert "    # literal\n      field" in text
    assert "Skip" not in text and "invalid.example" not in text
    assert (await index.prior(entries[1].source, _MODEL))[
        0
    ].text == "## Note\n\nReviewed project note."
    assert (await index.prior(entries[2].source, _MODEL))[0].text == "<p>Literal text tag</p>"
    assert parse_snapshot("<!-- local export --><h2>Terms</h2><p>Text</p>") == "## Terms\n\nText"


@pytest.mark.parametrize(
    "path",
    ["../notes.md", "/notes.md", r"C:\notes.md", "https://invalid.example/rag.md", "NUL.txt"],
)
def test_manifest_rejects_nonlocal_paths(tmp_path: Path, path: str) -> None:
    manifest = _manifest(tmp_path, (path, _source().model_dump()))
    with pytest.raises(ValueError, match="relative"):
        load_manifest(manifest)


def test_manifest_requires_explicit_approval_and_unique_identity(tmp_path: Path) -> None:
    (tmp_path / "notes.md").write_text("Notes.", encoding="utf-8")
    source = _source().model_dump()
    path = _manifest(tmp_path, ("notes.md", {**source, "approved": 1}))
    with pytest.raises(ValueError, match="approved"):
        load_manifest(path)
    path = _manifest(tmp_path, ("notes.md", source), ("notes.md", source))
    with pytest.raises(ValueError, match="Duplicate source"):
        load_manifest(path)
    path.write_text('{"sources": [], "sources": []}', encoding="utf-8")
    with pytest.raises(ValueError, match="duplicate fields"):
        load_manifest(path)


@pytest.mark.asyncio
async def test_ingestion_reuses_unchanged_chunks_and_reindexes_per_model() -> None:
    index: Index = MemoryIndex()
    embedder = FixtureEmbedder()
    ingestor = Ingestor(index, embedder, _MODEL)
    source = _source()
    initial = "# Terms\none valid\n# Limits\nlimit is five"
    first = await ingestor.ingest(source, initial)
    original = await index.prior(source, _MODEL)
    assert first.chunk_count == first.embedded == 2
    same = await ingestor.ingest(source, initial.replace("\n", " \r\n") + "\n")
    assert same.skipped and same.fingerprint == first.fingerprint and len(embedder.calls) == 2

    updated = _source(version="2")
    changed = "# Terms\none valid\n# Limits\nlimit is ten"
    second = await ingestor.ingest(updated, changed)
    active = await index.prior(source, _MODEL)
    assert second.embedded == second.reused == 1
    assert active[0].id == original[0].id and active[1].id != original[1].id
    assert all(chunk.source == updated for chunk in active)
    assert not await index.keyword("five", _MODEL, Filters(scope=_SCOPE), 8)

    metadata_only = await ingestor.ingest(_source(version="3"), changed)
    assert metadata_only.reused == 2 and metadata_only.embedded == 0
    assert metadata_only.fingerprint != second.fingerprint
    embedder.vector = [0.0, 1.0]
    refresh = await ingestor.ingest(_source(version="3"), changed, reindex=True)
    assert refresh.embedded == 2 and refresh.reused == 0 and not refresh.skipped
    assert refresh.fingerprint == metadata_only.fingerprint
    assert all(chunk.vector == (0.0, 1.0) for chunk in await index.prior(source, _MODEL))

    alternate = await Ingestor(index, embedder, "fixture-v2").ingest(updated, changed)
    assert alternate.embedded == 2 and alternate.fingerprint != second.fingerprint
    assert (await index.prior(source, "fixture-v2"))[0].id != active[0].id


@pytest.mark.asyncio
async def test_provider_failure_and_invalid_replacements_preserve_prior_document() -> None:
    index = MemoryIndex()
    embedder = FixtureEmbedder()
    ingestor = Ingestor(index, embedder, _MODEL)
    source = _source()
    first = await ingestor.ingest(source, "# Terms\nvalid discount\n# Limits\na prior rule")
    before = await index.prior(source, _MODEL)
    embedder.fail_on = "provider fails"
    with pytest.raises(RuntimeError, match="provider failure"):
        await ingestor.ingest(_source(version="2"), "# Terms\nnew rule\n# Failure\nprovider fails")
    assert embedder.calls[-2:] == ["# Terms\n\nnew rule", "# Failure\n\nprovider fails"]
    with pytest.raises(ValueError, match="byte limit"):
        await ingestor.ingest(source, "é" * 500_001)
    with pytest.raises(ValueError, match="indexable content"):
        await ingestor.ingest(source, "<script>not content</script>")
    embedder.vector = [1.0]
    with pytest.raises(ValueError, match="dimensions changed"):
        await ingestor.ingest(source, "# Terms\nvalid discount\n# Limits\na changed rule")
    assert await index.fingerprint(source, _MODEL) == first.fingerprint
    assert await index.prior(source, _MODEL) == before


@pytest.mark.asyncio
async def test_memory_filters_precede_keyword_and_cosine_ranking() -> None:
    index = MemoryIndex()
    embedder = FixtureEmbedder()
    ingest = Ingestor(index, embedder, _MODEL)
    await ingest.ingest(_source("in-scope"), "Promotion limit")
    await ingest.ingest(_source("other-scope", scope="realm/other"), "Promotion limit")
    await ingest.ingest(_source("public-doc", scope="public"), "Promotion limit")
    await ingest.ingest(_source("public-unique", scope="public"), "Reference terminology")
    await ingest.ingest(_source("different-category", category="auth"), "Promotion limit")
    await ingest.ingest(
        _source("different-kind").model_copy(update={"kind": "example"}), "Promotion limit"
    )
    embedder.vector = [0.0, 1.0]
    await ingest.ingest(_source("unrelated"), "Promotion methods")
    await Ingestor(index, embedder, "fixture-v2").ingest(_source("other-model"), "Promotion limit")
    filters = Filters(scope=_SCOPE, category="rules", kinds=("project",))
    keyword = await index.keyword("promotion limit", _MODEL, filters, 1)
    semantic = await index.semantic([3.0, 0.0], _MODEL, filters, 10, 0.5)
    assert [row.chunk.source.id for row in keyword] == ["in-scope"]
    assert [row.chunk.source.id for row in semantic] == ["in-scope"]
    assert semantic[0].score == pytest.approx(1.0)
    assert not await index.semantic([1.0], _MODEL, filters, 10, 0.0)
    assert not await index.keyword("unmatched", _MODEL, filters, 10)

    with_public = filters.model_copy(update={"include_public": True})
    hits = await Retriever(index, None, _MODEL).retrieve("promotion limit", with_public)
    # Identical private and public chunks deduplicate only after scope-aware retrieval.
    assert [row.chunk.text for row in hits] == ["Promotion limit", "Promotion methods"]
    public = await Retriever(index, None, _MODEL).retrieve("terminology", with_public)
    assert [row.chunk.source.id for row in public] == ["public-unique"]
    semantic = await index.semantic([1.0, 0.0], _MODEL, with_public, 10, 0.5)
    assert {row.chunk.source.id for row in semantic} == {"in-scope", "public-doc", "public-unique"}


class FixedRankIndex(MemoryIndex):
    def __init__(self, keyword: Sequence[RankedChunk], semantic: Sequence[RankedChunk]) -> None:
        super().__init__()
        self.keyword_hits = keyword
        self.semantic_hits = semantic
        self.semantic_calls = 0

    async def keyword(
        self, query: str, model: str, filters: Filters, limit: int
    ) -> Sequence[RankedChunk]:
        assert query == "comparison question" and model == _MODEL and limit == 5
        return self.keyword_hits

    async def semantic(
        self,
        vector: Sequence[float],
        model: str,
        filters: Filters,
        limit: int,
        threshold: float,
    ) -> Sequence[RankedChunk]:
        self.semantic_calls += 1
        assert tuple(vector) == (1.0, 0.0) and model == _MODEL and limit == 5 and threshold == 0.5
        return self.semantic_hits


@pytest.mark.asyncio
async def test_fusion_rewards_agreement_and_deduplicates_before_result_limit() -> None:
    embedder = FixtureEmbedder()
    memory = MemoryIndex()
    ingest = Ingestor(memory, embedder, _MODEL)
    source = _source("keyword")
    copy = _source("semantic-copy")
    overlap = _source("agreement")
    excluded = _source("different-site", scope="other")
    weak = _source("weak")
    for doc, text in (
        (source, "Same content"),
        (copy, "Same content"),
        (overlap, "Agreed content"),
        (excluded, "Not approved for this site"),
        (weak, "Too weak"),
    ):
        await ingest.ingest(doc, text)

    async def hit(doc: Source, score: float) -> RankedChunk:
        return RankedChunk(chunk=(await memory.prior(doc, _MODEL))[0], score=score)

    keyword = (await hit(excluded, 99), await hit(source, 10), await hit(overlap, 8))
    sem = (await hit(copy, 0.9), await hit(overlap, 0.8), await hit(weak, 0.49))
    index = FixedRankIndex(keyword, sem)
    retriever = Retriever(
        index, embedder, _MODEL, limit=3, candidate_limit=5, semantic_threshold=0.5, rrf_k=10
    )
    hits = await retriever.retrieve(" comparison question ", Filters(scope=_SCOPE))
    assert isinstance(hits, RetrievalResult) and hits.mode == "hybrid"
    assert [row.chunk.text for row in hits] == ["Agreed content", "Same content"]
    assert [row.score for row in hits] == pytest.approx([2 / 12, 1 / 11])


@pytest.mark.asyncio
async def test_keyword_only_and_degraded_results_are_explicit() -> None:
    index = MemoryIndex()
    embedder = FixtureEmbedder()
    await Ingestor(index, embedder, _MODEL).ingest(_source(), "Promotion qualifier.")
    embedder.calls.clear()
    embedder.fail_on = "qualifier"
    filters = Filters(scope=_SCOPE)
    retriever = Retriever(index, embedder, _MODEL)
    keyword = await retriever.retrieve("qualifier", filters, keyword_only=True)
    assert isinstance(keyword, RetrievalResult) and keyword.mode == "keyword_only"
    assert keyword.degraded_reason is None and not embedder.calls
    fallback = await retriever.retrieve("qualifier", filters)
    assert isinstance(fallback, RetrievalResult) and fallback.mode == "keyword_degraded"
    assert fallback.hits == keyword.hits and fallback.degraded_reason == "embedding_failed"
    missing = await Retriever(index, None, _MODEL).retrieve("qualifier", filters)
    assert isinstance(missing, RetrievalResult) and missing.mode == "keyword_degraded"
    assert missing.hits == keyword.hits and missing.degraded_reason == "embedding_unavailable"
    assert not await retriever.retrieve("  ", filters)
    assert embedder.calls == ["qualifier"]
    embedder.fail_on = None
    embedder.vector = [float("nan"), 1.0]
    invalid = await retriever.retrieve("qualifier", filters)
    assert isinstance(invalid, RetrievalResult) and invalid.hits == keyword.hits
    assert invalid.mode == "keyword_degraded" and invalid.degraded_reason == "embedding_failed"


@pytest.mark.asyncio
async def test_index_failure_is_not_mislabeled_as_provider_degradation() -> None:
    class BrokenSemanticIndex(MemoryIndex):
        async def semantic(
            self,
            vector: Sequence[float],
            model: str,
            filters: Filters,
            limit: int,
            threshold: float,
        ) -> Sequence[RankedChunk]:
            raise RuntimeError("index unavailable")

    retriever = Retriever(BrokenSemanticIndex(), FixtureEmbedder(), _MODEL)
    with pytest.raises(RuntimeError, match="index unavailable"):
        await retriever.retrieve("question", Filters(scope=_SCOPE))
