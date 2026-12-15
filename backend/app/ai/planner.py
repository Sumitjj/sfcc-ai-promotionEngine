"""Data-only chat plans; no models, network calls, or actions are executed here.

Use ``AttributeRegistry.validate(raw) -> QueryPlan`` to validate model JSON data,
``.missing_fields(plan)`` for clarification, ``.pushdown(plan) -> wire.Search``
for a candidate scan, and ``.evaluate(plan, record) -> bool | None`` for the
full filter (including any pushed predicate). For a scan, use ``.predicate(plan)``
to validate once and get a reusable row evaluator. ``None`` means unavailable,
not a match. ``page_size`` is a wire page size, not a result limit. Only
``where`` filters rows; ``entities`` captures input for routing/clarification.

JSON predicates use ``kind``: ``comparison`` (``field``, ``op``, ``value``),
``and``/``or`` (``children``), or ``not`` (``child``). Example:
{"intent":"PROMOTION_SEARCH","where":{"kind":"comparison","field":"enabled",
"op":"equals","value":false}}. Custom fields are supplied by the caller's
trusted, scoped registry configuration, never by a plan or a returned row.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime
from enum import StrEnum
from math import isfinite
from operator import ge, gt, le, lt
from types import MappingProxyType
from typing import Annotated, Literal, Self

from pydantic import (
    BaseModel,
    ConfigDict,
    StringConstraints,
    ValidationError,
    field_validator,
    model_validator,
)
from pydantic import Field as ModelField
from pydantic.config import JsonDict
from pydantic_core import PydanticCustomError

from app.integrations.sfcc import registry as scapi
from app.integrations.sfcc import wire

MAX_DEPTH = 6
MAX_NODES = 40
MAX_CHILDREN = 8
MAX_VALUES = 32
MAX_PLAN_BYTES = 32_768

_FIELD = r"^[A-Za-z][A-Za-z0-9_]{0,127}$"
_CUSTOM_FIELD = re.compile(r"c_[A-Za-z][A-Za-z0-9_]{0,125}")
_INSTANT = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]"
    r"(?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)

type FieldName = Annotated[str, StringConstraints(pattern=_FIELD)]
type Text = Annotated[str, StringConstraints(min_length=1, max_length=260)]
type EntityId = Annotated[
    str, StringConstraints(min_length=1, max_length=180, pattern=r"^[\w.:/%#@+-]+$")
]
type Scalar = Text | bool | int | float
type Values = Annotated[tuple[Scalar, ...], ModelField(strict=False, max_length=MAX_VALUES)]
type Ids = Annotated[tuple[EntityId, ...], ModelField(strict=False, max_length=MAX_VALUES)]
type Operator = Literal[
    "equals",
    "not_equals",
    "in",
    "contains",
    "contains_any",
    "contains_all",
    "lt",
    "lte",
    "gt",
    "gte",
    "before",
    "after",
    "between",
    "exists",
    "is_null",
]


class PlanError(ValueError):
    """A stable error code and safe message; never contains supplied input."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        super().__init__(message)


def _shape_error(error: ValidationError) -> PlanError:
    errors = error.errors(include_url=False, include_context=False, include_input=False)
    if any(entry["type"] == "plan_too_complex" for entry in errors):
        return PlanError("plan_too_complex", "The filter exceeds the plan complexity limit.")
    return PlanError("invalid_plan", "The query plan has an invalid shape.")


class IntentType(StrEnum):
    PROMOTION_SEARCH = "PROMOTION_SEARCH"
    PROMOTION_DETAILS = "PROMOTION_DETAILS"
    PROMOTION_CREATE = "PROMOTION_CREATE"
    PROMOTION_UPDATE = "PROMOTION_UPDATE"
    PROMOTION_DELETE = "PROMOTION_DELETE"
    CAMPAIGN_SEARCH = "CAMPAIGN_SEARCH"
    COUPON_SEARCH = "COUPON_SEARCH"
    PROMOTION_RULE_SEARCH = "PROMOTION_RULE_SEARCH"
    PROMOTION_ANALYSIS = "PROMOTION_ANALYSIS"
    PROMOTION_COMPARISON = "PROMOTION_COMPARISON"
    HELP = "HELP"


type Resource = Literal["promotion", "campaign", "coupon", "rule"]


@dataclass(frozen=True)
class IntentSpec:
    resource: Resource | None
    operation_id: str | None
    search: bool = False
    filterable: bool = False
    mutation: bool = False
    required: tuple[str, ...] = ()


INTENT_REGISTRY = MappingProxyType(
    {
        IntentType.PROMOTION_SEARCH: IntentSpec(
            "promotion", scapi.PROMOTIONS_SEARCH.id, search=True, filterable=True
        ),
        IntentType.PROMOTION_DETAILS: IntentSpec(
            "promotion", scapi.GET_PROMOTION.id, required=("promotion_id",)
        ),
        IntentType.PROMOTION_CREATE: IntentSpec(
            "promotion",
            scapi.CREATE_PROMOTION.id,
            mutation=True,
            required=("promotion_id", "name", "promotion_class", "enabled"),
        ),
        IntentType.PROMOTION_UPDATE: IntentSpec(
            "promotion", scapi.UPDATE_PROMOTION.id, mutation=True, required=("promotion_id",)
        ),
        IntentType.PROMOTION_DELETE: IntentSpec(
            "promotion", scapi.DELETE_PROMOTION.id, mutation=True, required=("promotion_id",)
        ),
        IntentType.CAMPAIGN_SEARCH: IntentSpec(
            "campaign", scapi.CAMPAIGNS_SEARCH.id, search=True, filterable=True
        ),
        IntentType.COUPON_SEARCH: IntentSpec(
            "coupon", scapi.COUPONS_SEARCH.id, search=True, filterable=True
        ),
        IntentType.PROMOTION_RULE_SEARCH: IntentSpec(
            "rule", scapi.GET_RULE.id, filterable=True, required=("promotion_id",)
        ),
        IntentType.PROMOTION_ANALYSIS: IntentSpec(
            "promotion", scapi.PROMOTIONS_SEARCH.id, search=True, filterable=True
        ),
        IntentType.PROMOTION_COMPARISON: IntentSpec(
            "promotion", scapi.GET_PROMOTION.id, required=("promotion_ids",)
        ),
        IntentType.HELP: IntentSpec(None, None),
    }
)


class _PlanModel(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        strict=True,
        frozen=True,
        hide_input_in_errors=True,
        allow_inf_nan=False,
        revalidate_instances="always",
    )


def _require_tag(schema: JsonDict) -> None:
    required = schema.get("required")
    schema["required"] = ["kind", *required] if isinstance(required, list) else ["kind"]


class _TaggedNode(_PlanModel):
    model_config = ConfigDict(json_schema_extra=_require_tag)

    def model_post_init(self, context: object) -> None:
        # A constructor may use the default tag, but a serialized union needs it
        # even when the caller uses model_dump(exclude_unset=True) for sessions.
        self.model_fields_set.add("kind")


class Comparison(_TaggedNode):
    kind: Literal["comparison"] = "comparison"
    field: FieldName
    op: Operator
    value: Scalar | Values | None = None


class AllOf(_TaggedNode):
    kind: Literal["and"] = "and"
    children: Annotated[
        tuple[Predicate, ...], ModelField(strict=False, min_length=2, max_length=MAX_CHILDREN)
    ]


class AnyOf(_TaggedNode):
    kind: Literal["or"] = "or"
    children: Annotated[
        tuple[Predicate, ...], ModelField(strict=False, min_length=2, max_length=MAX_CHILDREN)
    ]


class Negation(_TaggedNode):
    kind: Literal["not"] = "not"
    child: Predicate


type Predicate = Annotated[Comparison | AllOf | AnyOf | Negation, ModelField(discriminator="kind")]


class Percentage(_PlanModel):
    type: Literal["percentage"]
    percentage: float = ModelField(ge=0, le=100)


class Amount(_PlanModel):
    type: Literal["amount"]
    amount: float = ModelField(ge=0)
    currency: Annotated[str, StringConstraints(pattern=r"^[A-Z]{3}$")] | None = None


class Qualifiers(_PlanModel):
    coupon_ids: Ids = ()
    product_ids: Ids = ()
    customer_groups: Ids = ()
    source_code_groups: Ids = ()
    required: Literal["all", "any"] | None = None


def _instant(value: object) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.utcoffset() is not None else None
    if not isinstance(value, str) or not _INSTANT.fullmatch(value):
        return None
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        return None


class EntityDates(_PlanModel):
    start_date: Text | None = None
    end_date: Text | None = None

    @field_validator("start_date", "end_date")
    @classmethod
    def require_offset(cls, value: str | None) -> str | None:
        if value is not None and _instant(value) is None:
            raise ValueError("Dates must be ISO timestamps with a timezone offset")
        return value

    @model_validator(mode="after")
    def chronological(self) -> Self:
        start, end = _instant(self.start_date), _instant(self.end_date)
        if start is not None and end is not None and start > end:
            raise ValueError("The start date must not follow the end date")
        return self


class EntityExtraction(_PlanModel):
    """Extracted user input, not a write request or proof of authorization."""

    promotion_id: EntityId | None = None
    promotion_ids: Ids = ()
    campaign_id: EntityId | None = None
    coupon_id: EntityId | None = None
    name: Text | None = None
    promotion_class: wire.PromotionClass | None = None
    enabled: bool | None = None
    exclusivity: wire.Exclusivity | None = None
    discount: Annotated[Percentage | Amount, ModelField(discriminator="type")] | None = None
    qualifiers: Qualifiers | None = None
    dates: EntityDates | None = None
    attributes: Annotated[dict[FieldName, Scalar | Values | None], ModelField(max_length=16)] = (
        ModelField(default_factory=dict)
    )

    @field_validator("promotion_id", "campaign_id", "coupon_id", "promotion_ids")
    @classmethod
    def reject_dot_segments(
        cls, value: str | tuple[str, ...] | None
    ) -> str | tuple[str, ...] | None:
        values = value if isinstance(value, tuple) else (value,)
        if any(identity in {".", ".."} for identity in values):
            raise ValueError("An entity ID cannot be a relative path segment")
        return value


class Sort(_PlanModel):
    field: FieldName
    direction: Literal["asc", "desc"] = "asc"


def _check_tree(root: object) -> None:
    if root is None:
        return
    stack = [(root, 1)]
    count = 0
    while stack:
        node, depth = stack.pop()
        count += 1
        if count > MAX_NODES or depth > MAX_DEPTH:
            raise PlanError("plan_too_complex", "The filter exceeds the plan complexity limit.")
        if isinstance(node, dict):
            kind = node.get("kind")
            children = node.get("children") if kind in ("and", "or") else None
            child = node.get("child") if kind == "not" else None
        elif isinstance(node, (AllOf, AnyOf)):
            children, child = node.children, None
        elif isinstance(node, Negation):
            children, child = None, node.child
        else:
            continue
        if isinstance(children, (list, tuple)):
            if len(children) > MAX_CHILDREN:
                raise PlanError("plan_too_complex", "The filter exceeds the plan complexity limit.")
            stack.extend((entry, depth + 1) for entry in children)
        if child is not None:
            stack.append((child, depth + 1))


class QueryPlan(_PlanModel):
    intent: Annotated[IntentType, ModelField(strict=False)]
    where: Predicate | None = None
    entities: EntityExtraction = ModelField(default_factory=EntityExtraction)
    mode: Literal["list", "count"] = "list"
    page_size: wire.PageLimit = 50
    sorts: Annotated[tuple[Sort, ...], ModelField(strict=False, max_length=5)] = ()
    evidence: Annotated[tuple[FieldName, ...], ModelField(strict=False, max_length=16)] = ()

    @model_validator(mode="before")
    @classmethod
    def bound_raw_tree(cls, value: object) -> object:
        try:
            if isinstance(value, dict):
                _check_tree(value.get("where"))
            elif isinstance(value, QueryPlan):
                _check_tree(value.where)
        except PlanError as error:
            raise PydanticCustomError(error.code, str(error)) from None
        return value


class FieldKind(StrEnum):
    STRING = "string"
    LOCALIZED_STRING = "localized_string"
    BOOLEAN = "boolean"
    INTEGER = "integer"
    NUMBER = "number"
    DATE = "date"


_PRESENCE = frozenset({"exists", "is_null"})
_EQUALITY = frozenset({"equals", "not_equals", "in"})
_ORDERED = frozenset({"lt", "lte", "gt", "gte", "between"})
_MULTI_VALUE = frozenset({"in", "contains_any", "contains_all", "between"})


@dataclass(frozen=True)
class Field:
    name: str
    kind: FieldKind
    many: bool = False
    choices: frozenset[str] = frozenset()
    # Internal enrichment metadata; custom configuration may only use its exact key.
    path: tuple[str, ...] = ()
    source: str = "document"

    @property
    def operators(self) -> frozenset[str]:
        if self.many:
            return _PRESENCE | {"contains", "contains_any", "contains_all"}
        common = _PRESENCE | _EQUALITY
        if self.kind in (FieldKind.STRING, FieldKind.LOCALIZED_STRING) and not self.choices:
            return common | {"contains"}
        if self.kind in (FieldKind.INTEGER, FieldKind.NUMBER):
            return common | _ORDERED
        if self.kind is FieldKind.DATE:
            return common | _ORDERED | {"before", "after"}
        return common


_STRING, _BOOLEAN, _DATE = FieldKind.STRING, FieldKind.BOOLEAN, FieldKind.DATE
_NUMBER, _INTEGER = FieldKind.NUMBER, FieldKind.INTEGER
_CLASS = frozenset({"product", "order", "shipping"})
_EXCLUSIVITY = frozenset({"no", "class", "global"})
_RULE_PATH = ("promotionRule", "discount")
_DISCOUNT_FIELDS = (
    Field(
        "discountType",
        _STRING,
        choices=frozenset({"percentage", "amount"}),
        path=(*_RULE_PATH, "type"),
        source=scapi.GET_RULE.id,
    ),
    Field(
        "discountPercentage", _NUMBER, path=(*_RULE_PATH, "percentage"), source=scapi.GET_RULE.id
    ),
    Field("discountAmount", _NUMBER, path=(*_RULE_PATH, "amount"), source=scapi.GET_RULE.id),
)


def _fields(*fields: Field) -> Mapping[str, Field]:
    return MappingProxyType({field.name: field for field in fields})


FIELD_METADATA: Mapping[Resource, Mapping[str, Field]] = MappingProxyType(
    {
        "promotion": _fields(
            Field("id", _STRING),
            Field("name", FieldKind.LOCALIZED_STRING),
            Field("enabled", _BOOLEAN),
            Field("archived", _BOOLEAN),
            Field("promotionClass", _STRING, choices=_CLASS),
            Field("exclusivity", _STRING, choices=_EXCLUSIVITY),
            Field("currencyCode", _STRING),
            Field("creationDate", _DATE),
            Field("lastModified", _DATE),
            Field("startDate", _DATE, source=scapi.PROMOTION_ENRICHMENT["startDate"]),
            Field("endDate", _DATE, source=scapi.PROMOTION_ENRICHMENT["endDate"]),
            Field("campaignId", _STRING, source=scapi.GET_ASSIGNMENT.id),
            Field("coupons", _STRING, many=True, source=scapi.GET_ASSIGNMENT.id),
            Field("customerGroups", _STRING, many=True, source=scapi.GET_ASSIGNMENT.id),
            Field("sourceCodeGroups", _STRING, many=True, source=scapi.GET_ASSIGNMENT.id),
            Field("tags", _STRING, many=True, source=scapi.GET_PROMOTION.id),
            Field("rank", _INTEGER, source=scapi.GET_ASSIGNMENT.id),
            *_DISCOUNT_FIELDS,
        ),
        "campaign": _fields(
            Field("campaignId", _STRING),
            Field("description", _STRING),
            Field("enabled", _BOOLEAN),
            Field("startDate", _DATE),
            Field("endDate", _DATE),
            Field("coupons", _STRING, many=True),
            Field("customerGroups", _STRING, many=True),
            Field("sourceCodeGroups", _STRING, many=True),
        ),
        "coupon": _fields(
            Field("couponId", _STRING),
            Field("description", _STRING),
            Field("enabled", _BOOLEAN),
            Field(
                "type",
                _STRING,
                choices=frozenset({"single_code", "multiple_codes", "system_codes"}),
            ),
        ),
        "rule": _fields(
            Field("promotionId", _STRING),
            Field(
                "promotionClass", _STRING, choices=_CLASS, path=("promotionRule", "promotionClass")
            ),
            *_DISCOUNT_FIELDS,
        ),
    }
)


type Atom = str | bool | int | float | datetime
type Record = wire.Promotion | wire.Campaign | wire.Coupon | wire.Rule | Mapping[str, object]
type Result = bool | None
type Term = tuple[str, Literal["is", "one_of"], tuple[str | bool, ...]]

_EMPTY_FIELDS: Mapping[str, Field] = MappingProxyType({})
_PUSH_FIELDS = ("id", "enabled", "exclusivity")
_ORDER: Mapping[str, Callable[[Atom, Atom], bool]] = {
    "lt": lt,
    "before": lt,
    "lte": le,
    "gt": gt,
    "after": gt,
    "gte": ge,
}


def _atom(field: Field, value: object) -> Atom | None:
    match field.kind:
        case FieldKind.STRING | FieldKind.LOCALIZED_STRING:
            if isinstance(value, str) and (not field.choices or value in field.choices):
                return value
        case FieldKind.BOOLEAN:
            if isinstance(value, bool):
                return value
        case FieldKind.INTEGER:
            if isinstance(value, int) and not isinstance(value, bool):
                return value
        case FieldKind.NUMBER:
            if isinstance(value, int) and not isinstance(value, bool):
                return value
            if isinstance(value, float) and isfinite(value):
                return value
        case FieldKind.DATE:
            return _instant(value)
    return None


def _invalid_value() -> PlanError:
    return PlanError("invalid_field_value", "A filter or attribute value does not fit its field.")


def _expected(field: Field, clause: Comparison) -> tuple[Atom, ...]:
    if clause.op in _PRESENCE:
        if clause.value is not None:
            raise _invalid_value()
        return ()
    value = clause.value
    if clause.op in _MULTI_VALUE:
        if (
            not isinstance(value, tuple)
            or not value
            or (clause.op == "between" and len(value) != 2)
        ):
            raise _invalid_value()
        values = value
    else:
        if value is None or isinstance(value, tuple):
            raise _invalid_value()
        values = (value,)
    result: list[Atom] = []
    for entry in values:
        if (atom := _atom(field, entry)) is None:
            raise _invalid_value()
        result.append(atom)
    if clause.op == "between" and not le(*result):
        raise _invalid_value()
    return tuple(result)


def _mandatory(node: Predicate | None) -> frozenset[Term]:
    if isinstance(node, AllOf):
        return frozenset().union(*(_mandatory(child) for child in node.children))
    if isinstance(node, AnyOf):
        first, *rest = node.children
        return _mandatory(first).intersection(*(_mandatory(child) for child in rest))
    if isinstance(node, Comparison) and node.field in _PUSH_FIELDS:
        values: tuple[Scalar | Values | None, ...]
        if node.op == "equals":
            op: Literal["is", "one_of"] = "is"
            values = (node.value,)
        elif node.op == "in" and isinstance(node.value, tuple):
            op = "one_of"
            values = tuple(dict.fromkeys(node.value))
        else:
            return frozenset()
        if op in scapi.PROMOTION_SEARCH_FIELDS.get(node.field, ()):
            terms = tuple(value for value in values if isinstance(value, (str, bool)))
            if len(terms) == len(values):
                return frozenset({(node.field, op, terms)})
    return frozenset()


_MISSING = object()


def _read(row: Mapping[str, object], field: Field) -> object:
    if field.name in {"discountPercentage", "discountAmount"}:
        rule = row.get("promotionRule")
        discount = rule.get("discount") if isinstance(rule, Mapping) else None
        expected = "percentage" if field.name == "discountPercentage" else "amount"
        if not isinstance(discount, Mapping) or discount.get("type") != expected:
            return _MISSING
    current: object = row
    for part in field.path or (field.name,):
        if not isinstance(current, Mapping):
            return _MISSING
        current = current.get(part, _MISSING)
    return current


def _actual(field: Field, raw: object) -> tuple[Atom, ...] | None:
    if field.many:
        if not isinstance(raw, (list, tuple)):
            return None
        values: Iterable[object] = raw
    elif field.kind is FieldKind.LOCALIZED_STRING and isinstance(raw, Mapping):
        values = raw.values()
    else:
        values = (raw,)
    result = []
    for value in values:
        if (atom := _atom(field, value)) is None:
            return None
        result.append(atom)
    return tuple(result)


def _compare(actual: tuple[Atom, ...], op: Operator, expected: tuple[Atom, ...]) -> bool:
    if op in ("equals", "not_equals"):
        found = expected[0] in actual
        return not found if op == "not_equals" else found
    if op in ("in", "contains_any"):
        return any(entry in actual for entry in expected)
    if op == "contains_all":
        return all(entry in actual for entry in expected)
    if op == "contains":
        return expected[0] in actual
    if op == "between":
        return bool(le(expected[0], actual[0]) and le(actual[0], expected[1]))
    return _ORDER[op](actual[0], expected[0])


type RowPredicate = Callable[[Mapping[str, object]], Result]


def _compile(node: Predicate, fields: Mapping[str, Field]) -> RowPredicate:
    if isinstance(node, (AllOf, AnyOf)):
        conjunction = isinstance(node, AllOf)
        children = tuple(_compile(child, fields) for child in node.children)

        def boolean_group(row: Mapping[str, object]) -> Result:
            unknown = False
            for child in children:
                outcome = child(row)
                if outcome is (not conjunction):
                    return outcome
                unknown |= outcome is None
            return None if unknown else conjunction

        return boolean_group
    if isinstance(node, Negation):
        child = _compile(node.child, fields)

        def negate(row: Mapping[str, object]) -> Result:
            outcome = child(row)
            return None if outcome is None else not outcome

        return negate

    field, op = fields[node.field], node.op
    expected = _expected(field, node)

    def compare(row: Mapping[str, object]) -> Result:
        raw = _read(row, field)
        if raw is _MISSING:
            return None
        if raw is None:
            return True if op == "is_null" else False if op == "exists" else None
        actual = _actual(field, raw)
        if actual is None:
            return None
        if op == "exists":
            return True
        if op == "is_null":
            return False
        if op == "contains" and not field.many:
            # Localized strings search all supplied locales; text indexing is not equivalent.
            needle = str(expected[0]).casefold()
            return any(needle in str(value).casefold() for value in actual)
        return _compare(actual, op, expected)

    return compare


class AttributeRegistry:
    """Trusted metadata for one scope; pass configured promotion Field entries at setup."""

    def __init__(self, custom_fields: Iterable[Field] = ()) -> None:
        promotion = dict(FIELD_METADATA["promotion"])
        for field in custom_fields:
            if (
                not _CUSTOM_FIELD.fullmatch(field.name)
                or field.name in promotion
                or not isinstance(field.kind, FieldKind)
                or field.path
                or (field.choices and field.kind is not FieldKind.STRING)
            ):
                raise PlanError("invalid_metadata", "A configured custom field is invalid.")
            promotion[field.name] = field
        self._fields: Mapping[Resource, Mapping[str, Field]] = MappingProxyType(
            {**FIELD_METADATA, "promotion": MappingProxyType(promotion)}
        )

    def fields_for(self, intent: IntentType) -> Mapping[str, Field]:
        resource = INTENT_REGISTRY[intent].resource
        return self._fields[resource] if resource is not None else _EMPTY_FIELDS

    def validate(self, plan: object) -> QueryPlan:
        try:
            if isinstance(plan, QueryPlan):
                _check_tree(plan.where)
            parsed = QueryPlan.model_validate(plan)
        except ValidationError as error:
            raise _shape_error(error) from None
        return self._validate_semantics(parsed)

    def validate_json(self, plan: str | bytes) -> QueryPlan:
        if len(plan) > MAX_PLAN_BYTES or (
            isinstance(plan, str)
            and len(plan.encode("utf-8", errors="surrogatepass")) > MAX_PLAN_BYTES
        ):
            raise PlanError("plan_too_complex", "The query plan exceeds the size limit.")
        try:
            parsed = QueryPlan.model_validate_json(plan)
        except ValidationError as error:
            raise _shape_error(error) from None
        return self._validate_semantics(parsed)

    def _validate_semantics(self, plan: QueryPlan) -> QueryPlan:
        spec = INTENT_REGISTRY[plan.intent]
        fields = self.fields_for(plan.intent)
        _check_tree(plan.where)
        if plan.where is not None:
            if not spec.filterable:
                raise PlanError("unsupported_filter", "This intent does not accept a filter.")
            self._validate_filter(plan.where, fields)
        if plan.sorts:
            keys = {sort.field for sort in plan.sorts}
            if (
                not spec.search
                or spec.resource != "promotion"
                or len(keys) != len(plan.sorts)
                or not keys <= scapi.PROMOTION_SORT_FIELDS
            ):
                raise PlanError(
                    "unsupported_sort", "This search does not support the requested sort."
                )
        if (plan.mode != "list" or plan.page_size != 50) and not spec.search:
            raise PlanError("unsupported_search", "This intent does not accept search options.")
        if any(name not in fields for name in plan.evidence):
            raise PlanError("unknown_field", "A requested field is not registered for this intent.")
        for name, value in plan.entities.attributes.items():
            field = fields.get(name)
            if field is None or not name.startswith("c_"):
                raise PlanError("unknown_field", "An extracted custom attribute is not registered.")
            if value is not None and _actual(field, value) is None:
                raise _invalid_value()
        return plan

    def _validate_filter(self, node: Predicate, fields: Mapping[str, Field]) -> None:
        if isinstance(node, Comparison):
            field = fields.get(node.field)
            if field is None:
                raise PlanError(
                    "unknown_field", "A filter field is not registered for this intent."
                )
            if node.op not in field.operators:
                raise PlanError(
                    "unsupported_operator", "A filter operator is not supported for its field."
                )
            _expected(field, node)
        elif isinstance(node, Negation):
            self._validate_filter(node.child, fields)
        else:
            for child in node.children:
                self._validate_filter(child, fields)

    def missing_fields(self, plan: object) -> tuple[str, ...]:
        parsed = self.validate(plan)
        entities = parsed.entities
        missing = [
            key
            for key in INTENT_REGISTRY[parsed.intent].required
            if getattr(entities, key) is None
            or (key == "promotion_ids" and len(set(entities.promotion_ids)) < 2)
        ]
        if parsed.intent is IntentType.PROMOTION_UPDATE and not (
            entities.name is not None
            or entities.enabled is not None
            or entities.promotion_class is not None
            or entities.exclusivity is not None
            or entities.discount is not None
            or (entities.qualifiers is not None and entities.qualifiers.model_fields_set)
            or (entities.dates is not None and entities.dates.model_fields_set)
            or entities.attributes
        ):
            missing.append("changes")
        return tuple(missing)

    def pushdown(self, plan: object) -> wire.Search:
        parsed = self.validate(plan)
        spec = INTENT_REGISTRY[parsed.intent]
        operation = scapi.OPERATIONS.get(spec.operation_id or "")
        if not spec.search or operation is None or operation.request is not wire.Search:
            raise PlanError("unsupported_search", "This intent has no SCAPI search operation.")
        query: wire.MatchAll | wire.TermQuery = wire.MatchAll()
        # Campaign and coupon search have no published per-field allowlist here.
        if operation is scapi.PROMOTIONS_SEARCH:
            mandatory = _mandatory(parsed.where)
            if mandatory:
                field, op, values = min(
                    mandatory,
                    key=lambda term: (_PUSH_FIELDS.index(term[0]), len(term[2]), repr(term)),
                )
                query = wire.TermQuery(
                    termQuery=wire.Term(fields=[field], operator=op, values=list(values))
                )
        return wire.Search(
            query=query,
            limit=parsed.page_size,
            sorts=[wire.Sort(field=sort.field, sortOrder=sort.direction) for sort in parsed.sorts]
            or None,
        )

    def predicate(self, plan: object) -> Callable[[Record], Result]:
        parsed = self.validate(plan)
        if parsed.where is None:
            return lambda _row: True
        evaluate = _compile(parsed.where, self.fields_for(parsed.intent))

        def predicate(row: Record) -> Result:
            return evaluate(
                row.model_dump(exclude_unset=True) if isinstance(row, wire.WireDocument) else row
            )

        return predicate

    def evaluate(self, plan: object, record: Record) -> Result:
        return self.predicate(plan)(record)
