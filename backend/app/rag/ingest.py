"""Ingest explicitly approved local snapshots; source URIs are citations, not fetch targets."""

import asyncio
import hashlib
import json
import math
import re
import unicodedata
from bisect import bisect_right
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from html.parser import HTMLParser
from pathlib import Path
from typing import Final, Literal

from app.rag.models import Chunk, Embedder, Index, Source

type SnapshotFormat = Literal["markdown", "text", "html"]

MAX_SNAPSHOT_BYTES: Final = 1_000_000
_MAX_MANIFEST_BYTES: Final = 128_000
_MAX_SOURCES: Final = 128
_MAX_CHUNKS: Final = 4096
_MAX_CHUNK_CHARS: Final = 6000
_CHUNKER_VERSION: Final = "headings-v1"
_SUFFIXES: Final[dict[str, SnapshotFormat]] = {
    ".md": "markdown",
    ".markdown": "markdown",
    ".txt": "text",
    ".html": "html",
    ".htm": "html",
}
_ATX = re.compile(r"^ {0,3}(#{1,6})[ \t]+(.*)$")
_SETEXT = re.compile(r"^ {0,3}(=+|-+)\s*$")
_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
_TOKEN = re.compile(r"\S{1,32}")
_WHITESPACE = re.compile(r"\s*")
_HTML_START = re.compile(
    r"(?:<!doctype\s+html\b|"
    r"<(?:html|head|body|article|header|main|section|div|p|h[1-6]|ul|ol|dl|table|pre|"
    r"aside|blockquote|script|style|template|nav)(?=[\s/>]))",
    re.IGNORECASE,
)
_DEVICE_PATH = re.compile(r"(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)", re.IGNORECASE)
_INVALID_PATH_CHARS = re.compile(r'[\\:<>"|?*\x00-\x1f]')


@dataclass(frozen=True, slots=True)
class ManifestEntry:
    source: Source
    path: Path
    format: SnapshotFormat
    root: Path


@dataclass(frozen=True, slots=True)
class IngestResult:
    fingerprint: str
    chunk_count: int
    embedded: int
    reused: int
    skipped: bool


def _resolve_local(path: Path) -> Path:
    if str(path).startswith(("\\\\", "//")):
        raise ValueError("Snapshots and manifests must be on the local filesystem")
    resolved = path.resolve(strict=True)
    if str(resolved).startswith(("\\\\", "//")):
        raise ValueError("Snapshots and manifests must be on the local filesystem")
    return resolved


def _read_utf8(path: Path, limit: int) -> str:
    if not path.is_file():
        raise ValueError("Expected a regular local file")
    with path.open("rb") as stream:
        content = stream.read(limit + 1)
    if len(content) > limit:
        raise ValueError("Local file exceeds the byte limit")
    return content.decode("utf-8-sig")


def _within_root(path: Path, root: Path) -> Path:
    resolved = _resolve_local(path)
    if not resolved.is_relative_to(root):
        raise ValueError("Snapshot must remain within the manifest directory")
    return resolved


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Manifest contains duplicate fields")
    return fields


def load_manifest(path: Path) -> tuple[ManifestEntry, ...]:
    """Load a UTF-8 JSON object with a `sources` list of `{source, path}` entries."""
    manifest = _resolve_local(path)
    root = manifest.parent
    try:
        value: object = json.loads(
            _read_utf8(manifest, _MAX_MANIFEST_BYTES), object_pairs_hook=_unique_fields
        )
    except RecursionError as exc:
        raise ValueError("Manifest exceeds the nesting limit") from exc
    if not isinstance(value, dict) or set(value) != {"sources"}:
        raise ValueError("Expected a manifest object with a sources list")
    rows = value["sources"]
    if not isinstance(rows, list) or not 1 <= len(rows) <= _MAX_SOURCES:
        raise ValueError("Invalid manifest source count")
    seen: set[tuple[str, str]] = set()
    entries: list[ManifestEntry] = []
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"source", "path"}:
            raise ValueError("Each manifest entry needs a source and a relative path")
        metadata = row["source"]
        if not isinstance(metadata, dict) or metadata.get("approved") is not True:
            raise ValueError("Each manifest source must be explicitly approved")
        source = Source.model_validate(metadata)
        key = (source.scope, source.id)
        if key in seen:
            raise ValueError("Duplicate source ID in a manifest scope")
        seen.add(key)
        name = row["path"]
        if (
            not isinstance(name, str)
            or len(name) > 512
            or _INVALID_PATH_CHARS.search(name)
            or any(
                not part or part.rstrip(" .") != part or _DEVICE_PATH.match(part)
                for part in name.split("/")
            )
        ):
            raise ValueError("Snapshot path must be a relative, slash-separated local path")
        relative = Path(name)
        format = _SUFFIXES.get(relative.suffix.casefold())
        if format is None:
            raise ValueError("Unsupported snapshot file extension")
        snapshot = root / relative
        if not _within_root(snapshot, root).is_file():
            raise ValueError("Expected a regular local snapshot file")
        entries.append(ManifestEntry(source, snapshot, format, root))
    return tuple(entries)


def read_snapshot(entry: ManifestEntry) -> str:
    """Read the bounded, raw UTF-8 snapshot; use the entry's format when parsing."""
    return _read_utf8(_within_root(entry.path, entry.root), MAX_SNAPSHOT_BYTES)


class _HTML(HTMLParser):
    _skipped = frozenset(
        {"head", "script", "style", "template", "noscript", "nav", "footer", "svg", "iframe"}
    )
    _blocks = frozenset(
        "address article aside blockquote dd div dl dt header main p section tr ul ol".split()
    )
    _headings = frozenset(f"h{level}" for level in range(1, 7))

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._ignored: list[str] = []
        self._heading = False
        self._pre = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self._skipped:
            if len(self._ignored) >= 64:
                raise ValueError("HTML snapshot exceeds the ignored-element nesting limit")
            self._ignored.append(tag)
            return
        if self._ignored:
            return
        if tag in self._headings:
            self.parts.append(f"\n\n{'#' * int(tag[1])} ")
            self._heading = True
        elif tag == "pre":
            self.parts.append("\n\n    ")
            self._pre = True
        elif tag == "li":
            self.parts.append("\n- ")
        elif tag == "br":
            self.parts.append(" " if self._heading else "\n")
        elif tag in {"td", "th"}:
            self.parts.append(" ")
        elif tag in self._blocks:
            self.parts.append("\n\n")

    def handle_endtag(self, tag: str) -> None:
        if self._ignored:
            if tag == self._ignored[-1]:
                self._ignored.pop()
            return
        if tag in self._headings:
            self._heading = False
        if tag == "pre":
            self._pre = False
        if tag in self._headings or tag in self._blocks or tag == "pre":
            self.parts.append("\n\n")

    def handle_data(self, data: str) -> None:
        if not self._ignored:
            self.parts.append(
                data.replace("\n", "\n    ") if self._pre else re.sub(r"\s+", " ", data)
            )


def _looks_like_html(content: str) -> bool:
    position = 0
    while True:
        space = _WHITESPACE.match(content, position)
        if space is not None:
            position = space.end()
        if not content.startswith("<!--", position):
            return _HTML_START.match(content, position) is not None
        end = content.find("-->", position + 4)
        if end == -1:
            return False
        position = end + 3


def parse_snapshot(content: str, *, format: SnapshotFormat | None = None) -> str:
    """Normalize UTF-8 document text and render HTML headings into Markdown headings."""
    if len(content) > MAX_SNAPSHOT_BYTES or len(content.encode("utf-8")) > MAX_SNAPSHOT_BYTES:
        raise ValueError("Snapshot exceeds the byte limit")
    content = unicodedata.normalize("NFC", content.removeprefix("\ufeff"))
    content = content.replace("\r\n", "\n").replace("\r", "\n")
    if "\x00" in content:
        raise ValueError("Snapshot contains binary data")
    is_html = _looks_like_html(content) if format is None else format == "html"
    if is_html:
        parser = _HTML()
        parser.feed(content)
        parser.close()
        content = re.sub(r"\n{3,}", "\n\n", "".join(parser.parts))
    # Keep indentation and internal spacing: code blocks and examples may depend on it.
    return "\n".join(line.rstrip() for line in content.split("\n")).strip("\n")


def _sections(content: str) -> Iterator[tuple[str, str]]:
    headings: list[tuple[int, str]] = []
    body: list[str] = []
    fence = ""
    lines = content.split("\n")
    line_index = 0
    while line_index < len(lines):
        line = lines[line_index]
        line_index += 1
        boundary = _FENCE.fullmatch(line)
        if fence:
            if boundary and boundary[1].startswith(fence) and not boundary[2].strip():
                fence = ""
            body.append(line)
            continue
        if boundary:
            fence = boundary[1]
            body.append(line)
            continue
        atx = _ATX.fullmatch(line)
        setext = (
            _SETEXT.fullmatch(lines[line_index])
            if line_index < len(lines) and line.strip() and not line.startswith((" ", "\t"))
            else None
        )
        if atx:
            level, title = len(atx[1]), atx[2].strip()
            untrimmed = title.rstrip("#")
            if untrimmed.endswith((" ", "\t")):
                title = untrimmed.rstrip()
        elif setext:
            level, title = (1 if setext[1][0] == "=" else 2), line.strip()
            line_index += 1
        else:
            body.append(line)
            continue
        if text := "\n".join(body).strip("\n"):
            yield "\n".join(heading for _, heading in headings), text
        elif headings and headings[-1][0] >= level:
            yield "\n".join(heading for _, heading in headings[:-1]), headings[-1][1]
        body.clear()
        while headings and headings[-1][0] >= level:
            headings.pop()
        headings.append((level, f"{'#' * level} {title[:160]}"))
    if text := "\n".join(body).strip("\n"):
        yield "\n".join(heading for _, heading in headings), text
    elif headings:
        yield "\n".join(heading for _, heading in headings[:-1]), headings[-1][1]


def chunk_text(content: str, *, max_tokens: int = 300, overlap_tokens: int = 40) -> tuple[str, ...]:
    """Split normalized text with heading prefixes and approximate, bounded token windows."""
    if not 1 <= max_tokens <= 1000 or not 0 <= overlap_tokens < max_tokens:
        raise ValueError("Invalid chunk size or overlap")
    if len(content) > MAX_SNAPSHOT_BYTES:
        raise ValueError("Normalized snapshot exceeds the character limit")
    chunks: dict[str, None] = {}
    windows = 0
    for heading, text in _sections(content):
        prefix = f"{heading}\n\n" if heading else ""
        tokens = list(_TOKEN.finditer(text))
        ends = [token.end() for token in tokens]
        start = 0
        while start < len(tokens):
            windows += 1
            if windows > _MAX_CHUNKS:
                raise ValueError("Snapshot exceeds the chunk count limit")
            left = tokens[start].start()
            # Retain indentation at a window's start when it begins on a new line.
            lookbehind = max(0, left - 33)
            line_start = text.rfind("\n", lookbehind, left) + 1
            if (not lookbehind or line_start) and not text[line_start:left].strip():
                left = line_start
            stop = min(start + max_tokens, len(tokens))
            right_bound = left + _MAX_CHUNK_CHARS - len(prefix)
            stop = bisect_right(ends, right_bound, start, stop)
            chunk = prefix + text[left : ends[stop - 1]]
            chunks[chunk] = None
            if stop == len(tokens):
                break
            start = max(start + 1, stop - overlap_tokens)
    return tuple(chunks)


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _json_digest(value: object) -> str:
    return _digest(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False))


def validate_vector(values: Sequence[float]) -> tuple[float, ...]:
    """Reject embeddings that cannot participate safely in cosine search."""
    if not 1 <= len(values) <= 4096:
        raise ValueError("Invalid embedding size")
    if any(not isinstance(value, (int, float)) or not math.isfinite(value) for value in values):
        raise ValueError("Invalid embedding value")
    if not any(values):
        raise ValueError("Invalid zero embedding")
    return tuple(float(value) for value in values)


class Ingestor:
    def __init__(
        self,
        index: Index,
        embedder: Embedder,
        model: str,
        *,
        max_tokens: int = 300,
        overlap_tokens: int = 40,
    ) -> None:
        if not model.strip():
            raise ValueError("Embedding model identity is required")
        if not 1 <= max_tokens <= 1000 or not 0 <= overlap_tokens < max_tokens:
            raise ValueError("Invalid chunk size or overlap")
        self._index = index
        self._embedder = embedder
        self._model = model
        self._max_tokens = max_tokens
        self._overlap_tokens = overlap_tokens

    async def ingest(self, source: Source, content: str, *, reindex: bool = False) -> IngestResult:
        return await self._replace(source, parse_snapshot(content), reindex=reindex)

    async def ingest_snapshot(self, entry: ManifestEntry, *, reindex: bool = False) -> IngestResult:
        snapshot = await asyncio.to_thread(read_snapshot, entry)
        text = parse_snapshot(snapshot, format=entry.format)
        return await self._replace(entry.source, text, reindex=reindex)

    async def _replace(self, source: Source, content: str, *, reindex: bool) -> IngestResult:
        if source.approved is not True:
            raise ValueError("Document source must be explicitly approved")
        texts = chunk_text(
            content, max_tokens=self._max_tokens, overlap_tokens=self._overlap_tokens
        )
        if not texts:
            raise ValueError("Snapshot has no indexable content")
        digests = tuple(map(_digest, texts))
        fingerprint = _json_digest(
            [
                _CHUNKER_VERSION,
                self._model,
                source.model_dump(mode="json"),
                _digest(content),
                digests,
            ]
        )
        if not reindex and await self._index.fingerprint(source, self._model) == fingerprint:
            return IngestResult(fingerprint, len(texts), embedded=0, reused=0, skipped=True)
        prior = (
            {}
            if reindex
            else {
                chunk.digest: chunk.vector
                for chunk in await self._index.prior(source, self._model)
                if chunk.vector
            }
        )
        chunks: list[Chunk] = []
        embedded = reused = 0
        dimension = 0
        for ordinal, (text, digest) in enumerate(zip(texts, digests, strict=True)):
            cached = prior.get(digest)
            if cached is None:
                vector = validate_vector(await self._embedder.embed(text))
                embedded += 1
            else:
                vector = validate_vector(cached)
                reused += 1
            if dimension and len(vector) != dimension:
                raise ValueError("Embedding dimensions changed; verify model identity and reindex")
            dimension = len(vector)
            chunks.append(
                Chunk(
                    id=_json_digest([source.scope, source.id, self._model, ordinal, digest]),
                    digest=digest,
                    source=source,
                    ordinal=ordinal,
                    text=text,
                    vector=vector,
                )
            )
        await self._index.replace(source, self._model, fingerprint, chunks, force=reindex)
        return IngestResult(fingerprint, len(chunks), embedded, reused, skipped=False)
