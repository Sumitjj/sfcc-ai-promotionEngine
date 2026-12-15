import asyncio
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass

from pydantic import BaseModel

from app.integrations.sfcc import registry as r
from app.integrations.sfcc import wire as w
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.errors import ScapiError


@dataclass(frozen=True)
class Collection[T]:
    records: tuple[T, ...]
    total: int | None
    complete: bool
    reason: str | None = None


async def collect[T: w.WireDocument](
    fetch: Callable[[int, int], Awaitable[w.SearchPage[T] | w.DataPage[T]]],
    identify: Callable[[T], str],
    *,
    limit: int = 50,
    max_pages: int = 100,
    deadline_seconds: float = 45,
) -> Collection[T]:
    """Keep useful rows without presenting a truncated/inconsistent snapshot as complete."""
    seen: dict[str, T] = {}
    offset = 0
    total: int | None = None
    try:
        async with asyncio.timeout(deadline_seconds):
            for _ in range(max_pages):
                result = await fetch(offset, limit)
                rows = result.hits if isinstance(result, w.SearchPage) else result.data
                first_total = total
                if offset == 0:
                    total = result.total
                if (
                    (result.offset is not None and result.offset != offset)
                    or (first_total is not None and result.total != first_total)
                    or len(rows) > limit
                    or (total is not None and offset + len(rows) > total)
                ):
                    return Collection(tuple(seen.values()), total, False, "inconsistent_page")
                repeated = False
                for row in rows:
                    identity = identify(row)
                    if identity in seen:
                        repeated = True
                    else:
                        seen[identity] = row
                if repeated:
                    return Collection(tuple(seen.values()), total, False, "duplicate_rows")
                offset += len(rows)
                if offset == total or (total is None and not rows):
                    return Collection(tuple(seen.values()), total, True)
                if not rows:
                    return Collection(tuple(seen.values()), total, False, "short_collection")
    except (TimeoutError, ScapiError) as exc:
        if not seen:
            if isinstance(exc, ScapiError):
                raise
            raise ScapiError("timeout", "pagination") from None
        reason = exc.code if isinstance(exc, ScapiError) else "timeout"
        return Collection(tuple(seen.values()), total, False, reason)
    return Collection(tuple(seen.values()), total, False, "page_budget")


@dataclass(frozen=True)
class Adapter:
    client: ScapiClient
    request_id: str | None = None

    async def call[T: BaseModel | None](
        self,
        op: r.Operation[T],
        path: Mapping[str, str] | None = None,
        *,
        body: w.WireInput | None = None,
        page: w.OffsetQuery | None = None,
    ) -> T:
        return await self.client.execute(
            op, path=path, body=body, page=page, request_id=self.request_id
        )


class Promotions(Adapter):
    async def search(self, query: w.Search) -> w.SearchPage[w.Promotion]:
        return await self.call(r.PROMOTIONS_SEARCH, body=query)

    async def scan(self, query: w.Search) -> Collection[w.Promotion]:
        async def fetch(offset: int, limit: int) -> w.SearchPage[w.Promotion]:
            return await self.search(
                w.Search(query=query.query, offset=offset, limit=limit, sorts=query.sorts)
            )

        return await collect(fetch, lambda row: row.id, limit=query.limit)

    async def get(self, identity: str) -> w.Promotion:
        return await self.call(r.GET_PROMOTION, {"id": identity})

    async def create(self, identity: str, payload: w.PromotionCreate) -> w.Promotion:
        return await self.call(r.CREATE_PROMOTION, {"id": identity}, body=payload)

    async def update(self, identity: str, payload: w.PromotionUpdate) -> w.Promotion:
        return await self.call(r.UPDATE_PROMOTION, {"id": identity}, body=payload)

    async def delete(self, identity: str) -> None:
        await self.call(r.DELETE_PROMOTION, {"id": identity})


class Rules(Adapter):
    async def get(self, identity: str) -> w.Rule:
        return await self.call(r.GET_RULE, {"id": identity})

    async def create(self, identity: str, payload: w.RuleWrite) -> w.Rule:
        return await self.call(r.CREATE_RULE, {"id": identity}, body=payload)

    async def update(self, identity: str, payload: w.RuleWrite) -> w.Rule:
        return await self.call(r.UPDATE_RULE, {"id": identity}, body=payload)

    async def delete(self, identity: str) -> None:
        await self.call(r.DELETE_RULE, {"id": identity})


class Compatibility(Adapter):
    async def get(self, identity: str) -> w.Compatibility:
        return await self.call(r.GET_COMPATIBILITY, {"id": identity})

    async def create(self, identity: str, payload: w.CompatibilityWrite) -> w.Compatibility:
        return await self.call(r.CREATE_COMPATIBILITY, {"id": identity}, body=payload)

    async def update(self, identity: str, payload: w.CompatibilityWrite) -> w.Compatibility:
        return await self.call(r.UPDATE_COMPATIBILITY, {"id": identity}, body=payload)


class Campaigns(Adapter):
    async def search(self, query: w.Search) -> w.SearchPage[w.Campaign]:
        return await self.call(r.CAMPAIGNS_SEARCH, body=query)

    async def get(self, campaign: str) -> w.Campaign:
        return await self.call(r.GET_CAMPAIGN, {"campaignId": campaign})

    async def create(self, campaign: str, payload: w.CampaignWrite) -> w.Campaign:
        return await self.call(r.CREATE_CAMPAIGN, {"campaignId": campaign}, body=payload)

    async def update(self, campaign: str, payload: w.CampaignWrite) -> w.Campaign:
        return await self.call(r.UPDATE_CAMPAIGN, {"campaignId": campaign}, body=payload)

    async def delete(self, campaign: str) -> None:
        await self.call(r.DELETE_CAMPAIGN, {"campaignId": campaign})


class Assignments(Adapter):
    async def search(self, query: w.Search) -> w.SearchPage[w.Assignment]:
        return await self.call(r.ASSIGNMENTS_SEARCH, body=query)

    async def list(self, campaign: str) -> w.DataPage[w.Assignment]:
        return await self.call(r.GET_CAMPAIGN_ASSIGNMENTS, {"campaignId": campaign})

    async def get(self, campaign: str, promotion: str) -> w.Assignment:
        return await self.call(r.GET_ASSIGNMENT, {"campaignId": campaign, "promotionId": promotion})

    async def create(
        self, campaign: str, promotion: str, payload: w.AssignmentCreate
    ) -> w.Assignment:
        return await self.call(
            r.CREATE_ASSIGNMENT, {"campaignId": campaign, "promotionId": promotion}, body=payload
        )

    async def update(
        self, campaign: str, promotion: str, payload: w.AssignmentUpdate
    ) -> w.Assignment:
        return await self.call(
            r.UPDATE_ASSIGNMENT, {"campaignId": campaign, "promotionId": promotion}, body=payload
        )

    async def delete(self, campaign: str, promotion: str) -> None:
        await self.call(r.DELETE_ASSIGNMENT, {"campaignId": campaign, "promotionId": promotion})


class Coupons(Adapter):
    async def search(self, query: w.Search) -> w.SearchPage[w.Coupon]:
        return await self.call(r.COUPONS_SEARCH, body=query)

    async def get(self, coupon: str) -> w.Coupon:
        return await self.call(r.GET_COUPON, {"couponId": coupon})

    async def create(self, coupon: str, payload: w.CouponWrite) -> w.Coupon:
        return await self.call(r.CREATE_COUPON, {"couponId": coupon}, body=payload)

    async def update(self, coupon: str, payload: w.CouponWrite) -> w.Coupon:
        return await self.call(r.UPDATE_COUPON, {"couponId": coupon}, body=payload)

    async def delete(self, coupon: str) -> None:
        await self.call(r.DELETE_COUPON, {"couponId": coupon})

    async def codes(self, coupon: str, page: w.OffsetQuery) -> w.DataPage[w.CouponCode]:
        return await self.call(r.GET_COUPON_CODES, {"couponId": coupon}, page=page)


class CatalogMetadata(Adapter):
    async def list(self, page: w.OffsetQuery) -> w.DataPage[w.Catalog]:
        return await self.call(r.GET_CATALOGS, page=page)

    async def get(self, catalog: str) -> w.Catalog:
        return await self.call(r.GET_CATALOG, {"catalogId": catalog})

    async def attributes(
        self, object_type: str, page: w.OffsetQuery
    ) -> w.DataPage[w.AttributeDefinition]:
        return await self.call(r.GET_ATTRIBUTE_DEFINITIONS, {"objectType": object_type}, page=page)
