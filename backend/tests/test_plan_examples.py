import json

from app.ai.examples import ExampleMemory
from app.ai.planner import AttributeRegistry, Comparison, QueryPlan


def test_similar_questions_prefer_the_training_plan_and_later_answers(tmp_path) -> None:
    memory = ExampleMemory(tmp_path / "examples.json")
    seeds = memory.similar("RefArch", "active promotion list")
    assert seeds[0]["question"] == "active promotion list"
    assert seeds[0]["plan"]["schedule"] == "active_now"

    registry = AttributeRegistry([])
    plan = registry.validate(
        QueryPlan(
            intent="PROMOTION_SEARCH",
            where=Comparison(field="enabled", op="equals", value=False),
        )
    )
    memory.remember("RefArch", "show the promotions that are turned off", plan, None)
    memory.remember("other-site", "show the promotions that are turned off", plan, None)
    reloaded = ExampleMemory(tmp_path / "examples.json")
    ranked = reloaded.similar("RefArch", "promotions turned off")
    assert ranked[0]["question"] == "show the promotions that are turned off"
    assert ranked[0]["plan"]["nodes"][0]["value"] is False
    other = reloaded.similar("unused-site", "promotions turned off")
    assert other[0]["question"] != "show the promotions that are turned off"


def test_secrets_and_unusable_plans_are_not_stored(tmp_path) -> None:
    memory = ExampleMemory(tmp_path / "examples.json")
    registry = AttributeRegistry([])
    plan = registry.validate(
        QueryPlan(
            intent="PROMOTION_SEARCH", where=Comparison(field="enabled", op="equals", value=True)
        )
    )
    memory.remember("RefArch", "api_key=secret-value promotions", plan, None)
    assert (
        json.loads((tmp_path / "examples.json").read_text(encoding="utf-8"))["examples"][0][
            "question"
        ]
        == "[redacted] promotions"
    )
    memory.remember("RefArch", "   ", plan, None)
    assert (
        len(json.loads((tmp_path / "examples.json").read_text(encoding="utf-8"))["examples"]) == 1
    )
