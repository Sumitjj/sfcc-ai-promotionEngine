import asyncio
import re
from collections import OrderedDict
from collections.abc import AsyncGenerator, Callable
from dataclasses import dataclass, field
from html import escape
from time import monotonic
from typing import Literal, Protocol
from uuid import uuid4

from app.ai.merchant_language import casual_phrase
from app.integrations.sfcc import wire
from app.integrations.sfcc.adapters import Collection, Promotions
from app.integrations.sfcc.client import ScapiClient
from app.services.promotions import _PROMOTION_FIELDS, _project

_SESSION_ID = re.compile(r"[A-Za-z0-9_-]{8,80}")
_SEARCH = re.compile(
    r"(?:(?P<verb>list|show|find|search(?: for)?|count|how many)\s+)?"
    r"(?P<filters>(?:(?:all|enabled|disabled|(?:not\s+)?archived|unarchived|product|order|shipping)\s+)*)"
    r"promotions(?:\s+(?:matching|named|containing|for)\s+(?P<text>.+))?",
    re.IGNORECASE,
)
_COUNT_QUESTION = re.compile(r"(how many\s+.*?promotions)\s+are\s+there", re.IGNORECASE)
_DETAIL = re.compile(
    r"(?:show|get|inspect|describe|details? (?:for|of))\s+promotion\s+"
    r"(?:`([^`\r\n]{1,180})`|\"([^\"\r\n]{1,180})\"|([\w.:/%#@+-]{1,180}))",
    re.IGNORECASE,
)
_HELP = (
    "I can read promotions. Try **list enabled order promotions**, "
    "**find promotions matching summer**, or **show promotion PROMO_ID**. "
    "Enabled is a Business Manager flag, not proof that a promotion is active or eligible."
)
_CLASSES: tuple[wire.PromotionClass, ...] = ("order", "product", "shipping")


def read_session_id(value: object) -> str | None:
    if isinstance(value, str) and _SESSION_ID.fullmatch(value.strip()):
        return value.strip()
    return None


@dataclass(frozen=True)
class ChatScope:
    subject: str
    site: str  # Authorized tenant/site key; never obtained from the browser body.


@dataclass(frozen=True)
class ChatContext:
    scope: ChatScope
    scapi: ScapiClient
    request_id: str


@dataclass(frozen=True)
class Intent:
    kind: Literal["help", "unsupported", "confirmation", "list", "count", "inspect"]
    enabled: bool | None = None
    archived: bool | None = None
    promotion_class: wire.PromotionClass | None = None
    text: str | None = None
    promotion_id: str | None = None

    def payload(self) -> dict[str, object]:
        data: dict[str, object] = {
            "kind": self.kind,
            "statusFilter": "all"
            if self.enabled is None
            else ("enabled" if self.enabled else "disabled"),
            "classFilter": self.promotion_class or "all",
            "archivedFilter": "all"
            if self.archived is None
            else ("archived" if self.archived else "not_archived"),
        }
        if self.text is not None:
            data["textSearch"] = self.text
        if self.promotion_id is not None:
            data["promotionId"] = self.promotion_id
        return data


def deterministic_intent(message: str, last_intent: Intent | None) -> Intent:
    """Match only supported forms. An unrecognized clause must not become an unfiltered query."""
    if message.rstrip("?!").casefold() in {"", "help", "hello", "hi", "what can you do"}:
        return Intent("help")
    if detail := _DETAIL.fullmatch(message):
        identity = next(value.strip() for value in detail.groups() if value is not None)
        if identity:
            return Intent("inspect", promotion_id=identity)
    if last_intent and last_intent.kind in {"list", "count"}:
        follow = re.fullmatch(
            r"(?:now )?only (?:the )?(enabled|disabled|product|order|shipping) ones[?]?",
            message.casefold(),
        )
        if follow:
            value = follow[1]
            promotion_class = next((kind for kind in _CLASSES if kind == value), None)
            return Intent(
                last_intent.kind,
                enabled=(value == "enabled")
                if value in {"enabled", "disabled"}
                else last_intent.enabled,
                archived=last_intent.archived,
                promotion_class=promotion_class or last_intent.promotion_class,
                text=last_intent.text,
            )
    count = re.fullmatch(
        r"how many (?:(product|order|shipping) )?promotions are (enabled|disabled)[?]?",
        message.casefold(),
    )
    if count:
        return Intent(
            "count",
            enabled=count[2] == "enabled",
            promotion_class=next((kind for kind in _CLASSES if kind == count[1]), None),
        )
    prompt = message.removesuffix("?")
    search = _SEARCH.fullmatch(prompt) or _SEARCH.fullmatch(casual_phrase(prompt))
    if search is None and (question := _COUNT_QUESTION.fullmatch(prompt)):
        search = _SEARCH.fullmatch(question[1])
    if search:
        filters = set(re.sub(r"not\s+archived", "unarchived", search["filters"].lower()).split())
        classes = [value for value in _CLASSES if value in filters]
        if (
            {"enabled", "disabled"} <= filters
            or {"archived", "unarchived"} <= filters
            or len(classes) > 1
        ):
            return Intent("unsupported")
        kind: Literal["list", "count"] = (
            "count" if (search["verb"] or "").lower() in {"count", "how many"} else "list"
        )
        return Intent(
            kind,
            enabled=True if "enabled" in filters else False if "disabled" in filters else None,
            archived=True if "archived" in filters else False if "unarchived" in filters else None,
            promotion_class=classes[0] if classes else None,
            text=search["text"],
        )
    return Intent("unsupported")


@dataclass(frozen=True)
class ChatTurn:
    role: Literal["user", "model"]
    text: str


@dataclass(frozen=True)
class SessionState:
    turns: tuple[ChatTurn, ...] = ()
    last_intent: Intent | None = None
    plan_state: str | None = None


type SessionKey = tuple[ChatScope, str]


@dataclass
class _Session:
    expires: float
    state: SessionState = field(default_factory=SessionState)


class ChatSessionStore:
    """Process-local sessions. No legacy or client-supplied state is imported."""

    def __init__(
        self,
        *,
        ttl_seconds: float = 3600,
        max_sessions: int = 256,
        max_turns: int = 80,
        clock: Callable[[], float] = monotonic,
    ) -> None:
        if ttl_seconds <= 0 or max_sessions < 1 or max_turns < 2:
            raise ValueError("Invalid chat session limits")
        self._ttl = ttl_seconds
        self._capacity = max_sessions
        self._max_turns = max_turns - max_turns % 2
        self._clock = clock
        self._sessions: OrderedDict[SessionKey, _Session] = OrderedDict()

    def _expire(self, now: float) -> None:
        # All entries share a TTL and are ordered by the last write.
        while self._sessions and next(iter(self._sessions.values())).expires <= now:
            self._sessions.popitem(last=False)

    def history(self, key: SessionKey) -> SessionState:
        self._expire(self._clock())
        session = self._sessions.get(key)
        return session.state if session is not None else SessionState()

    def clear(self, key: SessionKey) -> None:
        self._sessions.pop(key, None)

    def _begin(self, key: SessionKey) -> _Session:
        now = self._clock()
        self._expire(now)
        if key not in self._sessions:
            if len(self._sessions) == self._capacity:
                self._sessions.popitem(last=False)
            self._sessions[key] = _Session(now + self._ttl)
        return self._sessions[key]

    def _record(
        self,
        key: SessionKey,
        session: _Session,
        message: str,
        reply: str,
        plan: Intent,
        plan_state: str | None = None,
    ) -> None:
        now = self._clock()
        self._expire(now)
        # A clear, expiry or eviction during a read must not resurrect old state.
        if self._sessions.get(key) is not session:
            return
        turns = (*session.state.turns, ChatTurn("user", message), ChatTurn("model", reply))
        last_intent = (
            plan if plan.kind in {"list", "count", "inspect"} else session.state.last_intent
        )
        if plan_state is None and plan.kind not in {"list", "count", "inspect"}:
            plan_state = session.state.plan_state
        session.state = SessionState(turns[-self._max_turns :], last_intent, plan_state)
        session.expires = now + self._ttl
        self._sessions.move_to_end(key)


class PromotionReads(Protocol):
    async def search(
        self, context: ChatContext, *, cache_enabled: bool
    ) -> Collection[wire.Promotion]: ...

    async def detail(self, context: ChatContext, identity: str) -> wire.Promotion: ...


class ScapiPromotionReads:
    async def search(
        self, context: ChatContext, *, cache_enabled: bool
    ) -> Collection[wire.Promotion]:
        # The Phase 2 adapter is always fresh; caching policy belongs to the read service.
        return await Promotions(context.scapi, context.request_id).scan(wire.Search())

    async def detail(self, context: ChatContext, identity: str) -> wire.Promotion:
        return await Promotions(context.scapi, context.request_id).get(identity)


@dataclass(frozen=True)
class ChatStatus:
    stage: Literal["planning", "retrieving"]


@dataclass(frozen=True)
class ChatResult:
    session_id: str
    intent: Intent
    reply: str
    verified: bool
    interpretation: str
    explorer_hits: list[wire.JsonObject] | None = None
    catalog_total: int | None = None
    parse_source: str = "heuristic"
    intent_payload: dict[str, object] | None = None

    def catalog(self) -> dict[str, object] | None:
        if self.explorer_hits is None:
            return None
        data: dict[str, object] = {
            "explorerHits": self.explorer_hits,
            "returnedCount": len(self.explorer_hits),
        }
        if self.catalog_total is not None:
            data["catalogTotal"] = self.catalog_total
        return data

    def payload(self) -> dict[str, object]:
        return {
            "reply": self.reply,
            "sessionId": self.session_id,
            "route": "direct_promotion_query",
            "intent": self.intent_payload
            if self.intent_payload is not None
            else self.intent.payload(),
            "parseSource": self.parse_source,
            "awaitingConfirmation": False,
            "verified": self.verified,
            "interpretation": self.interpretation,
            **(self.catalog() or {}),
        }


class AdvancedChat(Protocol):
    async def resolve(
        self,
        context: ChatContext,
        session_id: str,
        message: str,
        previous: str | None,
        last_intent: Intent | None,
    ) -> tuple[ChatResult, str | None] | None: ...


class InvalidChatMessage(ValueError):
    pass


def _match(record: wire.Promotion, plan: Intent) -> bool | None:
    """None means the search response lacks a field needed to decide the match."""
    wanted_fields = (
        (record.enabled, plan.enabled),
        (record.archived, plan.archived),
        (record.promotionClass, plan.promotion_class),
    )
    unknown = False
    for actual, expected in wanted_fields:
        if expected is not None:
            if actual is None:
                unknown = True
            elif actual != expected:
                return False
    if plan.text:
        needle = plan.text.casefold()
        if needle not in record.id.casefold():
            if record.name is None:
                unknown = True
            elif not any(needle in name.casefold() for name in record.name.values()):
                return False
    return None if unknown else True


def _markdown(value: str) -> str:
    text = escape(" ".join(value[:180].split()), quote=False)
    return re.sub(r"([\\`*_[\]{}()#!~|])", r"\\\1", text)


class ChatService:
    """A read-only turn executor; planner output cannot introduce tools or mutations."""

    def __init__(
        self,
        *,
        store: ChatSessionStore | None = None,
        reads: PromotionReads | None = None,
        planner: Callable[[str, Intent | None], Intent] = deterministic_intent,
        timeout_seconds: float = 30,
        advanced: AdvancedChat | None = None,
    ) -> None:
        if timeout_seconds <= 0:
            raise ValueError("Invalid chat deadline")
        self.store = store if store is not None else ChatSessionStore()
        self._reads = reads if reads is not None else ScapiPromotionReads()
        self._planner = planner
        self._timeout = timeout_seconds
        self._advanced = advanced

    def history(self, scope: ChatScope, value: object) -> dict[str, object]:
        session_id = read_session_id(value)
        turns = self.store.history((scope, session_id)).turns if session_id is not None else ()
        return {
            "sessionId": session_id,
            "turns": [{"role": turn.role, "text": turn.text} for turn in turns],
            "pendingConfirmation": None,
        }

    def clear(self, scope: ChatScope, value: object) -> None:
        if (session_id := read_session_id(value)) is not None:
            self.store.clear((scope, session_id))

    async def stream_turn(
        self,
        context: ChatContext,
        message: object,
        session_id: object = None,
        *,
        cache_enabled: bool = True,
        confirmation_requested: bool = False,
    ) -> AsyncGenerator[ChatStatus | ChatResult, None]:
        if message is None:
            message = ""
        if not isinstance(message, str) or len(message) > 4000:
            raise InvalidChatMessage("Message must be text of at most 4000 characters")
        message = message.strip()
        identity = read_session_id(session_id) or str(uuid4())
        key = (context.scope, identity)
        session = self.store._begin(key)
        # Browser confirmation fields cannot supply a trusted mutation.
        plan = (
            Intent("confirmation")
            if confirmation_requested
            else self._planner(message, session.state.last_intent)
        )
        follow_up = (
            session.state.plan_state is not None
            and re.match(r"^(?:now |only |same |those |them\b)", message.casefold()) is not None
        )
        try_advanced = (
            self._advanced is not None
            and not confirmation_requested
            and (plan.kind == "unsupported" or follow_up)
        )
        read = plan.kind in {"list", "count", "inspect"} and not try_advanced
        yield ChatStatus("retrieving" if read else "planning")
        async with asyncio.timeout(self._timeout):
            advanced_result = (
                await self._advanced.resolve(
                    context, identity, message, session.state.plan_state, session.state.last_intent
                )
                if try_advanced and self._advanced is not None
                else None
            )
            if advanced_result is None:
                result = await self._execute(context, identity, plan, cache_enabled=cache_enabled)
                plan_state = None
            else:
                result, plan_state = advanced_result
        self.store._record(key, session, message, result.reply, result.intent, plan_state)
        yield result

    async def _execute(
        self, context: ChatContext, session_id: str, plan: Intent, *, cache_enabled: bool
    ) -> ChatResult:
        if plan.kind in {"list", "count"}:
            collection = await self._reads.search(context, cache_enabled=cache_enabled)
            hits = []
            verified = collection.complete
            for record in collection.records:
                match = _match(record, plan)
                if match is None:
                    verified = False
                elif match:
                    hits.append(_project(record, _PROMOTION_FIELDS, custom=True))
            count = len(hits)
            reply = f"Found {count} matching promotion{'s' if count != 1 else ''}."
            if not verified:
                reply += " Results are partial; this is not a verified total."
            return ChatResult(
                session_id,
                plan,
                reply,
                verified,
                "Matched the supported filters against the Salesforce promotion catalog.",
                hits,
                collection.total,
            )
        if plan.kind == "inspect" and plan.promotion_id:
            record = await self._reads.detail(context, plan.promotion_id)
            name = record.name.get("default") if record.name else None
            enabled = "unknown" if record.enabled is None else "yes" if record.enabled else "no"
            reply = (
                f"**Promotion:** {_markdown(record.id)}\n\n"
                f"**Name:** {_markdown(name) if name else 'Not provided'}  \n"
                f"**Class:** {record.promotionClass or 'unknown'}  \n"
                f"**Enabled:** {enabled}"
            )
            return ChatResult(
                session_id,
                plan,
                reply,
                True,
                "Looked up the exact promotion ID in Salesforce.",
                [_project(record, _PROMOTION_FIELDS, custom=True)],
            )
        if plan.kind == "help":
            return ChatResult(session_id, plan, _HELP, False, "No Salesforce read was needed.")
        note = (
            "There is no server-side confirmation to apply."
            if plan.kind == "confirmation"
            else "I couldn't match that request to a supported read. "
            "This chat does not make changes."
        )
        return ChatResult(session_id, plan, f"{note}\n\n{_HELP}", False, note)
