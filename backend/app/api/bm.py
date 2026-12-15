"""Read-only Business Manager entry over the existing chat service."""

from __future__ import annotations

import re
from collections.abc import AsyncGenerator, Mapping
from contextlib import aclosing
from time import perf_counter
from typing import cast

import structlog
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.responses import JSONResponse

from app.api.deps import ApiError, request_id
from app.bm_auth import BmAuthenticator
from app.config import Settings
from app.guards import ActorRateLimit
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.errors import ScapiError
from app.services.chat import (
    ChatContext,
    ChatResult,
    ChatScope,
    ChatService,
    ChatStatus,
    InvalidChatMessage,
    read_session_id,
)

router = APIRouter(prefix="/bm/promotion-assistant", tags=["business-manager"])
log = structlog.get_logger()
_BM_DETAIL = re.compile(r"Show details for promotion ([\w.:/%#@+-]{1,180})\Z")

_TABLE_FIELDS = (
    "id",
    "name",
    "enabled",
    "archived",
    "promotionClass",
    "startDate",
    "endDate",
    "campaignId",
)
_LABELS = {
    "id": "Promotion ID",
    "name": "Promotion name",
    "enabled": "Enabled",
    "archived": "Archived",
    "promotionClass": "Class",
    "startDate": "Start date",
    "endDate": "End date",
    "campaignId": "Campaign",
}


class BmContext(BaseModel):
    model_config = ConfigDict(extra="ignore")

    siteId: str = Field(pattern=r"^[A-Za-z0-9_-]{1,32}$")
    environment: str = Field(pattern=r"^[A-Za-z0-9_-]{1,32}$")
    locale: str = Field(default="default", max_length=16)
    bmUser: str = Field(min_length=1, max_length=256)


class BmChatRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    message: str = Field(min_length=1, max_length=4000)
    conversationId: str
    context: BmContext


def _authenticator(request: Request) -> BmAuthenticator:
    auth = request.app.state.bm_auth
    if not isinstance(auth, BmAuthenticator):
        raise ApiError("bm_not_configured", 503, "The assistant is unavailable.")
    return auth


def _settings(request: Request) -> Settings:
    return cast(Settings, request.app.state.settings)


def _header(request: Request, name: str) -> str:
    values = request.headers.getlist(name)
    return values[0] if len(values) == 1 else ""


@router.get("/health")
async def health(request: Request) -> dict[str, str]:
    settings = _settings(request)
    _authenticator(request).verify(
        timestamp=_header(request, "X-BM-Timestamp"),
        nonce=_header(request, "X-BM-Nonce"),
        site_id=_header(request, "X-BM-Site"),
        user_login=_header(request, "X-BM-User"),
        conversation_id=_header(request, "X-BM-Conversation"),
        body=b"",
        signature=_header(request, "X-BM-Signature"),
    )
    scapi = request.app.state.scapi
    if not isinstance(scapi, ScapiClient):
        raise ApiError("salesforce_not_configured", 503, "Salesforce is not configured")
    model = settings.gemini.model if settings.gemini else "deterministic"
    return {
        "status": "ok",
        "site": scapi.site.site_id,
        "environment": settings.environment,
        "model": model,
    }


@router.post("/chat")
async def chat(request: Request) -> JSONResponse:
    started = perf_counter()
    correlation = request_id(request)
    raw = await request.body()
    settings = _settings(request)
    site = ""
    user = ""
    status = 500
    try:
        try:
            body = BmChatRequest.model_validate_json(raw)
        except ValidationError:
            status = 422
            raise ApiError("validation_error", 422, "Request is not valid.") from None
        site = body.context.siteId
        user = body.context.bmUser
        _authenticator(request).verify(
            timestamp=_header(request, "X-BM-Timestamp"),
            nonce=_header(request, "X-BM-Nonce"),
            site_id=site,
            user_login=user,
            conversation_id=body.conversationId,
            body=raw,
            signature=_header(request, "X-BM-Signature"),
        )
        conversation = read_session_id(body.conversationId)
        if conversation != body.conversationId:
            status = 422
            raise ApiError("validation_error", 422, "Request is not valid.")
        scapi = request.app.state.scapi
        if not isinstance(scapi, ScapiClient):
            status = 503
            raise ApiError("salesforce_not_configured", 503, "Salesforce is not configured")
        _authorize_target(settings, scapi, body)
        _limit(request, f"{scapi.site.organization_id}/{scapi.site.site_id}", user)
        service = request.app.state.chat
        if not isinstance(service, ChatService):
            raise ApiError("internal_error", 500, "Chat failed")
        result = await _one_result(
            service.stream_turn(
                ChatContext(
                    ChatScope(user, f"{scapi.site.organization_id}/{site}"), scapi, correlation
                ),
                _for_chat(body.message),
                conversation,
                cache_enabled=True,
                confirmation_requested=False,
            )
        )
    except ApiError as exc:
        status = exc.status
        raise
    except InvalidChatMessage:
        status = 422
        raise ApiError(
            "validation_error", 422, "Message must be text of at most 4000 characters"
        ) from None
    except TimeoutError:
        status = 504
        raise ApiError("timeout", 504, "Chat request timed out") from None
    except ScapiError:
        status = 502
        raise
    else:
        status = 200
        return JSONResponse(
            {
                "reply": result.reply,
                "blocks": _blocks(result),
                "verified": result.verified,
                "sessionId": result.session_id,
            },
            headers={"Cache-Control": "no-store"},
        )
    finally:
        log.info(
            "bm_chat",
            correlation_id=correlation,
            site=site,
            user=user,
            status=status,
            duration_ms=round((perf_counter() - started) * 1000),
        )


def _for_chat(message: str) -> str:
    """Map the Business Manager detail button onto a read the chat service already understands."""
    match = _BM_DETAIL.fullmatch(message.strip())
    if match is None:
        return message
    return f"show promotion {match.group(1)}"


def _limit(request: Request, scope: str, user: str) -> None:
    limiter = getattr(request.app.state, "actor_rate_limit", None)
    if isinstance(limiter, ActorRateLimit):
        wait = limiter.retry_after(scope, user, expensive=True)
        if wait is not None:
            raise ApiError("rate_limited", 429, "Too many requests", retry_after=wait)


def _authorize_target(settings: Settings, scapi: ScapiClient, body: BmChatRequest) -> None:
    allowed = settings.bm_site_allowlist or frozenset({scapi.site.site_id})
    if body.context.siteId not in allowed or body.context.siteId != scapi.site.site_id:
        raise ApiError("forbidden", 403, "Site is not enabled for this assistant.")
    if body.context.environment != settings.environment:
        raise ApiError("forbidden", 403, "Environment does not match this assistant.")


async def _one_result(
    events: AsyncGenerator[ChatResult | ChatStatus, None],
) -> ChatResult:
    async with aclosing(events):
        async for event in events:
            if isinstance(event, ChatResult):
                return event
    raise ApiError("internal_error", 500, "Chat failed")


def _blocks(result: ChatResult) -> list[dict[str, object]]:
    hits = [_display(row) for row in result.explorer_hits or []]
    if result.intent.kind == "inspect" and hits:
        return [{"type": "detail", "promotion": hits[0], "labels": _LABELS}]
    if result.intent.kind not in {"list", "count", "inspect"}:
        return []
    keys: list[str] = [key for key in _TABLE_FIELDS if any(key in row for row in hits)]
    custom = sorted({key for row in hits for key in row if key.startswith("c_")})[:8]
    columns = [{"key": key, "label": _LABELS.get(key, key)} for key in (*keys, *custom)]
    total = result.catalog_total if result.catalog_total is not None else len(hits)
    return [
        {
            "type": "table",
            "title": result.interpretation,
            "total": total,
            "columns": columns,
            "rows": [{key: row[key] for key in (*keys, *custom) if key in row} for row in hits],
        }
    ]


def _display(row: Mapping[str, object]) -> dict[str, object]:
    shown: dict[str, object] = {}
    for key, value in row.items():
        if isinstance(value, dict):
            text = value.get("default")
            if not isinstance(text, str):
                text = next((item for item in value.values() if isinstance(item, str)), None)
            shown[key] = text if text is not None else value
        else:
            shown[key] = value
    return shown
