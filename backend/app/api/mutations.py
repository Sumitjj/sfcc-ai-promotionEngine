from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, JsonValue, StringConstraints

from app.api.deps import Access, ApiError, get_access
from app.api.promotions import get_promotion_cache
from app.services.mutations import MutationService

router = APIRouter()

type PromotionId = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)
]
type ConfirmationToken = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{32}$")]
type CurrentAccess = Annotated[Access, Depends(get_access)]


class MutationBody(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True, strict=True)
    confirmationToken: ConfirmationToken | None = None


class PromotionInput(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, strict=True)
    promotionId: PromotionId
    name: dict[str, str] | str | None = None
    enabled: bool | None = None
    promotionClass: str | None = None
    exclusivity: str | None = None
    archived: bool | None = None
    disableGloballyExcluded: bool | None = None
    searchable: bool | None = None
    tags: list[str] | None = None
    calloutMsg: dict[str, str] | str | None = None
    discountNote: str | None = None
    customAttributes: dict[str, JsonValue] = Field(default_factory=dict, max_length=100)

    def fields(self) -> dict[str, JsonValue]:
        fields: dict[str, JsonValue] = self.model_dump(
            exclude={"promotionId", "customAttributes"}, exclude_unset=True, exclude_none=True
        )
        if isinstance(self.name, str):
            fields["name"] = {"default": self.name}
        if "name" in fields and not (
            isinstance(fields["name"], dict)
            and any(isinstance(v, str) and v.strip() for v in fields["name"].values())
        ):
            raise ApiError("invalid_name", 422, "A promotion name is required")
        if self.promotionClass:
            fields["promotionClass"] = self.promotionClass.strip().lower()
        for key, value in self.customAttributes.items():
            if not key.startswith("c_") or not 3 <= len(key) <= 128:
                raise ApiError("invalid_attribute", 422, "Invalid custom attribute name")
            fields[key] = value
        return fields


class UpsertBody(MutationBody):
    promotion: PromotionInput


class DeleteBody(MutationBody):
    promotionId: PromotionId
    typedPromotionId: PromotionId | None = None


def _service(request: Request) -> MutationService:
    service = request.app.state.mutations
    if not isinstance(service, MutationService):
        raise ApiError("mutations_not_configured", 503, "Promotion changes are not configured")
    return service


async def _confirm(
    request: Request,
    access: Access,
    target: str,
    secret: str,
    *,
    destructive: bool,
) -> dict[str, object]:
    return await _service(request).confirm(
        access,
        target,
        secret,
        destructive=destructive,
        invalidate=get_promotion_cache(request).invalidate_shared,
    )


@router.post("/promotions/upsert")
async def upsert(request: Request, body: UpsertBody, access: CurrentAccess) -> dict[str, object]:
    service = _service(request)
    if body.confirmationToken:
        # Only the canonical server-side preview payload can be sent to Salesforce.
        return await _confirm(
            request, access, body.promotion.promotionId, body.confirmationToken, destructive=False
        )
    return await service.preview(access, body.promotion.promotionId, body.promotion.fields())


@router.post("/promotions/delete")
async def delete(request: Request, body: DeleteBody, access: CurrentAccess) -> dict[str, object]:
    service = _service(request)
    if body.confirmationToken:
        if body.typedPromotionId != body.promotionId:
            raise ApiError(
                "typed_confirmation_required", 422, "Type the exact promotion ID to delete"
            )
        return await _confirm(
            request, access, body.promotionId, body.confirmationToken, destructive=True
        )
    return await service.preview(access, body.promotionId, None)
