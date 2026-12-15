from dataclasses import dataclass
from types import MappingProxyType
from typing import Literal

from pydantic import BaseModel

from app.integrations.sfcc import wire as w
from app.integrations.sfcc.config import Scope

type Verb = Literal["GET", "POST", "PUT", "PATCH", "DELETE"]


@dataclass(frozen=True)
class Operation[T: BaseModel | None]:
    id: str
    method: Verb
    path: str
    response: type[T]
    request: type[w.WireInput] | None = None
    scope: Scope = Scope.PROMOTIONS
    site: bool = True
    query: tuple[str, ...] = ()
    success: tuple[int, ...] = (200,)
    tenant_gated: bool = False

    @property
    def replay_safe(self) -> bool:
        return self.method == "GET" or self.request is w.Search

    @property
    def pagination(self) -> Literal["body", "query"] | None:
        if self.request is w.Search:
            return "body"
        return "query" if self.query else None


PROMOTION_SEARCH_FIELDS = MappingProxyType(
    {
        "id": frozenset({"is", "one_of", "text"}),
        "name": frozenset({"is", "one_of", "text"}),
        "enabled": frozenset({"is", "one_of"}),
        "exclusivity": frozenset({"is", "one_of"}),
    }
)
PROMOTION_SORT_FIELDS = frozenset((*PROMOTION_SEARCH_FIELDS, "promotionClass"))
PROMOTION_ENRICHMENT = MappingProxyType(
    {
        "startDate": "promotion detail or campaign assignment schedule",
        "endDate": "promotion detail or campaign assignment schedule",
        "c_*": "observed or registered promotion detail attribute",
        "discount": "getPromotionDiscountRule",
        "campaign": "getCampaign",
        "coupon": "getCampaignPromotionAssignment then getCoupon",
        "compatibility": "getPromotionCompatibility",
    }
)

_PROMOS = "/pricing/promotions/v1/organizations/{organizationId}/promotions"
_PROMO = _PROMOS + "/{id}"
_RULE = _PROMO + "/discount-rule"
_COMPAT = _PROMO + "/compatibility"
_CAMPAIGNS = "/pricing/campaigns/v1/organizations/{organizationId}/campaigns"
_CAMPAIGN = _CAMPAIGNS + "/{campaignId}"
_CAMPAIGN_PROMOS = _CAMPAIGN + "/promotions"
_ASSIGNMENT = _CAMPAIGN_PROMOS + "/{promotionId}"
_ASSIGNMENTS = "/pricing/assignments/v1/organizations/{organizationId}/assignments"
_COUPONS = "/pricing/coupons/v1/organizations/{organizationId}/coupons"
_COUPON = _COUPONS + "/{couponId}"
_CATALOGS = "/product/catalogs/v1/organizations/{organizationId}/catalogs"
_ATTRIBUTES = (
    "/dx/object-definitions/v1/organizations/{organizationId}"
    "/system/object-types/{objectType}/attribute-definitions"
)
_PAGE = ("limit", "offset")
_RW = Scope.PROMOTIONS_WRITE

PROMOTIONS_SEARCH = Operation(
    "promotionsSearch", "POST", _PROMOS, w.SearchPage[w.Promotion], w.Search
)
GET_PROMOTION = Operation("getPromotion", "GET", _PROMO, w.Promotion)
CREATE_PROMOTION = Operation("createPromotion", "PUT", _PROMO, w.Promotion, w.PromotionCreate, _RW)
UPDATE_PROMOTION = Operation(
    "updatePromotion", "PATCH", _PROMO, w.Promotion, w.PromotionUpdate, _RW
)
DELETE_PROMOTION = Operation(
    "deletePromotion", "DELETE", _PROMO, type(None), scope=_RW, success=(204,)
)
GET_RULE = Operation("getPromotionDiscountRule", "GET", _RULE, w.Rule)
CREATE_RULE = Operation(
    "createPromotionDiscountRule",
    "PUT",
    _RULE,
    w.Rule,
    w.RuleWrite,
    _RW,
    success=(200, 201),
    tenant_gated=True,
)
UPDATE_RULE = Operation(
    "updatePromotionDiscountRule", "PATCH", _RULE, w.Rule, w.RuleWrite, _RW, tenant_gated=True
)
DELETE_RULE = Operation(
    "deletePromotionDiscountRule",
    "DELETE",
    _RULE,
    type(None),
    scope=_RW,
    success=(204,),
    tenant_gated=True,
)
GET_COMPATIBILITY = Operation("getPromotionCompatibility", "GET", _COMPAT, w.Compatibility)
CREATE_COMPATIBILITY = Operation(
    "createPromotionCompatibility",
    "PUT",
    _COMPAT,
    w.Compatibility,
    w.CompatibilityWrite,
    _RW,
    success=(200, 201),
    tenant_gated=True,
)
UPDATE_COMPATIBILITY = Operation(
    "updatePromotionCompatibility",
    "PATCH",
    _COMPAT,
    w.Compatibility,
    w.CompatibilityWrite,
    _RW,
    tenant_gated=True,
)
CAMPAIGNS_SEARCH = Operation(
    "campaignsSearch", "POST", _CAMPAIGNS, w.SearchPage[w.Campaign], w.Search
)
GET_CAMPAIGN = Operation("getCampaign", "GET", _CAMPAIGN, w.Campaign)
CREATE_CAMPAIGN = Operation("createCampaign", "PUT", _CAMPAIGN, w.Campaign, w.CampaignWrite, _RW)
UPDATE_CAMPAIGN = Operation("updateCampaign", "PATCH", _CAMPAIGN, w.Campaign, w.CampaignWrite, _RW)
DELETE_CAMPAIGN = Operation(
    "deleteCampaign", "DELETE", _CAMPAIGN, type(None), scope=_RW, success=(204,)
)
GET_CAMPAIGN_ASSIGNMENTS = Operation(
    "getCampaignPromotionAssignments", "GET", _CAMPAIGN_PROMOS, w.DataPage[w.Assignment]
)
GET_ASSIGNMENT = Operation("getCampaignPromotionAssignment", "GET", _ASSIGNMENT, w.Assignment)
CREATE_ASSIGNMENT = Operation(
    "assignPromotionToCampaign",
    "PUT",
    _ASSIGNMENT,
    w.Assignment,
    w.AssignmentCreate,
    _RW,
    success=(200, 201),
    tenant_gated=True,
)
UPDATE_ASSIGNMENT = Operation(
    "updateCampaignPromotionAssignment", "PATCH", _ASSIGNMENT, w.Assignment, w.AssignmentUpdate, _RW
)
DELETE_ASSIGNMENT = Operation(
    "unassignPromotionFromCampaign", "DELETE", _ASSIGNMENT, type(None), scope=_RW, success=(204,)
)
ASSIGNMENTS_SEARCH = Operation(
    "assignmentsSearch", "POST", _ASSIGNMENTS, w.SearchPage[w.Assignment], w.Search
)
COUPONS_SEARCH = Operation("couponsSearch", "POST", _COUPONS, w.SearchPage[w.Coupon], w.Search)
GET_COUPON = Operation("getCoupon", "GET", _COUPON, w.Coupon)
CREATE_COUPON = Operation("createCoupon", "PUT", _COUPON, w.Coupon, w.CouponWrite, _RW)
UPDATE_COUPON = Operation("updateCoupon", "PATCH", _COUPON, w.Coupon, w.CouponWrite, _RW)
DELETE_COUPON = Operation("deleteCoupon", "DELETE", _COUPON, type(None), scope=_RW, success=(204,))
GET_COUPON_CODES = Operation(
    "getCouponCodes", "GET", _COUPON + "/codes", w.DataPage[w.CouponCode], query=_PAGE
)
GET_CATALOGS = Operation(
    "getCatalogs",
    "GET",
    _CATALOGS,
    w.DataPage[w.Catalog],
    scope=Scope.CATALOGS,
    site=False,
    query=_PAGE,
)
GET_CATALOG = Operation(
    "getCatalog", "GET", _CATALOGS + "/{catalogId}", w.Catalog, scope=Scope.CATALOGS, site=False
)
GET_ATTRIBUTE_DEFINITIONS = Operation(
    "getAttributeDefinitions",
    "GET",
    _ATTRIBUTES,
    w.DataPage[w.AttributeDefinition],
    scope=Scope.OBJECT_DEFINITIONS,
    site=False,
    query=_PAGE,
)

OPERATIONS = MappingProxyType(
    {
        op.id: op
        for op in (
            PROMOTIONS_SEARCH,
            GET_PROMOTION,
            CREATE_PROMOTION,
            UPDATE_PROMOTION,
            DELETE_PROMOTION,
            GET_RULE,
            CREATE_RULE,
            UPDATE_RULE,
            DELETE_RULE,
            GET_COMPATIBILITY,
            CREATE_COMPATIBILITY,
            UPDATE_COMPATIBILITY,
            CAMPAIGNS_SEARCH,
            GET_CAMPAIGN,
            CREATE_CAMPAIGN,
            UPDATE_CAMPAIGN,
            DELETE_CAMPAIGN,
            GET_CAMPAIGN_ASSIGNMENTS,
            GET_ASSIGNMENT,
            CREATE_ASSIGNMENT,
            UPDATE_ASSIGNMENT,
            DELETE_ASSIGNMENT,
            ASSIGNMENTS_SEARCH,
            COUPONS_SEARCH,
            GET_COUPON,
            CREATE_COUPON,
            UPDATE_COUPON,
            DELETE_COUPON,
            GET_COUPON_CODES,
            GET_CATALOGS,
            GET_CATALOG,
            GET_ATTRIBUTE_DEFINITIONS,
        )
    }
)
