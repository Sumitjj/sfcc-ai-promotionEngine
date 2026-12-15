from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from app.api.deps import Access, get_access
from app.integrations.sfcc.wire import JsonObject
from app.services.promotions import ListFilter, PromotionCache, PromotionReads

router = APIRouter(tags=["promotions"])

type BoundAccess = Annotated[Access, Depends(get_access)]
type RequiredId = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)
]
type OptionalId = Annotated[str, StringConstraints(strip_whitespace=True, max_length=256)]


class LegacyReadBody(BaseModel):
    # Existing browsers send sfccConfig. It (and any other routing override) is ignored.
    model_config = ConfigDict(extra="ignore", strict=True, hide_input_in_errors=True)


class ListBody(LegacyReadBody):
    filter: ListFilter | None = None
    cacheEnabled: bool | None = None
    forceRefresh: bool | None = None
    allowStale: bool | None = None


class PromotionBody(LegacyReadBody):
    promotionId: RequiredId


class CampaignBody(PromotionBody):
    campaignId: OptionalId | None = None


class CouponBody(LegacyReadBody):
    couponIds: Annotated[list[OptionalId | None], Field(max_length=1000)] | None = None


def get_promotion_cache(request: Request) -> PromotionCache:
    """Share one cache between reads and mutation invalidation, isolated per app."""
    cache = getattr(request.app.state, "promotion_cache", None)
    if not isinstance(cache, PromotionCache):
        cache = PromotionCache()
        request.app.state.promotion_cache = cache
    return cache


@router.post("/list")
async def list_promotions(
    request: Request, access: BoundAccess, body: ListBody | None = None
) -> JsonObject:
    options = body or ListBody()
    return await PromotionReads(access.scapi, access.request_id).list(
        get_promotion_cache(request),
        access.scope,
        options.filter,
        cache_enabled=options.cacheEnabled is not False,
        force_refresh=options.forceRefresh is True,
        allow_stale=options.allowStale is not False,
    )


@router.post("/get")
async def get_promotion(body: PromotionBody, access: BoundAccess) -> JsonObject:
    return await PromotionReads(access.scapi, access.request_id).detail(body.promotionId)


@router.post("/discount-rule")
async def get_discount_rule(body: PromotionBody, access: BoundAccess) -> JsonObject:
    return await PromotionReads(access.scapi, access.request_id).discount_rule(body.promotionId)


@router.post("/campaign")
async def get_campaign(body: CampaignBody, access: BoundAccess) -> JsonObject:
    return await PromotionReads(access.scapi, access.request_id).campaign(
        body.promotionId, body.campaignId
    )


@router.post("/coupons")
async def get_coupons(access: BoundAccess, body: CouponBody | None = None) -> JsonObject:
    options = body or CouponBody()
    return await PromotionReads(access.scapi, access.request_id).coupons(
        [identity for identity in options.couponIds or [] if identity]
    )
