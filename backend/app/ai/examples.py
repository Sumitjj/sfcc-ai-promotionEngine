"""Verified question/plan pairs the planner can reuse.

The built-in pairs come from the promotion training notes. A question is added only
after this process validates the plan and reads Salesforce with it. Retrieved pairs
are data for the next plan, not new instructions.
"""

import json
import os
import re
from dataclasses import dataclass
from pathlib import Path

from app.ai.merchant_language import Schedule
from app.ai.planner import AllOf, AnyOf, Comparison, Negation, Predicate, QueryPlan

_MAX_EXAMPLES = 200
_MAX_QUESTION = 300
_SECRETS = re.compile(
    r"(?i)\b(?:bearer|basic|api[_ -]?key|client[_ -]?secret|password)\s*[=: ]\s*\S+"
)
_TOKEN = re.compile(r"[a-z0-9]+")
_STOP = frozenset(
    """
    a an the of to for and or me my please show list find get what which are is i you
    can could give need want all
    """.split()
)


def _comparison(field: str, op: str, value: object) -> dict[str, object]:
    return {"kind": "comparison", "field": field, "op": op, "value": value}


def _search(
    nodes: list[dict[str, object]], *, schedule: str | None = None, mode: str = "list"
) -> dict[str, object]:
    plan: dict[str, object] = {"intent": "PROMOTION_SEARCH", "mode": mode, "nodes": nodes}
    if schedule is not None:
        plan["schedule"] = schedule
    return plan


_ENABLED = _comparison("enabled", "equals", True)
_ACTIVE = _search([_ENABLED], schedule="active_now")
_SEEDS: tuple[tuple[str, dict[str, object]], ...] = (
    ("running promotions", _ACTIVE),
    ("active promotion list", _ACTIVE),
    ("live promotions", _ACTIVE),
    ("currently active promotions", _ACTIVE),
    ("enabled promotions", _search([_ENABLED])),
    ("disabled promotions", _search([_comparison("enabled", "equals", False)])),
    (
        "upcoming product promotions",
        _search(
            [
                _ENABLED,
                _comparison("promotionClass", "equals", "product"),
                {"kind": "and", "children": [0, 1]},
            ],
            schedule="upcoming",
        ),
    ),
    ("expired promotions", _search([], schedule="expired")),
    (
        "class exclusive product promotions",
        _search(
            [
                _comparison("promotionClass", "equals", "product"),
                _comparison("exclusivity", "equals", "class"),
                {"kind": "and", "children": [0, 1]},
            ]
        ),
    ),
    (
        "globally exclusive promotions",
        _search([_comparison("exclusivity", "equals", "global")]),
    ),
    (
        "how many order promotions are enabled",
        _search(
            [
                _comparison("promotionClass", "equals", "order"),
                _ENABLED,
                {"kind": "and", "children": [0, 1]},
            ],
            mode="count",
        ),
    ),
)


def _tokens(text: str) -> set[str]:
    return {word for word in _TOKEN.findall(text.casefold()) if word not in _STOP and len(word) > 1}


def _nodes(predicate: Predicate | None) -> list[dict[str, object]] | None:
    if predicate is None:
        return []
    nodes: list[dict[str, object]] = []

    def walk(node: Predicate) -> int | None:
        if isinstance(node, Comparison):
            payload: dict[str, object] = {"kind": "comparison", "field": node.field, "op": node.op}
            if "value" in node.model_fields_set and node.value is not None:
                value = node.value
                if isinstance(value, bool) or isinstance(value, (int, str)):
                    payload["value"] = value
                elif isinstance(value, float) and value.is_integer():
                    payload["value"] = int(value)
                else:
                    return None
            nodes.append(payload)
            return len(nodes) - 1
        if isinstance(node, Negation):
            child = walk(node.child)
            if child is None:
                return None
            nodes.append({"kind": "not", "children": [child]})
            return len(nodes) - 1
        if isinstance(node, (AllOf, AnyOf)):
            children: list[int] = []
            for child_node in node.children:
                index = walk(child_node)
                if index is None:
                    return None
                children.append(index)
            nodes.append({"kind": node.kind, "children": children})
            return len(nodes) - 1
        return None

    if walk(predicate) is None or len(nodes) > 8:
        return None
    return nodes


@dataclass(frozen=True)
class _Stored:
    site: str
    question: str
    plan: dict[str, object]
    tokens: frozenset[str]


class ExampleMemory:
    """Site-scoped memory of plans that were actually executed."""

    def __init__(self, path: Path | None = None) -> None:
        self._path = path or Path(__file__).resolve().parents[3] / "data" / "plan-examples.json"
        self._learned = self._read()

    def similar(self, site: str, question: str, *, limit: int = 6) -> list[dict[str, object]]:
        asked = _tokens(question)
        if not asked:
            return []
        pool = [_Stored("*", text, plan, frozenset(_tokens(text))) for text, plan in _SEEDS]
        pool.extend(item for item in self._learned if item.site == site)
        ranked: list[tuple[float, _Stored]] = []
        for item in pool:
            shared = asked & item.tokens
            if not shared:
                continue
            ranked.append((len(shared) / len(asked | item.tokens), item))
        ranked.sort(key=lambda pair: pair[0], reverse=True)
        chosen: list[dict[str, object]] = []
        seen: set[str] = set()
        for _score, item in ranked:
            key = item.question.casefold()
            if key in seen:
                continue
            seen.add(key)
            chosen.append({"question": item.question, "plan": item.plan})
            if len(chosen) == limit:
                break
        return chosen

    def remember(
        self, site: str, question: str, plan: QueryPlan, schedule: Schedule | None
    ) -> None:
        text = _SECRETS.sub("[redacted]", " ".join(question.split()))
        if not text or text == "[redacted]" or len(text) > _MAX_QUESTION or not _tokens(text):
            return
        nodes = _nodes(plan.where)
        if nodes is None:
            return
        stored = _search(nodes, schedule=schedule, mode=plan.mode)
        stored["intent"] = plan.intent.value
        if plan.evidence:
            stored["evidence"] = list(plan.evidence)
        if plan.entities.promotion_id is not None:
            stored["promotion_id"] = plan.entities.promotion_id
        item = _Stored(site, text, stored, frozenset(_tokens(text)))
        kept = [
            current
            for current in self._learned
            if not (current.site == site and current.question.casefold() == text.casefold())
        ]
        kept.append(item)
        same_site = [current for current in kept if current.site == site]
        if len(same_site) > _MAX_EXAMPLES:
            drop = {id(current) for current in same_site[:-_MAX_EXAMPLES]}
            kept = [current for current in kept if id(current) not in drop]
        self._learned = kept
        self._write()

    def _read(self) -> list[_Stored]:
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeError):
            return []
        rows = raw.get("examples") if isinstance(raw, dict) else None
        if not isinstance(rows, list):
            return []
        loaded: list[_Stored] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            site, question, plan = row.get("site"), row.get("question"), row.get("plan")
            if isinstance(site, str) and isinstance(question, str) and isinstance(plan, dict):
                loaded.append(_Stored(site, question, plan, frozenset(_tokens(question))))
        return loaded[-_MAX_EXAMPLES:]

    def _write(self) -> None:
        payload = {
            "version": 1,
            "examples": [
                {"site": item.site, "question": item.question, "plan": item.plan}
                for item in self._learned
            ],
        }
        self._path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self._path.with_suffix(".tmp")
        temporary.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(temporary, self._path)
