import argparse
import json
from pathlib import Path
from time import perf_counter

from pydantic import BaseModel, JsonValue

from app.ai.merchant_language import parse_merchant_query
from app.services.chat import deterministic_intent


class Fixture(BaseModel):
    id: str
    message: str
    expected: JsonValue


def matches(expected: JsonValue, actual: object) -> bool:
    if isinstance(expected, list):
        return (
            isinstance(actual, list)
            and len(expected) == len(actual)
            and all(matches(lhs, rhs) for lhs, rhs in zip(expected, actual, strict=True))
        )
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(
            name in actual and matches(value, actual[name]) for name, value in expected.items()
        )
    return expected == actual


def evaluate(cases: list[Fixture]) -> list[dict[str, object]]:
    results: list[dict[str, object]] = []
    for case in cases:
        start = perf_counter()
        intent = deterministic_intent(case.message, None)
        advanced = parse_merchant_query(case.message) if intent.kind == "unsupported" else None
        payload = advanced.legacy_payload() if advanced else intent.payload()
        results.append(
            {
                "implementation": "python-heuristic",
                "id": case.id,
                "passed": matches(case.expected, payload),
                "latencyMs": round((perf_counter() - start) * 1000, 3),
                "inputTokens": 0,
                "outputTokens": 0,
            }
        )
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description="Replay local heuristic intent contracts")
    parser.add_argument("fixture", type=Path)
    args = parser.parse_args()
    data = json.loads(args.fixture.read_text(encoding="utf-8"))
    results = evaluate([Fixture.model_validate(case) for case in data])
    for result in results:
        print(json.dumps(result))
    if not all(result["passed"] for result in results):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
