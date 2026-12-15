from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    StringConstraints,
    field_validator,
    model_validator,
)

type JsonObject = dict[str, JsonValue]
type PromotionClass = Literal["product", "order", "shipping"]
type Exclusivity = Literal["no", "class", "global"]
type CouponType = Literal["single_code", "multiple_codes", "system_codes"]
type PageLimit = Annotated[int, Field(ge=1, le=200)]
type Offset = Annotated[int, Field(ge=0, le=2_147_483_647)]
type Id = Annotated[str, Field(min_length=1)]
type ClockTime = Annotated[
    str, StringConstraints(pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$")
]


class WireInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class WireDocument(BaseModel):
    model_config = ConfigDict(extra="allow", strict=True, hide_input_in_errors=True)


class MatchAll(WireInput):
    matchAllQuery: dict[str, None] = Field(default_factory=dict, max_length=0)


class Term(WireInput):
    fields: list[str] = Field(min_length=1, max_length=20)
    operator: Literal["is", "one_of", "is_null", "is_not_null", "less", "greater", "not_in", "neq"]
    values: list[str | bool | int | float] | None = Field(default=None, max_length=100)

    @model_validator(mode="after")
    def check_values(self) -> Self:
        if self.operator in {"is_null", "is_not_null"}:
            if self.values is not None:
                raise ValueError("Null operators do not take values")
        elif not self.values:
            raise ValueError("This operator requires values")
        return self


class TermQuery(WireInput):
    termQuery: Term


class Text(WireInput):
    fields: list[str] = Field(min_length=1, max_length=20)
    searchPhrase: str = Field(min_length=1, max_length=260)


class TextQuery(WireInput):
    textQuery: Text


class Sort(WireInput):
    field: str
    sortOrder: Literal["asc", "desc"] = "asc"


class Search(WireInput):
    query: MatchAll | TermQuery | TextQuery = Field(default_factory=MatchAll)
    limit: PageLimit = 50
    offset: Offset = 0
    sorts: list[Sort] | None = Field(default=None, max_length=5)


class OffsetQuery(WireInput):
    limit: PageLimit = 50
    offset: Offset = 0


class PromotionUpdate(WireInput):
    # Salesforce's PATCH description is narrower than its inherited schema.
    name: dict[str, str] | None = None
    enabled: bool | None = None

    @model_validator(mode="before")
    @classmethod
    def custom_attributes(cls, value: object) -> object:
        if isinstance(value, dict) and any(
            name.startswith("c_") and len(name) == 2 for name in value if isinstance(name, str)
        ):
            raise ValueError("Custom attribute name is empty")
        return value

    model_config = ConfigDict(extra="allow")
    __pydantic_extra__: dict[str, JsonValue] = Field(init=False)

    @model_validator(mode="after")
    def allow_only_named_custom_attributes(self) -> Self:
        if any(not key.startswith("c_") for key in self.model_extra or {}):
            raise ValueError("Unsupported promotion write field")
        return self


class PromotionCreate(PromotionUpdate):
    name: dict[str, str] = Field(min_length=1)
    enabled: bool
    promotionClass: PromotionClass
    exclusivity: Exclusivity | None = None
    disableGloballyExcluded: bool | None = None
    tags: list[str] | None = None


class CampaignWrite(WireInput):
    description: str | None = None
    enabled: bool | None = None
    startDate: datetime | None = None
    endDate: datetime | None = None
    coupons: list[str] | None = None
    customerGroups: list[str] | None = None
    sourceCodeGroups: list[str] | None = None


class TimeOfDay(WireInput):
    timeFrom: ClockTime
    timeTo: ClockTime


class Recurrence(WireInput):
    dayOfWeek: (
        list[Literal["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]]
        | None
    ) = None
    timeOfDay: TimeOfDay | None = None


class Schedule(WireInput):
    startDate: datetime | None = None
    endDate: datetime | None = None
    recurrence: Recurrence | None = None


class AssignmentUpdate(WireInput):
    coupons: list[str] | None = None
    couponsBased: bool | None = None
    customerGroups: list[str] | None = None
    customerGroupsBased: bool | None = None
    rank: int | None = None
    requiredQualifier: Literal["all", "any"] | None = None
    schedule: Schedule | None = None
    sourceCodeBased: bool | None = None
    sourceCodeGroups: list[str] | None = None


class AssignmentCreate(AssignmentUpdate):
    schedule: Schedule


class CouponWrite(WireInput):
    couponId: Id
    enabled: bool
    type: CouponType
    description: str | None = None
    singleCode: str | None = Field(default=None, repr=False)


class CompatibilityWrite(WireInput):
    exclusivity: Exclusivity | None = None
    exclusivityGroup: str | None = None
    combinablePromotions: list[str] | None = None
    mutuallyExclusivePromotions: list[str] | None = None


class PercentageDiscount(WireInput):
    type: Literal["percentage"]
    percentage: float = Field(ge=0, le=100)


class AmountDiscount(WireInput):
    type: Literal["amount"]
    amount: float = Field(ge=0, allow_inf_nan=False)


class SimpleRule(WireInput):
    promotionClass: PromotionClass
    discount: PercentageDiscount | AmountDiscount


class RuleWrite(WireInput):
    # This is the verified simple-rule subset, not a generic JSON pass-through.
    promotionRule: SimpleRule


class Promotion(WireDocument):
    id: Id
    name: dict[str, str] | None = None
    promotionClass: PromotionClass | None = None
    enabled: bool | None = None
    archived: bool | None = None
    exclusivity: Exclusivity | None = None
    assignmentInformation: JsonObject | None = None


class Campaign(WireDocument):
    campaignId: Id
    enabled: bool | None = None
    coupons: list[str] | None = None
    customerGroups: list[str] | None = None
    sourceCodeGroups: list[str] | None = None


class Coupon(WireDocument):
    couponId: Id
    type: CouponType
    enabled: bool
    singleCode: str | None = Field(default=None, repr=False, exclude=True)


class CouponCode(WireDocument):
    code: str = Field(repr=False)
    issued: bool
    redemptionCount: int


class Assignment(WireDocument):
    promotionId: Id
    campaignId: Id
    schedule: JsonObject | None = None


class Catalog(WireDocument):
    id: Id


class AttributeDefinition(WireDocument):
    id: Id


class Rule(WireDocument):
    promotionRule: JsonObject | None = None
    qualifyingProducts: JsonObject | None = None
    discountedProducts: JsonObject | None = None
    excludedProducts: JsonObject | None = None
    paymentMethodQualifiers: JsonObject | None = None


class Compatibility(WireDocument):
    exclusivity: Exclusivity | None = None
    exclusivityGroup: str | None = None
    combinablePromotions: list[str] | None = None
    mutuallyExclusivePromotions: list[str] | None = None


class SearchPage[T: WireDocument](WireDocument):
    hits: list[T]
    total: Annotated[int, Field(ge=0)] | None = None
    offset: Offset | None = None

    @field_validator("hits", mode="before")
    @classmethod
    def accept_legacy_wrapped_hits(cls, value: object) -> object:
        if not isinstance(value, list):
            return value
        return [row["hit"] if isinstance(row, dict) and "hit" in row else row for row in value]


class DataPage[T: WireDocument](WireDocument):
    data: list[T]
    total: Annotated[int, Field(ge=0)] | None = None
    offset: Offset | None = None
