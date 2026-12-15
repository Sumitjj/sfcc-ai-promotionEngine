from pathlib import Path
from typing import Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    HttpUrl,
    SecretStr,
    field_validator,
    model_validator,
)
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.ai.planner import FieldKind
from app.ai.provider import GeminiSettings
from app.identity import IdentitySettings
from app.integrations.sfcc.config import Credentials, Site, TransportPolicy


class SalesforceSettings(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)

    site: Site
    reader: Credentials
    writer: Credentials | None = None


class CustomPromotionField(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)

    name: str
    kind: FieldKind
    many: bool = False
    choices: frozenset[str] = frozenset()


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="PROMO_APP_",
        env_file=".env",
        env_file_encoding="utf-8",
        env_nested_delimiter="__",
        extra="ignore",
        hide_input_in_errors=True,
    )

    environment: Literal["local", "development", "testing", "staging", "production"] = "local"
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] = "INFO"
    sfcc: SalesforceSettings | None = None
    sfcc_transport: TransportPolicy = TransportPolicy()
    identity: IdentitySettings | None = None
    mutation_journal: Path | None = None
    frontend_dir: Path | None = None
    gemini: GeminiSettings | None = None
    custom_promotion_fields: tuple[CustomPromotionField, ...] = ()
    rag_database_url: SecretStr | None = None
    rag_embedding_model: str = "gemini-embedding-001"
    redis_url: SecretStr | None = None
    catalog_ttl_seconds: int = Field(default=120, ge=10, le=86_400)
    catalog_stale_seconds: int = Field(default=900, ge=0, le=86_400)
    max_body_bytes: int = Field(default=65_536, ge=1024, le=262_144)
    read_rate_per_minute: int = Field(default=240, ge=1, le=10_000)
    post_rate_per_minute: int = Field(default=60, ge=1, le=1_000)
    metrics_enabled: bool = False
    otlp_trace_endpoint: HttpUrl | None = None
    bm_shared_secret: SecretStr = SecretStr("")
    bm_allowed_sites: str = ""
    bm_max_skew_seconds: int = Field(default=60, ge=5, le=300)

    @property
    def bm_site_allowlist(self) -> frozenset[str]:
        return frozenset(site.strip() for site in self.bm_allowed_sites.split(",") if site.strip())

    @field_validator("rag_database_url")
    @classmethod
    def async_postgres(cls, value: SecretStr | None) -> SecretStr | None:
        if value is not None and not value.get_secret_value().startswith("postgresql+asyncpg://"):
            raise ValueError("The knowledge index requires a postgresql+asyncpg URL")
        return value

    @field_validator("redis_url")
    @classmethod
    def redis_scheme(cls, value: SecretStr | None) -> SecretStr | None:
        if value is not None and not value.get_secret_value().startswith(("redis://", "rediss://")):
            raise ValueError("Redis requires a redis:// or rediss:// URL")
        return value

    @field_validator("otlp_trace_endpoint")
    @classmethod
    def trace_url(cls, value: HttpUrl | None) -> HttpUrl | None:
        if value and (value.username or value.password or value.query or value.fragment):
            raise ValueError("The trace endpoint cannot include credentials or query parameters")
        return value

    @model_validator(mode="after")
    def production_dependencies(self) -> "Settings":
        if self.environment == "production":
            if self.identity is None or self.sfcc is None:
                raise ValueError("Production requires identity and Salesforce configuration")
            if self.sfcc.writer and self.mutation_journal is None:
                raise ValueError("Salesforce write credentials require a durable mutation journal")
        return self
