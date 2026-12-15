import asyncio
import hashlib
import json
import re
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from time import monotonic
from typing import Annotated, Literal
from urllib.parse import quote, urlencode

from pydantic import BaseModel, ConfigDict, Field, JsonValue, StringConstraints

from app.integrations.sfcc import registry as r
from app.integrations.sfcc import wire as w
from app.integrations.sfcc.adapters import Assignments, Campaigns, Coupons, Promotions, Rules
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.errors import ScapiError
from app.telemetry import current_telemetry

type Operator = Literal[
    "equals",
    "not_equals",
    "contains",
    "not_contains",
    "starts_with",
    "ends_with",
    "before",
    "after",
    "between",
    "exists",
    "not_exists",
    "true_only",
    "false_only",
    "false_or_unset",
    "unset_only",
]


class CustomFilter(BaseModel):
    model_config = ConfigDict(strict=True, hide_input_in_errors=True, allow_inf_nan=False)

    attribute: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
    ]
    operator: Operator
    value: str | bool | int | float | None = None
    valueTo: str | None = None
    resolvedKey: str | None = None


class ListFilter(BaseModel):
    model_config = ConfigDict(strict=True, hide_input_in_errors=True)

    statusFilter: Literal["all", "enabled", "disabled"] | None = None
    classFilter: Literal["all", "product", "order", "shipping"] | None = None
    archivedFilter: Literal["all", "archived", "not_archived"] | None = None
    textSearch: Annotated[str, Field(max_length=1000)] | None = None
    customAttributeFilters: Annotated[list[CustomFilter], Field(max_length=50)] | None = None


_PROMOTION_FIELDS = frozenset(
    """
    id name promotionClass enabled archived exclusivity assignmentInformation creationDate
    lastModified currency currencyCode disableGloballyExcluded searchable tags calloutMsg
    startDate endDate campaignId campaign campaigns rank description
""".split()
)
_CAMPAIGN_FIELDS = frozenset(
    """
    campaignId description enabled startDate endDate coupons customerGroups sourceCodeGroups
    creationDate lastModified
""".split()
)
_ASSIGNMENT_FIELDS = frozenset(
    """
    campaignId promotionId rank enabled schedule coupons customerGroups sourceCodeGroups
    couponsBased customerGroupsBased sourceCodeBased requiredQualifier creationDate lastModified
""".split()
)
_COUPON_FIELDS = frozenset(
    """
    couponId description enabled type creationDate lastModified totalCodesCount
    exportedCodeCount redemptionCount redemptionLimits
""".split()
)
_RULE_FIELDS = frozenset(
    """
    promotionRule discountRule qualifyingProducts discountedProducts excludedProducts
    paymentMethodQualifiers
""".split()
)
_RESTRICTED = frozenset(
    """
    authorization authentication password passwd secret token credentials credential apikey
    basic basicAuth bearer accessToken refreshToken idToken clientSecret clientId privateKey
    cookie setCookie singleCode code codes couponCode couponCodes sourceCode sourceCodes
    customer customerId customerIds customerNumber email emailAddress phone phoneNumber
    address billingAddress shippingAddress
""".lower().split()
)


def _safe_key(key: str) -> bool:
    normalized = re.sub(r"[^a-z0-9]", "", key.removeprefix("c_").lower())
    return (
        not key.startswith("_")
        and key not in {"constructor", "prototype"}
        and normalized not in _RESTRICTED
        and not normalized.endswith(
            ("password", "secret", "token", "authorization", "apikey", "couponcode", "singlecode")
        )
    )


def _redact(value: JsonValue) -> JsonValue:
    if isinstance(value, dict):
        return {key: _redact(item) for key, item in value.items() if _safe_key(key)}
    if isinstance(value, list):
        return [_redact(item) for item in value]
    return value


def _project(
    payload: w.WireDocument, allowed: frozenset[str], *, custom: bool = False
) -> w.JsonObject:
    return {
        key: _redact(value)
        for key, value in payload.model_dump(mode="json", exclude_unset=True).items()
        if (key in allowed or (custom and key.startswith("c_"))) and _safe_key(key)
    }


def _object(value: JsonValue) -> w.JsonObject:
    return value if isinstance(value, dict) else {}


def _text(value: JsonValue) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (dict, list)):
        default = _object(value).get("default")
        return (
            default
            if isinstance(default, str)
            else json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        )
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _localized(value: JsonValue) -> str:
    if isinstance(value, str):
        return value.strip()
    obj = _object(value)
    default = obj.get("default")
    if isinstance(default, str):
        return default.strip()
    return next(
        (entry.strip() for entry in obj.values() if isinstance(entry, str) and entry.strip()), ""
    )


def _scalar(value: JsonValue) -> JsonValue:
    if isinstance(value, list):
        parts = [_text(part) for item in value if (part := _scalar(item)) is not None]
        return ", ".join(parts) if parts else None
    if isinstance(value, dict):
        if "default" in value:
            return _scalar(value["default"])
        entry = value.get("value")
        return None if isinstance(entry, (dict, list)) else entry
    return value


def _trimmed_string(value: JsonValue) -> str:
    return value.strip() if isinstance(value, str) else ""


def _campaign_id(document: w.JsonObject) -> str:
    assignment = _object(document.get("assignmentInformation"))
    for candidate in (
        assignment.get("campaignId"),
        document.get("campaignId", document.get("campaign")),
    ):
        if identity := _trimmed_string(candidate):
            return identity
    campaigns = document.get("campaigns")
    if isinstance(campaigns, list) and campaigns:
        first = campaigns[0]
        row = _object(first)
        return _trimmed_string(row.get("campaignId", row.get("id")) if row else first)
    return ""


def _refine(document: w.JsonObject) -> w.JsonObject:
    output: w.JsonObject = {
        "id": document["id"],
        "name": _localized(document.get("name")),
        "customAttributes": {
            key: _scalar(value) for key, value in document.items() if key.startswith("c_")
        },
    }
    for key in ("startDate", "endDate", "promotionClass"):
        if isinstance(value := document.get(key), str):
            output[key] = value
    if isinstance(enabled := document.get("enabled"), bool):
        output["enabled"] = enabled
    if type(rank := document.get("rank")) in (int, float):
        output["rank"] = rank
    if campaign_id := _campaign_id(document):
        output["campaignId"] = campaign_id
    if callout := _localized(document.get("calloutMsg")):
        output["calloutMsg"] = callout
    if isinstance(tags := document.get("tags"), list):
        tag_ids: list[JsonValue] = []
        for tag in tags:
            row = _object(tag)
            if identity := _trimmed_string(row.get("id", row.get("tag")) if row else tag):
                tag_ids.append(identity)
        if tag_ids:
            output["tags"] = tag_ids
    return output


_TRUE = frozenset({"true", "yes", "1", "enabled", "on", "active"})
_FALSE = frozenset({"false", "no", "0", "disabled", "off", "inactive"})
_NOISE = frozenset(
    """
    a an the attribute attributes value values field fields property properties custom system
    configured configuration set flag of for
""".split()
)
_TEXT_EXCLUSIONS = frozenset(
    """
    id name promotionClass enabled searchable archived exclusivity calloutMsg currency
""".split()
)


def _tokens(text: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", re.sub(r"([a-z])([A-Z])", r"\1 \2", text).lower())


def _attribute_keys(documents: tuple["CatalogRow", ...]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for row in documents:
        for key, value in row.document.items():
            if value is not None and _text(value).strip():
                counts[key] = counts.get(key, 0) + 1
    return counts


def _attribute_key(attribute: str, keys: Mapping[str, int]) -> str:
    if attribute in keys:
        return attribute
    tokens = _tokens(attribute.removeprefix("c_"))
    tokens = [token for token in tokens if token not in _NOISE] or tokens
    label = "".join(tokens)
    if not label:
        return attribute

    def related(left: str, right: str) -> bool:
        shorter, longer = sorted((left, right), key=len)
        return (
            left == right
            or (
                len(shorter) >= 3
                and len(shorter) * 5 >= len(longer) * 2
                and longer.startswith(shorter)
            )
            or (len(shorter) >= 4 and len(shorter) * 2 >= len(longer) and shorter in longer)
        )

    def score(key: str) -> int:
        parts = _tokens(key.removeprefix("c_"))
        compact = "".join(parts)
        if compact == label:
            return 100
        shorter, longer = sorted((compact, label), key=len)
        if len(shorter) >= 4 and len(shorter) * 2 >= len(longer):
            if longer.endswith(shorter):
                return 92
            if shorter in longer:
                return 85
        terms = [token for token in tokens if len(token) > 1]
        overlap = sum(any(related(token, part) for part in parts) for token in terms)
        if overlap and overlap == len(terms):
            return 88 if len(terms) >= 2 or len(terms[0]) >= 4 else 75 + overlap
        return 55 + overlap * 5 if overlap else 0

    best = max(sorted(keys, key=keys.__getitem__, reverse=True), key=score, default=attribute)
    return best if score(best) >= 70 and best in keys else attribute


def _boolish(actual: str) -> bool | None:
    if actual in _TRUE:
        return True
    if actual in _FALSE:
        return False
    return None


def _date(value: str) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(value.strip().upper())
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _custom_match(actual: JsonValue, criterion: CustomFilter) -> bool:
    text = _text(actual).lower()
    unset = text == ""
    operator = criterion.operator
    if operator == "exists":
        return not unset
    if operator in {"not_exists", "unset_only"}:
        return unset
    if operator == "false_or_unset" and unset:
        return True
    if unset:
        return False
    boolean = _boolish(text)
    if operator == "true_only":
        return boolean is True
    if operator in {"false_only", "false_or_unset"}:
        return boolean is False
    expected = _text(criterion.value).lower()
    if operator in {"equals", "not_equals"}:
        if isinstance(criterion.value, bool) and boolean is not None:
            equal = boolean == criterion.value
        else:
            equal = text == expected
        return equal if operator == "equals" else not equal
    if operator == "contains":
        return expected in text
    if operator == "not_contains":
        return expected not in text
    if operator == "starts_with":
        return text.startswith(expected)
    if operator == "ends_with":
        return text.endswith(expected)
    current, boundary = _date(text), _date(expected)
    if current is None or boundary is None:
        return False
    if operator == "before":
        return current < boundary
    if operator == "after":
        return current > boundary
    end = _date(criterion.valueTo or "")
    return end is not None and boundary <= current <= end


@dataclass(frozen=True)
class CatalogRow:
    document: w.JsonObject
    enriched: bool


def _matching_rows(
    rows: tuple[CatalogRow, ...], filters: ListFilter
) -> tuple[list[w.JsonObject], bool]:
    custom = filters.customAttributeFilters or []
    available = _attribute_keys(rows) if custom else {}
    clauses = [(f.resolvedKey or _attribute_key(f.attribute, available), f) for f in custom]
    status = filters.statusFilter or "all"
    archived = filters.archivedFilter or "all"
    promotion_class = filters.classFilter or "all"
    text = (filters.textSearch or "").strip().lower()
    hits: list[w.JsonObject] = []
    uncertain = False
    for row in rows:
        doc = row.document
        tests: list[bool | None] = []
        # Legacy Explorer intentionally ignores status when custom attributes are supplied.
        if status != "all" and not custom:
            tests.append(
                bool(doc.get("enabled")) == (status == "enabled")
                if row.enriched or doc.get("enabled") is not None
                else None
            )
        if archived != "all":
            tests.append(
                bool(doc.get("archived")) == (archived == "archived")
                if row.enriched or doc.get("archived") is not None
                else None
            )
        if promotion_class != "all":
            tests.append(
                doc.get("promotionClass") == promotion_class
                if row.enriched or doc.get("promotionClass") is not None
                else None
            )
        for key, criterion in clauses:
            tests.append(
                _custom_match(doc.get(key), criterion)
                if row.enriched or doc.get(key) is not None
                else None
            )
        if text:
            extras = " ".join(
                f"{key} {_text(value)}"
                for key, value in doc.items()
                if value is not None
                and key not in _TEXT_EXCLUSIONS
                and (not isinstance(value, dict) or "default" in value or len(value) <= 4)
            )
            match = any(
                text in value.lower()
                for value in (
                    _text(doc["id"]),
                    _text(_object(doc.get("name")).get("default")),
                    extras,
                )
            )
            tests.append(match if match or row.enriched else None)
        if False in tests:
            continue
        if None in tests:
            uncertain = True
        else:
            hits.append(doc)
    return hits, not uncertain


_MAX_DETAIL_LOOKUPS = 200
_DETAIL_CONCURRENCY = 8
_DETAIL_DEADLINE_SECONDS = 25
_MAX_COUPON_LOOKUPS = 8


@dataclass(frozen=True)
class Catalog:
    rows: tuple[CatalogRow, ...]
    total: int | None
    complete: bool
    collection_reason: str | None
    enrichment_reason: str | None
    fetched_at: datetime
    expires_at: datetime
    version: str

    @property
    def enrichment_level(self) -> str:
        if self.enrichment_reason is None:
            return "full"
        return "partial" if any(row.enriched for row in self.rows) else "search"


@dataclass(frozen=True)
class CatalogResult:
    catalog: Catalog
    cached: bool
    stale: bool
    stored: bool
    storage: str | None = None


class PromotionCache:
    """Bounded process-local snapshots, scoped to authorized sites within one app."""

    def __init__(
        self,
        *,
        ttl: timedelta = timedelta(hours=24),
        stale_window: timedelta = timedelta(hours=24),
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self._ttl = ttl
        self._stale_window = stale_window
        self._clock = clock
        self._snapshots: OrderedDict[str, Catalog] = OrderedDict()
        self._refreshing: dict[str, object] = {}
        self._locks = tuple(asyncio.Lock() for _ in range(32))

    def invalidate(self, scope: str) -> None:
        self._snapshots.pop(scope, None)
        self._refreshing.pop(scope, None)

    async def invalidate_shared(self, scope: str) -> None:
        self.invalidate(scope)

    def _usable(self, scope: str, allow_stale: bool) -> CatalogResult | None:
        catalog = self._snapshots.get(scope)
        if catalog is None:
            return None
        now = self._clock()
        stale = now >= catalog.expires_at
        if now >= catalog.expires_at + self._stale_window:
            self._snapshots.pop(scope, None)
            return None
        if stale and (not allow_stale or catalog.enrichment_reason is not None):
            return None
        self._snapshots.move_to_end(scope)
        return CatalogResult(catalog, cached=True, stale=stale, stored=True)

    async def get(
        self, scope: str, promotions: Promotions, *, force: bool, allow_stale: bool
    ) -> CatalogResult:
        if not force and (cached := self._usable(scope, allow_stale)):
            return cached
        async with self._locks[hash(scope) % len(self._locks)]:
            if not force and (cached := self._usable(scope, allow_stale)):
                return cached
            generation = self._refreshing[scope] = object()
            try:
                catalog = await self._refresh(promotions)
                if self._refreshing.get(scope) is not generation:
                    # A write completed during the scan; never publish this snapshot.
                    catalog = replace(
                        catalog, total=None, complete=False, collection_reason="concurrent_change"
                    )
                existing = self._snapshots.get(scope)
                publish = catalog.complete and (
                    catalog.enrichment_reason is None
                    or existing is None
                    or self._clock() >= existing.expires_at
                    or existing.enrichment_reason is not None
                )
                if publish:
                    self._snapshots[scope] = catalog
                    self._snapshots.move_to_end(scope)
                    if len(self._snapshots) > 32:
                        self._snapshots.popitem(last=False)
                return CatalogResult(catalog, cached=False, stale=False, stored=publish)
            finally:
                self._refreshing.pop(scope, None)

    async def _refresh(self, promotions: Promotions) -> Catalog:
        fetched_at = self._clock()
        collection = await promotions.scan(w.Search())
        rows = [
            CatalogRow(_project(hit, _PROMOTION_FIELDS, custom=True), False)
            for hit in collection.records
        ]
        indices = iter(range(min(len(rows), _MAX_DETAIL_LOOKUPS)))
        reason = "detail_budget" if len(rows) > _MAX_DETAIL_LOOKUPS else None

        async def worker() -> None:
            nonlocal reason
            for index in indices:
                try:
                    detail = await promotions.get(collection.records[index].id)
                except ScapiError:
                    reason = reason or "detail_unavailable"
                    continue
                # Detail is authoritative, including when a previously seen attribute is absent.
                rows[index] = CatalogRow(_project(detail, _PROMOTION_FIELDS, custom=True), True)

        try:
            async with asyncio.timeout(_DETAIL_DEADLINE_SECONDS):
                await asyncio.gather(
                    *(worker() for _ in range(min(len(rows), _DETAIL_CONCURRENCY)))
                )
        except TimeoutError:
            reason = reason or "detail_timeout"
        ttl = min(self._ttl, timedelta(minutes=5)) if reason else self._ttl
        version_body = json.dumps(
            [collection.total, collection.complete, reason, [row.document for row in rows]],
            sort_keys=True,
            separators=(",", ":"),
        )
        version = hashlib.sha256(version_body.encode()).hexdigest()[:20]
        return Catalog(
            tuple(rows),
            collection.total,
            collection.complete,
            collection.reason,
            reason,
            fetched_at,
            fetched_at + ttl,
            version,
        )


def _iso(value: datetime) -> str:
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _ids(values: Sequence[str]) -> list[str]:
    return list(dict.fromkeys(value for item in values if (value := item.strip())))


def _group_ids(value: JsonValue) -> list[str]:
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else []


def _error_message(resource: str, error: ScapiError) -> str:
    return f"Salesforce could not return {resource} ({error.code})."


async def _partial[T](request: Awaitable[T]) -> T | ScapiError:
    # Defined as a wrapper so a failed campaign branch cannot cancel its siblings.
    try:
        return await request
    except ScapiError as error:
        return error


class PromotionReads:
    def __init__(self, client: ScapiClient, request_id: str) -> None:
        self._client = client
        self._promotions = Promotions(client, request_id)
        self._rules = Rules(client, request_id)
        self._campaigns = Campaigns(client, request_id)
        self._assignments = Assignments(client, request_id)
        self._coupons = Coupons(client, request_id)

    async def list(
        self,
        cache: PromotionCache,
        scope: str,
        filters: ListFilter | None = None,
        *,
        cache_enabled: bool = True,
        force_refresh: bool = False,
        allow_stale: bool = True,
    ) -> w.JsonObject:
        result = await cache.get(
            scope,
            self._promotions,
            force=force_refresh or not cache_enabled,
            allow_stale=allow_stale,
        )
        catalog = result.catalog
        storage = (result.storage or "memory") if result.stored else "none"
        telemetry = current_telemetry(None)
        if telemetry is not None:
            outcome = (
                "stale"
                if result.stale
                else "hit"
                if result.cached
                else "miss"
                if catalog.complete
                else "partial"
            )
            telemetry.observe_catalog(storage, outcome)
        metadata: w.JsonObject = {
            "version": catalog.version,
            "fetchedAt": _iso(catalog.fetched_at),
            "expiresAt": _iso(catalog.expires_at),
            "storage": storage,
            "source": "cache" if result.cached else "refreshed",
            "enrichmentLevel": catalog.enrichment_level,
            "stale": result.stale,
            "complete": catalog.complete,
        }
        if catalog.collection_reason:
            metadata["partialReason"] = catalog.collection_reason
            metadata["message"] = "Salesforce returned an incomplete promotion catalog."
        if catalog.enrichment_reason:
            metadata["enrichmentReason"] = catalog.enrichment_reason
            if catalog.complete:
                metadata["message"] = "Some promotion details could not be loaded."
        if result.stale:
            metadata["message"] = "Serving local cache (past TTL). Use Sync to refresh from SFCC."
        if filters is None:
            return {
                "total": catalog.total,
                "hits": [row.document for row in catalog.rows],
                "cache": metadata,
            }
        hits, exact = _matching_rows(catalog.rows, filters)
        return {
            "total": catalog.total,
            "hits": list[JsonValue](hits),
            "returnedCount": len(hits),
            "appliedVia": "cache",
            "matchesComplete": exact and catalog.complete and not result.stale,
            "cache": metadata,
        }

    def _call(
        self,
        op: r.Operation[w.Promotion] | r.Operation[w.Rule],
        identity: str,
        started: float,
        status: int,
        body: w.JsonObject | None,
        error: str | None = None,
    ) -> w.JsonObject:
        site = self._client.site
        path = op.path.format(organizationId=site.organization_id, id=quote(identity, safe=""))
        url = f"{site.origin}{path}?{urlencode({'siteId': site.site_id})}"
        result: w.JsonObject = {
            "method": op.method,
            "url": url,
            "status": status,
            "ok": error is None,
            "durationMs": round((monotonic() - started) * 1000),
            "request": {
                "method": op.method,
                "url": url,
                "headers": {"Accept": "application/json"},
                "query": {"siteId": site.site_id},
                "body": None,
            },
            "response": body,
        }
        if error is not None:
            result["error"] = error
        return result

    async def detail(self, identity: str) -> w.JsonObject:
        started = monotonic()
        promotion = _project(await self._promotions.get(identity), _PROMOTION_FIELDS, custom=True)
        return {
            "promotionId": identity,
            "promotion": promotion,
            "refined": _refine(promotion),
            "call": self._call(r.GET_PROMOTION, identity, started, 200, promotion),
        }

    async def discount_rule(self, identity: str) -> w.JsonObject:
        started = monotonic()
        try:
            body = _project(await self._rules.get(identity), _RULE_FIELDS)
        except ScapiError as exc:
            if exc.operation != r.GET_RULE.id or exc.status is None:
                raise
            status = exc.status if exc.status >= 400 else 502
            error = _error_message("the discount rule", exc)
            return {
                "promotionId": identity,
                "discountRule": {"ok": False, "status": status, "error": error},
                "call": self._call(r.GET_RULE, identity, started, status, None, error),
            }
        return {
            "promotionId": identity,
            "discountRule": {"ok": True, "status": 200, "body": body},
            "call": self._call(r.GET_RULE, identity, started, 200, body),
        }

    async def campaign(self, identity: str, campaign_id: str | None) -> w.JsonObject:
        if not campaign_id:
            return {"promotionId": identity, "commercial": {}}
        campaign, assignments, assignment = await asyncio.gather(
            _partial(self._campaigns.get(campaign_id)),
            _partial(self._assignments.list(campaign_id)),
            _partial(self._assignments.get(campaign_id, identity)),
        )
        context: w.JsonObject = {"campaignId": campaign_id, "assignments": []}
        campaign_groups: list[str] = []
        assignment_groups: list[str] = []
        if isinstance(campaign, ScapiError):
            context["campaignError"] = _error_message("the campaign", campaign)
        else:
            context["campaign"] = _project(campaign, _CAMPAIGN_FIELDS, custom=True)
            campaign_groups = campaign.customerGroups or []
        if isinstance(assignment, ScapiError):
            context["assignmentError"] = _error_message("the promotion assignment", assignment)
        else:
            details = _project(assignment, _ASSIGNMENT_FIELDS)
            context["assignment"] = details
            assignment_groups = _group_ids(details.get("customerGroups"))
        if isinstance(assignments, ScapiError):
            context["assignmentsError"] = _error_message("campaign assignments", assignments)
        else:
            rows: list[JsonValue] = []
            seen: set[str] = set()
            for item in assignments.data:
                if item.campaignId == campaign_id and item.promotionId not in seen:
                    seen.add(item.promotionId)
                    rows.append(_project(item, _ASSIGNMENT_FIELDS))
            context["assignments"] = rows
            if assignments.total is not None:
                context["assignmentsTotal"] = assignments.total
            if (
                len(rows) != len(assignments.data)
                or assignments.offset not in {None, 0}
                or (assignments.total is not None and assignments.total != len(rows))
            ):
                context["assignmentsError"] = "Salesforce returned incomplete campaign assignments."
        group_ids = _ids(campaign_groups + assignment_groups)
        groups: list[JsonValue] = []
        for group_id in group_ids:
            group: w.JsonObject = {"id": group_id, "description": group_id}
            if group_id.lower() in {"everyone", "registered", "unregistered"}:
                group["type"] = "system"
            groups.append(group)
        if isinstance(campaign, ScapiError) or isinstance(assignment, ScapiError):
            context["customerGroupError"] = "Customer group coverage could not be verified."
        elif not groups:
            groups.append(
                {
                    "id": "Everyone",
                    "description": "Everyone",
                    "type": "system",
                    "implicitDefault": True,
                }
            )
        context["customerGroups"] = groups
        return {"promotionId": identity, "commercial": context}

    async def coupons(self, requested_ids: Sequence[str]) -> w.JsonObject:
        identities = _ids(requested_ids)
        selected = identities[:_MAX_COUPON_LOOKUPS]
        results = await asyncio.gather(
            *(_partial(self._coupons.get(identity)) for identity in selected)
        )
        coupons: list[JsonValue] = []
        errors: list[JsonValue] = []
        for identity, result in zip(selected, results, strict=True):
            if isinstance(result, ScapiError):
                errors.append(f"{identity}: {_error_message('the coupon', result)}")
            else:
                coupons.append(_project(result, _COUPON_FIELDS))
        if len(selected) != len(identities):
            errors.append(f"Only the first {_MAX_COUPON_LOOKUPS} unique coupons were requested.")
        return {"coupons": coupons, "couponErrors": errors}
