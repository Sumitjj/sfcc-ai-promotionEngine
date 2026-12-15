import asyncio
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy.exc import SQLAlchemyError

from app.api.deps import Access, ApiError, get_access
from app.rag.answer import GroundedAnswers, KnowledgeAnswer
from app.rag.models import Filters, SourceKind
from app.rag.postgres import PostgresIndexError

router = APIRouter(tags=["knowledge"])


class Question(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, strict=True)
    question: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=3, max_length=1000)
    ]
    kinds: list[SourceKind] = Field(default_factory=list, max_length=4)
    category: str | None = Field(default=None, max_length=80)


@router.post("/knowledge/answer")
async def answer(
    request: Request,
    body: Question,
    access: Annotated[Access, Depends(get_access)],
) -> KnowledgeAnswer:
    service = request.app.state.knowledge
    if not isinstance(service, GroundedAnswers):
        raise ApiError("knowledge_not_configured", 503, "Document retrieval is not configured")
    try:
        async with asyncio.timeout(25):
            return await service.answer(
                body.question,
                Filters(
                    scope=access.scope,
                    include_public=True,
                    kinds=tuple(body.kinds),
                    category=body.category,
                ),
            )
    except TimeoutError:
        raise ApiError("knowledge_timeout", 504, "Document retrieval timed out") from None
    except (OSError, SQLAlchemyError, PostgresIndexError):
        raise ApiError("knowledge_unavailable", 503, "Document retrieval is unavailable") from None
    except ValueError:
        raise ApiError("invalid_question", 422, "Invalid knowledge question") from None
