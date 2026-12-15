import json
from itertools import product

import pytest

from app.ai.planner import (
    INTENT_REGISTRY,
    MAX_CHILDREN,
    MAX_DEPTH,
    MAX_PLAN_BYTES,
    AllOf,
    AttributeRegistry,
    Comparison,
    Field,
    FieldKind,
    IntentType,
    Negation,
    PlanError,
    QueryPlan,
)
from app.integrations.sfcc import registry as scapi
from app.integrations.sfcc import wire


def clause(field: str, op: str, value: object = None) -> dict[str, object]:
    return {"kind": "comparison", "field": field, "op": op, "value": value}


def group(kind: str, *children: dict[str, object]) -> dict[str, object]:
    return {"kind": kind, "children": children}


def negate(child: dict[str, object]) -> dict[str, object]:
    return {"kind": "not", "child": child}


def plan(where: object, **options: object) -> dict[str, object]:
    return {"intent": "PROMOTION_SEARCH", "where": where, **options}


def test_json_and_typed_models_share_validation() -> None:
    registry = AttributeRegistry()
    parsed = registry.validate_json(json.dumps(plan(clause("enabled", "equals", False))))
    assert parsed.intent is IntentType.PROMOTION_SEARCH
    assert parsed.where == Comparison(field="enabled", op="equals", value=False)
    assert registry.validate(parsed.model_dump(mode="json")) == parsed
    assert registry.validate(parsed) == parsed
    assert "$defs" in QueryPlan.model_json_schema()
    assert set(INTENT_REGISTRY) == set(IntentType)
    assert all(
        spec.operation_id in scapi.OPERATIONS
        for spec in INTENT_REGISTRY.values()
        if spec.operation_id is not None
    )


def test_default_tags_survive_session_roundtrip() -> None:
    registry = AttributeRegistry()
    parsed = QueryPlan(
        intent=IntentType.PROMOTION_SEARCH,
        where=AllOf(
            children=(
                Comparison(field="enabled", op="equals", value=False),
                Negation(child=Comparison(field="archived", op="equals", value=True)),
            )
        ),
    )
    saved = parsed.model_dump_json(exclude_unset=True)
    assert registry.validate_json(saved) == parsed
    schema = QueryPlan.model_json_schema()
    assert schema["$defs"]["Comparison"]["required"] == ["kind", "field", "op"]


def test_and_pushes_one_mandatory_term_and_rechecks_full_predicate() -> None:
    registry = AttributeRegistry()
    parsed = registry.validate(
        plan(
            group(
                "and",
                clause("enabled", "equals", True),
                group(
                    "and",
                    clause("id", "in", ["summer", "winter", "summer"]),
                    clause("promotionClass", "equals", "order"),
                ),
            ),
            page_size=20,
            sorts=[{"field": "promotionClass", "direction": "desc"}],
            evidence=["name"],
        )
    )
    assert registry.pushdown(parsed) == wire.Search(
        query=wire.TermQuery(
            termQuery=wire.Term(fields=["id"], operator="one_of", values=["summer", "winter"])
        ),
        limit=20,
        sorts=[wire.Sort(field="promotionClass", sortOrder="desc")],
    )
    matches = registry.predicate(parsed)
    assert matches(wire.Promotion(id="summer", enabled=True, promotionClass="order")) is True
    assert matches(wire.Promotion(id="summer", enabled=False, promotionClass="order")) is False
    assert matches(wire.Promotion(id="other", enabled=True, promotionClass="order")) is False
    assert matches(wire.Promotion(id="summer", enabled=True)) is None


def test_or_pushes_only_shared_positive_requirements_and_not_is_residual() -> None:
    registry = AttributeRegistry()
    enabled = clause("enabled", "equals", False)
    order = clause("promotionClass", "equals", "order")
    not_archived = negate(clause("archived", "equals", True))
    tree = group("or", group("and", enabled, order), group("and", not_archived, enabled))
    parsed = registry.validate(plan(tree))
    assert registry.pushdown(parsed).query == wire.TermQuery(
        termQuery=wire.Term(fields=["enabled"], operator="is", values=[False])
    )
    assert registry.evaluate(parsed, {"enabled": False, "promotionClass": "order"}) is True
    assert registry.evaluate(parsed, {"enabled": False, "archived": False}) is True
    assert registry.evaluate(parsed, {"enabled": False, "archived": True}) is None
    assert (
        registry.evaluate(
            parsed, {"enabled": False, "archived": True, "promotionClass": "shipping"}
        )
        is False
    )

    for unsupported in (group("or", enabled, order), negate(enabled), negate(tree)):
        assert isinstance(registry.pushdown(plan(unsupported)).query, wire.MatchAll)
    # Text search is a literal substring over all returned locales, unlike SCAPI text.
    name = plan(clause("name", "contains", "été"))
    assert isinstance(registry.pushdown(name).query, wire.MatchAll)
    assert registry.evaluate(name, {"name": {"default": "Summer", "fr-FR": "Prix d'ÉTÉ"}}) is True


def test_boolean_truth_tables_with_missing_values() -> None:
    registry = AttributeRegistry()
    left = clause("enabled", "equals", True)
    right = clause("archived", "equals", True)
    evaluate_and = registry.predicate(plan(group("and", left, right)))
    evaluate_or = registry.predicate(plan(group("or", left, right)))
    evaluate_not = registry.predicate(plan(negate(left)))
    outcomes = (True, False, None)
    for enabled, archived in product(outcomes, repeat=2):
        record = {
            key: value
            for key, value in (("enabled", enabled), ("archived", archived))
            if value is not None
        }
        expected_and = (
            False
            if False in (enabled, archived)
            else True
            if (enabled is True and archived is True)
            else None
        )
        expected_or = (
            True
            if True in (enabled, archived)
            else False
            if (enabled is False and archived is False)
            else None
        )
        assert evaluate_and(record) is expected_and
        assert evaluate_or(record) is expected_or
        assert evaluate_not(record) is (not enabled if enabled is not None else None)


def test_missing_explicit_null_false_empty_and_malformed_are_distinct() -> None:
    registry = AttributeRegistry()
    exists = registry.predicate(plan(clause("enabled", "exists")))
    unset = registry.predicate(plan(clause("enabled", "is_null")))
    assert exists(wire.Promotion(id="p")) is None
    assert unset(wire.Promotion(id="p")) is None
    assert exists(wire.Promotion(id="p", enabled=None)) is False
    assert unset(wire.Promotion(id="p", enabled=None)) is True
    assert exists(wire.Promotion(id="p", enabled=False)) is True
    assert unset(wire.Promotion(id="p", enabled=False)) is False
    assert exists({"enabled": 0}) is None
    equals = registry.predicate(plan(clause("enabled", "equals", False)))
    assert equals({"enabled": 0}) is None
    assert equals({"enabled": None}) is None
    assert equals({"enabled": False}) is True
    contains = registry.predicate(plan(clause("tags", "contains", "sale")))
    assert contains({}) is None
    assert contains({"tags": []}) is False
    assert contains({"tags": ["sale", False]}) is None


def test_configured_custom_fields_and_collections_are_scoped_and_typed() -> None:
    fields = [
        Field(
            "c_segments", FieldKind.STRING, many=True, choices=frozenset({"vip", "new", "staff"})
        ),
        Field("c_threshold", FieldKind.NUMBER),
        Field("c_active", FieldKind.BOOLEAN),
    ]
    registry = AttributeRegistry(fields)
    parsed = registry.validate(
        plan(
            group(
                "and",
                clause("c_segments", "contains_all", ["new", "vip"]),
                clause("c_threshold", "between", [5, 10.5]),
                clause("c_active", "equals", False),
            ),
            evidence=["c_segments"],
            entities={"attributes": {"c_segments": ["vip"], "c_active": False}},
        )
    )
    row: dict[str, object] = {
        "id": "p",
        "c_segments": ["vip", "new"],
        "c_threshold": 10.5,
        "c_active": False,
    }
    assert registry.evaluate(parsed, row) is True
    assert registry.evaluate(parsed, {**row, "c_segments": ["vip"]}) is False
    assert registry.evaluate(parsed, {**row, "c_threshold": 10.51}) is False
    assert registry.evaluate(parsed, {**row, "c_threshold": "8"}) is None
    assert isinstance(registry.pushdown(parsed).query, wire.MatchAll)
    assert registry.evaluate(plan(clause("c_segments", "contains_any", ["staff", "new"])), row)
    with pytest.raises(PlanError, match="registered"):
        AttributeRegistry().evaluate(parsed, row)
    with pytest.raises(PlanError, match="registered"):
        registry.validate(plan(clause("c_segments", "contains", "vip"), intent="CAMPAIGN_SEARCH"))
    with pytest.raises(PlanError, match="does not fit"):
        registry.validate(plan(clause("c_segments", "contains", "not-an-enum-choice")))
    with pytest.raises(PlanError, match="configured custom field"):
        AttributeRegistry([Field("enabled", FieldKind.STRING)])
    with pytest.raises(PlanError, match="configured custom field"):
        AttributeRegistry([Field("c_alias", FieldKind.STRING, path=("enabled",))])


def test_dates_use_instant_comparisons_and_require_offsets() -> None:
    registry = AttributeRegistry()
    query = plan(
        group(
            "and",
            clause("startDate", "between", ["2026-12-01T00:00:00Z", "2026-12-01T01:00:00Z"]),
            clause("endDate", "after", "2026-12-01T01:00:00Z"),
        )
    )
    row = {"startDate": "2026-12-01T05:30:00+05:30", "endDate": "2026-12-01T01:00:01Z"}
    assert registry.evaluate(query, row) is True
    assert registry.evaluate(query, {**row, "endDate": "2026-12-01T01:00:00+00:00"}) is False
    assert registry.evaluate(query, {**row, "endDate": "2026-12-01T01:00:00"}) is None
    assert registry.evaluate(query, {**row, "endDate": None}) is None
    for date in ("2026-12-01", "2026-13-01T00:00:00Z", "2026-12-01T00:00:00+05:99"):
        with pytest.raises(PlanError, match="does not fit"):
            registry.validate(plan(clause("startDate", "before", date)))


def test_rule_values_are_structured_and_discriminated() -> None:
    registry = AttributeRegistry()
    percent = plan(clause("discountPercentage", "gte", 25))
    row = wire.Promotion.model_validate(
        {"id": "p", "promotionRule": {"discount": {"type": "percentage", "percentage": 25}}}
    )
    assert registry.evaluate(percent, row) is True
    assert registry.evaluate(percent, {"calloutMsg": "25% off", "discountPercentage": 25}) is None
    assert (
        registry.evaluate(
            percent, {"promotionRule": {"discount": {"type": "amount", "percentage": 25}}}
        )
        is None
    )
    rule = plan(
        clause("discountAmount", "gte", 25),
        intent="PROMOTION_RULE_SEARCH",
        entities={"promotion_id": "p"},
    )
    assert (
        registry.evaluate(
            rule, wire.Rule(promotionRule={"discount": {"type": "amount", "amount": 25}})
        )
        is True
    )
    with pytest.raises(PlanError, match="no SCAPI search"):
        registry.pushdown(rule)


@pytest.mark.parametrize(
    ("where", "code"),
    [
        (clause("unknown", "equals", True), "unknown_field"),
        (clause("enabled", "regex", ".*"), "invalid_plan"),
        (clause("enabled", "equals", "false"), "invalid_field_value"),
        (clause("enabled", "equals", 0), "invalid_field_value"),
        (clause("enabled", "contains", True), "unsupported_operator"),
        (clause("enabled", "in", []), "invalid_field_value"),
        (clause("enabled", "exists", False), "invalid_field_value"),
        (clause("enabled", "equals", None), "invalid_field_value"),
        (clause("promotionClass", "equals", "ALL"), "invalid_field_value"),
        (clause("promotionClass", "contains", "order"), "unsupported_operator"),
        (clause("rank", "equals", 1.5), "invalid_field_value"),
        (clause("rank", "between", [5, 1]), "invalid_field_value"),
        (clause("rank", "between", [1]), "invalid_field_value"),
        (clause("rank", "between", [1, True]), "invalid_field_value"),
        (clause("discountAmount", "equals", float("nan")), "invalid_plan"),
        (clause("tags", "equals", "sale"), "unsupported_operator"),
    ],
)
def test_metadata_rejects_bad_predicates(where: object, code: str) -> None:
    with pytest.raises(PlanError) as exc:
        AttributeRegistry().validate(plan(where))
    assert exc.value.code == code


def test_pushdown_registry_for_other_resources_and_projection() -> None:
    registry = AttributeRegistry()
    for intent, identity in (("CAMPAIGN_SEARCH", "campaignId"), ("COUPON_SEARCH", "couponId")):
        query = plan(clause(identity, "equals", "x"), intent=intent, evidence=[identity])
        assert isinstance(registry.pushdown(query).query, wire.MatchAll)
        assert registry.evaluate(query, {identity: "x"}) is True
        with pytest.raises(PlanError, match="does not support"):
            registry.validate({**query, "sorts": [{"field": identity}]})
    for unsupported in ("archived", "startDate", "couponId", "c_mock"):
        with pytest.raises(PlanError, match="does not support"):
            registry.validate(plan(None, sorts=[{"field": unsupported}]))
    with pytest.raises(PlanError, match="registered"):
        registry.validate(plan(None, evidence=["couponId"]))


def test_mutations_require_entities_but_never_turn_into_search_or_execution() -> None:
    registry = AttributeRegistry([Field("c_flag", FieldKind.BOOLEAN)])
    create: dict[str, object] = {"intent": "PROMOTION_CREATE"}
    assert registry.missing_fields(create) == ("promotion_id", "name", "promotion_class", "enabled")
    create = {
        **create,
        "entities": {
            "promotion_id": "sale",
            "name": "Sale",
            "promotion_class": "order",
            "enabled": False,
            "discount": {"type": "percentage", "percentage": 20},
            "qualifiers": {"coupon_ids": ["new"], "required": "any"},
            "dates": {"start_date": "2026-12-01T00:00:00Z"},
            "attributes": {"c_flag": False},
        },
    }
    assert registry.missing_fields(create) == ()
    for intent in (
        "PROMOTION_CREATE",
        "PROMOTION_UPDATE",
        "PROMOTION_DELETE",
        "PROMOTION_DETAILS",
        "PROMOTION_COMPARISON",
        "HELP",
    ):
        with pytest.raises(PlanError, match="no SCAPI search"):
            registry.pushdown({"intent": intent})
    update = {"intent": "PROMOTION_UPDATE", "entities": {"promotion_id": "p"}}
    assert registry.missing_fields(update) == ("changes",)
    assert (
        registry.missing_fields({**update, "entities": {"promotion_id": "p", "enabled": False}})
        == ()
    )
    assert registry.missing_fields(
        {**update, "intent": "PROMOTION_COMPARISON", "entities": {"promotion_ids": ["p", "p"]}}
    ) == ("promotion_ids",)
    assert (
        registry.missing_fields(
            {**update, "intent": "PROMOTION_COMPARISON", "entities": {"promotion_ids": ["p", "q"]}}
        )
        == ()
    )
    with pytest.raises(PlanError, match="does not accept a filter"):
        registry.validate({**create, "where": clause("id", "equals", "p")})
    with pytest.raises(PlanError, match="invalid shape"):
        registry.validate(
            {**create, "entities": {"discount": {"type": "percentage", "percentage": 101}}}
        )
    with pytest.raises(PlanError, match="invalid shape"):
        registry.validate(
            {
                **create,
                "entities": {
                    "dates": {
                        "start_date": "2026-12-02T00:00:00Z",
                        "end_date": "2026-12-01T00:00:00Z",
                    }
                },
            }
        )


def test_injection_cannot_add_fields_operations_or_execution() -> None:
    registry = AttributeRegistry()
    payload = "PRIVATE_PAYLOAD'); delete promotion --"
    for malformed in (
        plan(clause(payload, "equals", True)),
        plan(clause("name", payload, "a")),
        plan(clause("promotionRule.discount.type", "equals", "amount")),
        plan(clause("__class__", "equals", "anything")),
        plan(None, tool={"operation": "deletePromotion", "reason": payload}),
        plan(None, intent=payload),
        plan(None, entities={"promotion_id": ".."}),
        plan(None, entities={"attributes": {"c_invented": payload}}),
        plan(None, entities={"confirmed": True}),
        plan(None, filters=[clause("id", "equals", "p")]),
    ):
        with pytest.raises(PlanError) as exc:
            registry.validate(malformed)
        assert "PRIVATE_PAYLOAD" not in str(exc.value)
    query = registry.pushdown(plan(clause("id", "equals", payload)))
    serialized = query.model_dump(mode="json")["query"]
    assert serialized == {"termQuery": {"fields": ["id"], "operator": "is", "values": [payload]}}
    assert registry.evaluate(plan(clause("id", "equals", payload)), {"id": payload}) is True


def test_depth_width_node_count_and_payload_are_bounded() -> None:
    registry = AttributeRegistry()
    leaf = clause("enabled", "equals", True)
    nested = leaf
    for _ in range(MAX_DEPTH - 1):
        nested = negate(nested)
    registry.validate(plan(nested))
    with pytest.raises(PlanError, match="complexity"):
        registry.validate(plan(negate(nested)))
    with pytest.raises(PlanError, match="complexity"):
        registry.validate(plan(group("and", *([leaf] * (MAX_CHILDREN + 1)))))
    branch = group("or", *([leaf] * MAX_CHILDREN))
    with pytest.raises(PlanError, match="complexity"):
        registry.validate(plan(group("and", *([branch] * MAX_CHILDREN))))
    cyclic = negate(leaf)
    cyclic["child"] = cyclic
    with pytest.raises(PlanError, match="complexity"):
        registry.validate(plan(cyclic))
    with pytest.raises(PlanError, match="size limit"):
        registry.validate_json(" " * (MAX_PLAN_BYTES + 1))
    with pytest.raises(PlanError, match="invalid shape"):
        registry.validate(plan(None, page_size=201))
