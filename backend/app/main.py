from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import timedelta
from typing import Annotated, cast

import httpx
from fastapi import APIRouter, Depends, FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.staticfiles import StaticFiles
from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from starlette.exceptions import HTTPException

from app.ai.advanced import PromotionIntelligence
from app.ai.examples import ExampleMemory
from app.ai.planner import AttributeRegistry, Field
from app.ai.provider import GeminiProvider
from app.api import bm, chat, knowledge, mutations, promotions
from app.api.deps import (
    Access,
    ApiError,
    get_access,
    handle_api_error,
    handle_api_validation,
    handle_scapi_error,
)
from app.bm_auth import BmAuthenticator
from app.config import Settings
from app.errors import handle_http_error
from app.guards import ActorRateLimit, GuardedRequests
from app.identity import OidcVerifier
from app.integrations.sfcc.adapters import Promotions
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.config import Scope
from app.integrations.sfcc.errors import ScapiError
from app.integrations.sfcc.oauth import AccountManager
from app.integrations.sfcc.wire import Search
from app.rag.answer import GroundedAnswers
from app.rag.postgres import PostgresIndex
from app.rag.retrieval import Retriever
from app.rag.runtime import create_knowledge_engine
from app.readiness import Check, Readiness
from app.services.chat import ChatService
from app.services.mutations import MutationService
from app.services.promotions import PromotionCache
from app.services.shared_cache import RedisPromotionCache, SharedStore
from app.telemetry import Telemetry, install_telemetry


def get_http_client(request: Request) -> httpx.AsyncClient | None:
    client = request.app.state.http_client
    return client if isinstance(client, httpx.AsyncClient) else None


def create_app(
    settings: Settings | None = None, *, transport: httpx.AsyncBaseTransport | None = None
) -> FastAPI:
    config = Settings() if settings is None else settings
    telemetry = Telemetry(
        log_level=config.log_level,
        otlp_endpoint=str(config.otlp_trace_endpoint) if config.otlp_trace_endpoint else None,
    )
    logger = telemetry.logger
    attributes = AttributeRegistry(
        Field(field.name, field.kind, field.many, field.choices, source="getPromotion")
        for field in config.custom_promotion_fields
    )
    examples = ExampleMemory()

    def local_cache() -> PromotionCache:
        return PromotionCache(
            ttl=timedelta(seconds=config.catalog_ttl_seconds),
            stale_window=timedelta(seconds=config.catalog_stale_seconds),
        )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        policy = config.sfcc_transport
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(
                connect=policy.connect, read=policy.read, write=policy.write, pool=policy.pool
            ),
            limits=httpx.Limits(
                max_connections=policy.concurrency + 4,
                max_keepalive_connections=policy.concurrency,
            ),
            trust_env=False,
            transport=transport,
        ) as client:
            app.state.http_client = client
            checks: list[Check] = []
            provider = (
                GeminiProvider(client, config.gemini, telemetry=telemetry)
                if config.gemini
                else None
            )
            if provider is not None:
                checks.append(Check("gemini", provider.health, required=False))
            app.state.gemini = provider
            app.state.chat = ChatService(
                advanced=PromotionIntelligence(attributes, provider, examples)
            )
            if config.identity is not None:
                verifier = OidcVerifier(client, config.identity)
                app.state.verifier = verifier
                checks.append(Check("identity", verifier.health))
            sfcc = config.sfcc
            if sfcc is not None:
                oauth = AccountManager(client, sfcc.site, sfcc.reader, sfcc.writer)
                scapi = ScapiClient(client, oauth, sfcc.site, policy, telemetry=telemetry)
                app.state.scapi = scapi

                async def check_salesforce() -> bool:
                    await Promotions(scapi, "readiness").search(Search(limit=1))
                    return True

                checks.append(Check("salesforce_read", check_salesforce))
                if sfcc.writer and config.mutation_journal is not None:

                    async def check_writer_scope() -> bool:
                        await oauth.token(Scope.PROMOTIONS_WRITE)
                        return True

                    checks.append(
                        Check("salesforce_write_oauth", check_writer_scope, required=False)
                    )
            engine = None
            redis: Redis | None = None
            try:
                if config.redis_url is not None and sfcc is not None:
                    redis_client = Redis.from_url(
                        config.redis_url.get_secret_value(),
                        socket_timeout=0.25,
                        socket_connect_timeout=0.25,
                        retry=Retry(NoBackoff(), 0),
                        max_connections=64,
                    )
                    redis = redis_client

                    async def check_redis() -> bool:
                        return bool(await redis_client.ping())

                    checks.append(Check("redis", check_redis, required=False))
                    app.state.promotion_cache = RedisPromotionCache(
                        cast(SharedStore, redis_client),
                        f"{config.environment}/{sfcc.site.short_code}",
                        ttl_seconds=config.catalog_ttl_seconds,
                        stale_seconds=config.catalog_stale_seconds,
                    )
                if config.rag_database_url is not None:
                    engine = create_knowledge_engine(config.rag_database_url)
                    idx = PostgresIndex(engine)
                    model = (
                        config.gemini.embedding_model
                        if config.gemini
                        else config.rag_embedding_model
                    )
                    app.state.knowledge_index = idx
                    app.state.knowledge = GroundedAnswers(
                        Retriever(idx, provider, model, telemetry=telemetry), provider
                    )
                    checks.append(Check("knowledge_database", idx.health, required=False))
                if config.mutation_journal is not None and sfcc is not None and sfcc.writer:
                    journal = MutationService(config.mutation_journal, logger)
                    await journal.initialize()
                    app.state.mutations = journal
                    checks.append(Check("mutation_journal", journal.health))
                app.state.readiness = Readiness(checks)
                logger.info("application_started", environment=config.environment)
                yield
            finally:
                app.state.http_client = None
                app.state.scapi = None
                app.state.verifier = None
                app.state.mutations = None
                app.state.gemini = None
                app.state.knowledge = None
                app.state.knowledge_index = None
                app.state.promotion_cache = local_cache()
                app.state.readiness = None
                try:
                    if engine is not None:
                        await engine.dispose()
                finally:
                    try:
                        if redis is not None:
                            await redis.aclose()
                    finally:
                        telemetry.shutdown()
        logger.info("application_stopped")

    app = FastAPI(title="SFCC Promotion Intelligence", version="0.1.0", lifespan=lifespan)
    app.state.settings = config
    app.state.environment = config.environment
    app.state.bm_auth = BmAuthenticator(
        config.bm_shared_secret.get_secret_value(),
        config.bm_max_skew_seconds,
    )
    app.state.http_client = None
    app.state.scapi = None
    app.state.verifier = None
    app.state.mutations = None
    app.state.chat = ChatService(advanced=PromotionIntelligence(attributes, examples=examples))
    app.state.gemini = None
    app.state.knowledge = None
    app.state.knowledge_index = None
    app.state.promotion_cache = local_cache()
    app.state.readiness = None
    app.state.actor_rate_limit = ActorRateLimit(
        config.read_rate_per_minute, config.post_rate_per_minute
    )
    app.add_middleware(GuardedRequests, max_body_bytes=config.max_body_bytes)
    install_telemetry(app, telemetry)
    app.add_exception_handler(HTTPException, handle_http_error)
    app.add_exception_handler(RequestValidationError, handle_api_validation)
    app.add_exception_handler(ApiError, handle_api_error)
    app.add_exception_handler(ScapiError, handle_scapi_error)

    router = APIRouter()

    @router.get("/defaults")
    async def defaults(access: Annotated[Access, Depends(get_access)]) -> dict[str, object]:
        site = access.scapi.site
        return {
            "shortCode": site.short_code,
            "orgId": site.organization_id,
            "tenantId": site.tenant_id,
            "siteId": site.site_id,
            "model": config.gemini.model if config.gemini else "deterministic",
            "reasoningModel": config.gemini.reasoning_model if config.gemini else "deterministic",
            "hasEnvApiKey": config.gemini is not None,
            # Legacy setting badge; the server never exposes or accepts credentials.
            "hasEnvBasicAuth": True,
            "mutationConfirmations": True,
        }

    router.include_router(mutations.router)
    router.include_router(promotions.router, prefix="/promotions")
    router.include_router(chat.router)
    app.include_router(router, prefix="/api/v1")
    app.include_router(router, prefix="/api", include_in_schema=False)
    app.include_router(bm.router, prefix="/api/v1")
    app.include_router(knowledge.router, prefix="/api/v1")

    @app.get("/healthz", tags=["health"])
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/livez", tags=["health"])
    async def live() -> dict[str, str]:
        return {"status": "alive"}

    if config.metrics_enabled:

        @app.get("/metrics", include_in_schema=False)
        async def metrics() -> Response:
            data, content_type = telemetry.render_metrics()
            return Response(
                data, headers={"Content-Type": content_type, "Cache-Control": "no-store"}
            )

    @app.get("/readyz", tags=["health"], responses={503: {"description": "Startup incomplete"}})
    async def ready(
        request: Request,
        response: Response,
        client: Annotated[httpx.AsyncClient | None, Depends(get_http_client)],
    ) -> dict[str, str]:
        readiness = request.app.state.readiness
        if client is None or client.is_closed or not isinstance(readiness, Readiness):
            response.status_code = 503
            return {"status": "not_ready"}
        status = await readiness.status()
        if status["status"] == "not_ready":
            response.status_code = 503
        return status

    if config.frontend_dir is not None:
        app.mount("/", StaticFiles(directory=config.frontend_dir, html=True), name="frontend")
    return app
