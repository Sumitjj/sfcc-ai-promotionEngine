import re
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal

type Schedule = Literal["active_now", "upcoming", "expired"]


@dataclass(frozen=True)
class MerchantQuery:
    kind: Literal["list", "count"] = "list"
    enabled: bool | None = None
    promotion_class: str | None = None
    schedule: Schedule | None = None
    field: str | None = None
    operator: Literal["exists", "neq", "eq"] = "eq"
    value: str | None = None
    display: str | None = None

    def legacy_payload(self) -> dict[str, object]:
        payload: dict[str, object] = {
            "kind": self.kind,
            "classFilter": self.promotion_class or "all",
            "statusFilter": "all"
            if self.enabled is None
            else "enabled"
            if self.enabled
            else "disabled",
        }
        if self.schedule is not None:
            payload["scheduleFilter"] = self.schedule
        if self.field:
            rule = {
                "attribute": self.field,
                "operator": {"exists": "exists", "neq": "not_equals", "eq": "equals"}[
                    self.operator
                ],
            }
            if self.value is not None:
                rule["value"] = self.value
            payload["customAttributeFilters"] = [rule]
        if self.display:
            payload["detailFields"] = [self.display]
        return payload


_FILLER = re.compile(
    r"\b(?:please|me|the|all|only|just|we|do|have|there|our|currently)\b",
    re.IGNORECASE,
)
_SCHEDULE = re.compile(
    r"(?:(?:please )?(?:(?:list|show|find|get|count)(?: me)?(?: all| of)?|how many|what are|"
    r"which are|give me)(?: the)? )?"
    r"(?P<modifier>running now|currently active|active now|in effect|running|active|live|"
    r"upcoming|scheduled|already ended|expired)"
    r"(?: (?P<klass>product|order|shipping))?"
    r" (?:promotions?|promotion list)\??",
    re.IGNORECASE,
)
_EXCLUSIVE = re.compile(
    r"(?:(?:list|show|find)(?: all)? )?"
    r"(class exclusive|globally exclusive|global exclusive) "
    r"(?:(product|order|shipping) )?promotions\??",
    re.IGNORECASE,
)
_NEGATION = re.compile(
    r"how many promotions? are not having (?:the )?([\w -]{1,60}) as (.{1,120})",
    re.IGNORECASE,
)
_DISPLAY = re.compile(
    r"show promotions configured with ([\w -]{1,60})"
    r" and tell me what is the ([\w -]{1,60}) of those promotions\??",
    re.IGNORECASE,
)


def casual_phrase(message: str) -> str:
    """Drop polite filler so 'show me all the enabled promotions only' is a catalog question."""
    return re.sub(r"\s+", " ", _FILLER.sub(" ", message.strip().rstrip("?!. "))).strip()


def parse_merchant_query(message: str) -> MerchantQuery | None:
    wording = message if _SCHEDULE.fullmatch(message) else casual_phrase(message)
    if match := _SCHEDULE.fullmatch(wording):
        modifier = match["modifier"].casefold()
        schedule: Schedule = (
            "upcoming"
            if modifier in {"upcoming", "scheduled"}
            else "expired"
            if modifier in {"expired", "already ended"}
            else "active_now"
        )
        kind: Literal["list", "count"] = (
            "count" if re.match(r"(?i)(?:how many|count)\b", wording) else "list"
        )
        return MerchantQuery(
            kind=kind,
            enabled=None if schedule == "expired" else True,
            promotion_class=match["klass"].casefold() if match["klass"] else None,
            schedule=schedule,
        )
    if match := _EXCLUSIVE.fullmatch(message):
        return MerchantQuery(
            promotion_class=match[2].casefold() if match[2] else None,
            field="exclusivity",
            value="class" if match[1].casefold() == "class exclusive" else "global",
        )
    if match := _NEGATION.fullmatch(message):
        return MerchantQuery(
            kind="count", field=match[1], operator="neq", value=match[2].rstrip("?")
        )
    if match := _DISPLAY.fullmatch(message):
        return MerchantQuery(field=match[1], operator="exists", display=match[2])
    return None


def schedule_match(
    schedule: Schedule, start: object, end: object, *, now: datetime | None = None
) -> bool | None:
    """Match a promotion's own dates. A missing start has begun; a missing end stays open."""

    def date(value: object) -> tuple[bool, datetime | None]:
        if value is None:
            return True, None
        if isinstance(value, datetime):
            return True, value if value.tzinfo is not None else value.replace(tzinfo=UTC)
        if not isinstance(value, str):
            return False, None
        text = value.strip()
        if text.endswith(("Z", "z")):
            text = text[:-1] + "+00:00"
        calendar = re.fullmatch(r"(\d{4})-(\d{1,2})-(\d{1,2})", text)
        if calendar:
            text = f"{calendar[1]}-{int(calendar[2]):02d}-{int(calendar[3]):02d}"
        try:
            result = datetime.fromisoformat(text)
        except ValueError:
            return False, None
        return True, result if result.tzinfo is not None else result.replace(tzinfo=UTC)

    clock = now or datetime.now(UTC)
    known_left, left = date(start)
    known_right, right = date(end)
    if schedule == "upcoming":
        return (left is not None and left > clock) if known_left else None
    if schedule == "expired":
        return (right is not None and right < clock) if known_right else None
    if not known_left or not known_right:
        return None
    if left is not None and clock < left:
        return False
    if right is not None and clock > right:
        return False
    return True
