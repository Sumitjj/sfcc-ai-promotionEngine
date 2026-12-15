import json
from datetime import UTC, datetime
from pathlib import Path

from app.ai.evaluate import Fixture, evaluate
from app.ai.merchant_language import parse_merchant_query, schedule_match
from app.services.chat import deterministic_intent


def test_shared_offline_intent_replay() -> None:
    fixture = Path(__file__).parent / "fixtures" / "intent_golden.json"
    data = json.loads(fixture.read_text(encoding="utf-8"))
    results = evaluate([Fixture.model_validate(case) for case in data])
    assert results
    assert all(result["passed"] for result in results), results


def test_followup_requires_prior_intent_and_preserves_constraints() -> None:
    previous = deterministic_intent("list enabled order promotions", None)
    revised = deterministic_intent("now only the shipping ones", previous)
    assert revised.kind == "list"
    assert revised.enabled is True
    assert revised.promotion_class == "shipping"
    assert deterministic_intent("now only the shipping ones", None).kind == "unsupported"


def test_schedule_distinguishes_open_and_unavailable_bounds() -> None:
    now = datetime(2026, 6, 15, 12, 0, tzinfo=UTC)
    assert schedule_match("active_now", None, None, now=now) is True
    assert (
        schedule_match("active_now", "2026-06-01T00:00:00Z", "2026-06-30T00:00:00Z", now=now)
        is True
    )
    assert schedule_match("active_now", "2026-6-1", "2026-06-30", now=now) is True
    assert schedule_match("active_now", "2026-07-01", None, now=now) is False
    assert schedule_match("upcoming", "2026-07-01T00:00:00Z", None, now=now) is True
    assert schedule_match("expired", None, "2026-05-01", now=now) is True
    assert (
        schedule_match("active_now", datetime(2026, 6, 1), datetime(2026, 6, 30), now=now) is True
    )
    assert schedule_match("active_now", "not supplied", None, now=now) is None


def test_training_phrases_cover_active_lists_and_schedules() -> None:
    active = parse_merchant_query("active promotion list")
    assert active is not None
    assert active.schedule == "active_now"
    assert active.enabled is True
    upcoming = parse_merchant_query("list of upcoming order promotions")
    assert upcoming is not None
    assert upcoming.schedule == "upcoming"
    assert upcoming.promotion_class == "order"
    expired = parse_merchant_query("already ended promotions")
    assert expired is not None
    assert expired.schedule == "expired"
    assert expired.enabled is None
    counted = parse_merchant_query("how many active promotions we have?")
    assert counted is not None
    assert counted.kind == "count"
    assert counted.schedule == "active_now"
    assert counted.enabled is True
    enabled = deterministic_intent("show me all the enabled promotions only", None)
    assert enabled.kind == "list"
    assert enabled.enabled is True
    assert enabled.promotion_class is None
