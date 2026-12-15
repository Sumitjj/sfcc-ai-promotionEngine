from collections.abc import Sequence
from typing import Annotated, Literal, Protocol, Self
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

type SourceKind = Literal["salesforce", "project", "internal", "example"]


class Source(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9._-]{0,99}$")
    uri: str = Field(min_length=1, max_length=512)
    title: str = Field(min_length=1, max_length=160)
    version: str = Field(min_length=1, max_length=80)
    kind: SourceKind
    category: str = Field(min_length=1, max_length=80)
    scope: str = Field(min_length=1, max_length=96)
    approved: Literal[True]

    @field_validator("uri")
    @classmethod
    def safe_reference(cls, value: str) -> str:
        uri = urlsplit(value)
        if uri.scheme not in {"https", "project"} or uri.username or uri.password or uri.query:
            raise ValueError(
                "A document source needs an HTTPS or project reference without secrets"
            )
        if uri.scheme == "https" and not uri.hostname:
            raise ValueError("HTTPS source needs a host")
        return value

    @model_validator(mode="after")
    def provenance(self) -> Self:
        if self.kind == "internal" and self.scope == "public":
            raise ValueError("Internal sources need an explicit site scope")
        if self.kind == "salesforce" and urlsplit(self.uri).hostname not in {
            "developer.salesforce.com",
            "help.salesforce.com",
            "trailhead.salesforce.com",
        }:
            raise ValueError("Salesforce provenance requires an official documentation host")
        return self


class Chunk(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)
    id: str = Field(pattern=r"^[a-f0-9]{64}$")
    digest: str = Field(pattern=r"^[a-f0-9]{64}$")
    source: Source
    ordinal: int = Field(ge=0)
    text: str = Field(min_length=1, max_length=8000)
    vector: tuple[Annotated[float, Field(allow_inf_nan=False)], ...] = Field(
        default_factory=tuple, max_length=4096, repr=False
    )


class Filters(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)
    scope: str = Field(min_length=1, max_length=96)
    include_public: bool = False
    kinds: tuple[SourceKind, ...] = ()
    category: str | None = Field(default=None, max_length=80)

    @property
    def allowed_scopes(self) -> tuple[str, ...]:
        return (
            (self.scope, "public")
            if self.include_public and self.scope != "public"
            else (self.scope,)
        )


class RankedChunk(BaseModel):
    chunk: Chunk
    score: float


class Index(Protocol):
    async def fingerprint(self, source: Source, model: str) -> str | None: ...

    async def prior(self, source: Source, model: str) -> Sequence[Chunk]: ...

    async def replace(
        self,
        source: Source,
        model: str,
        fingerprint: str,
        chunks: Sequence[Chunk],
        *,
        force: bool = False,
    ) -> None: ...

    async def keyword(
        self, query: str, model: str, filters: Filters, limit: int
    ) -> Sequence[RankedChunk]: ...

    async def semantic(
        self, vector: Sequence[float], model: str, filters: Filters, limit: int, threshold: float
    ) -> Sequence[RankedChunk]: ...


class Embedder(Protocol):
    async def embed(self, text: str) -> list[float]: ...
