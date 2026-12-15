import json
from collections.abc import AsyncGenerator
from contextlib import aclosing
from typing import Annotated, cast

import anyio
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict
from starlette.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

from app.api.deps import READ, Access, ApiError, get_access
from app.integrations.sfcc.errors import ScapiError
from app.services.chat import (
    ChatContext,
    ChatResult,
    ChatScope,
    ChatService,
    ChatStatus,
    InvalidChatMessage,
)

router = APIRouter(tags=["chat"])


class ChatBody(BaseModel):
    # sfccConfig and pendingConfirmation are intentionally ignored. Neither can
    # select the Salesforce target or contribute to a server-side confirmation.
    model_config = ConfigDict(extra="ignore", hide_input_in_errors=True)
    message: object = None
    sessionId: object = None
    cacheEnabled: object = None
    confirmationChoice: object = None


def _scope(access: Access) -> ChatScope:
    return ChatScope(access.subject, access.scope)


def _service(request: Request) -> ChatService:
    return cast(ChatService, request.app.state.chat)


def _start(
    request: Request, access: Access, body: ChatBody | None
) -> AsyncGenerator[ChatResult | ChatStatus, None]:
    access.require(READ)
    data = body if body is not None else ChatBody()
    return _service(request).stream_turn(
        ChatContext(_scope(access), access.scapi, access.request_id),
        data.message,
        data.sessionId,
        cache_enabled=data.cacheEnabled is not False,
        confirmation_requested=data.confirmationChoice is not None,
    )


@router.get("/chat/history")
async def history(
    request: Request, access: Annotated[Access, Depends(get_access)], sessionId: str | None = None
) -> dict[str, object]:
    access.require(READ)
    return _service(request).history(_scope(access), sessionId)


@router.post("/chat/clear")
async def clear(
    request: Request, access: Annotated[Access, Depends(get_access)], body: ChatBody | None = None
) -> dict[str, bool]:
    access.require(READ)
    _service(request).clear(_scope(access), body.sessionId if body is not None else None)
    return {"ok": True}


@router.post("/chat")
async def chat(
    request: Request, access: Annotated[Access, Depends(get_access)], body: ChatBody | None = None
) -> dict[str, object]:
    events = _start(request, access, body)
    legacy = request.url.path.startswith("/api/chat")
    try:
        async with aclosing(events):
            async for event in events:
                if isinstance(event, ChatResult):
                    return event.payload()
    except InvalidChatMessage:
        raise ApiError(
            "validation_error",
            500 if legacy else 422,
            "Message must be text of at most 4000 characters",
        ) from None
    except TimeoutError:
        raise ApiError("timeout", 500 if legacy else 504, "Chat request timed out") from None
    raise ApiError("internal_error", 500, "Chat failed")


def _frame(event: str, data: dict[str, object]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, allow_nan=False)}\n\n"


def _stream_error(exc: Exception) -> str:
    if isinstance(exc, InvalidChatMessage):
        return "Message must be text of at most 4000 characters"
    if isinstance(exc, TimeoutError) or (isinstance(exc, ScapiError) and exc.code == "timeout"):
        return "Chat request timed out"
    if isinstance(exc, ScapiError):
        if exc.code == "not_found":
            return "Promotion not found"
        return "Salesforce could not complete the request"
    return "Chat failed"


async def _frames(
    events: AsyncGenerator[ChatResult | ChatStatus, None],
) -> AsyncGenerator[str, None]:
    try:
        async with aclosing(events):
            async for event in events:
                if isinstance(event, ChatResult):
                    if (catalog := event.catalog()) is not None:
                        yield _frame("catalog", catalog)
                    for start in range(0, len(event.reply), 48):
                        yield _frame("token", {"text": event.reply[start : start + 48]})
                    yield _frame("result", event.payload())
                    return
                yield _frame("status", {"stage": event.stage})
    except Exception as exc:
        # Headers are already committed. Cancellation is not a terminal error.
        yield _frame("error", {"error": _stream_error(exc)})
        return
    yield _frame("error", {"error": "Chat failed"})


class _ChatStream(StreamingResponse):
    def __init__(self, frames: AsyncGenerator[str, None]) -> None:
        self._frames = frames
        super().__init__(
            frames,
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        # Watch receive on every ASGI version: a send failure alone cannot detect
        # a disconnected client while the next frame is awaiting Salesforce.
        try:
            async with anyio.create_task_group() as tasks:

                async def watch_disconnect() -> None:
                    await self.listen_for_disconnect(receive)
                    tasks.cancel_scope.cancel()

                tasks.start_soon(watch_disconnect)
                try:
                    await self.stream_response(send)
                except OSError:
                    pass  # ASGI servers may also signal disconnect through send.
                finally:
                    tasks.cancel_scope.cancel()
        finally:
            with anyio.CancelScope(shield=True):
                await self._frames.aclose()


@router.post(
    "/chat/stream",
    response_class=StreamingResponse,
    responses={200: {"content": {"text/event-stream": {}}}},
)
async def stream(
    request: Request, access: Annotated[Access, Depends(get_access)], body: ChatBody | None = None
) -> StreamingResponse:
    return _ChatStream(_frames(_start(request, access, body)))
