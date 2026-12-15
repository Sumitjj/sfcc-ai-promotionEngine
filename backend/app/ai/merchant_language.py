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


_SCHEDULE = re.compile(
    r"(?:(?:list|show|find)(?: all)? )?"
    r"(running|currently active|live|upcoming|expired) (?:(product|order|shipping) )?promotions\??",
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


def parse_merchant_query(message: str) -> MerchantQuery | None:
    if match := _SCHEDULE.fullmatch(message):
        modifier = match[1].casefold()
        schedule: Schedule = (
            "upcoming"
            if modifier == "upcoming"
            else "expired"
            if modifier == "expired"
            else "active_now"
        )
        return MerchantQuery(
            enabled=None if schedule == "expired" else True,
            promotion_class=match[2].casefold() if match[2] else None,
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
    """Missing date evidence is unknown; explicit nulls are unbounded endpoints."""

    def date(value: object) -> tuple[bool, datetime | None]:
        if value is None:
            return True, None
        if not isinstance(value, str):
            return False, None
        try:
            result = datetime.fromisoformat(value)
        except ValueError:
            return False, None
        return (result.tzinfo is not None), result

    clock = now or datetime.now(UTC)
    if schedule == "expired":
        valid, right = date(end)
        return (right is not None and right < clock) if valid else None
    valid_left, left = date(start)
    if schedule == "upcoming":
        return (left is not None and left > clock) if valid_left else None
    valid_right, right = date(end)
    if not valid_left or not valid_right:
        return None
    return (left is None or left <= clock) and (right is None or right >= clock)
