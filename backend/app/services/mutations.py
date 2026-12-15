import asyncio
import hashlib
import json
import sqlite3
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from time import time
from typing import Literal
from uuid import uuid4

import anyio
from pydantic import JsonValue, ValidationError
from structlog.typing import FilteringBoundLogger

from app.api.deps import DELETE, WRITE, Access, ApiError
from app.integrations.sfcc import wire as w
from app.integrations.sfcc.adapters import Promotions
from app.integrations.sfcc.errors import ScapiError

type Verb = Literal["create", "update", "delete"]


def _fingerprint(value: w.Promotion | None) -> str:
    data = value.model_dump(mode="json", exclude_unset=True) if value else None
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


@dataclass(frozen=True)
class Change:
    action: Verb
    target: str
    expected: str
    payload: w.PromotionCreate | w.PromotionUpdate | None


class MutationService:
    """Durable, single-host confirmation journal. Interrupted writes remain locked."""

    def __init__(self, path: Path, logger: FilteringBoundLogger) -> None:
        self.path = path
        self.logger = logger

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        db = sqlite3.connect(self.path, isolation_level=None, timeout=3)
        try:
            db.row_factory = sqlite3.Row
            with db:
                yield db
        finally:
            db.close()

    async def initialize(self) -> None:
        await asyncio.to_thread(self._initialize)

    async def health(self) -> bool:
        return await asyncio.to_thread(self._health)

    def _health(self) -> bool:
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("SELECT token FROM promotion_mutation LIMIT 0")
            return True

    def _initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS promotion_mutation (
                    token TEXT PRIMARY KEY, actor TEXT NOT NULL, scope TEXT NOT NULL,
                    action TEXT NOT NULL, target TEXT NOT NULL, expected TEXT NOT NULL,
                    payload TEXT, expires REAL NOT NULL, state TEXT NOT NULL,
                    outcome TEXT, request_id TEXT, completed_at REAL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS promotion_mutation_active_target
                    ON promotion_mutation (scope, target)
                    WHERE state IN ('executing', 'unknown');
            """)

    @staticmethod
    async def _current(repo: Promotions, target: str) -> w.Promotion | None:
        try:
            return await repo.get(target)
        except ScapiError as failure:
            if failure.code != "not_found":
                raise
            return None

    async def preview(
        self, access: Access, target: str, values: dict[str, JsonValue] | None
    ) -> dict[str, object]:
        access.require(DELETE if values is None else WRITE)
        repo = Promotions(access.scapi, access.request_id)
        current = await self._current(repo, target)
        if values is None:
            if current is None:
                raise ApiError("not_found", 404, "Promotion not found")
            change = Change("delete", target, _fingerprint(current), None)
        else:
            try:
                change = self._prepare(target, values, current)
            except ValidationError:
                raise ApiError("invalid_payload", 422, "Invalid promotion payload") from None
        secret = uuid4().hex
        expires = time() + 120
        await asyncio.to_thread(self._insert, secret, access, change, expires)
        return {
            "awaitingConfirmation": True,
            "confirmation": {
                "token": secret,
                "operation": change.action,
                "promotionId": change.target,
                "expiresAt": expires,
                "changes": (
                    change.payload.model_dump(mode="json", exclude_none=True)
                    if change.payload
                    else {}
                ),
            },
        }

    @staticmethod
    def _prepare(
        target: str,
        fields: dict[str, JsonValue],
        current: w.Promotion | None,
    ) -> Change:
        if current is None:
            return Change(
                "create", target, _fingerprint(None), w.PromotionCreate.model_validate(fields)
            )
        existing = current.model_dump(mode="json", exclude_unset=True)
        changes = {key: value for key, value in fields.items() if existing.get(key) != value}
        if not changes:
            raise ApiError("no_changes", 409, "No changes to save")
        # Legacy forms can include unchanged read-only fields.
        return Change(
            "update", target, _fingerprint(current), w.PromotionUpdate.model_validate(changes)
        )

    @staticmethod
    def _digest(secret: str) -> str:
        return hashlib.sha256(secret.encode()).hexdigest()

    def _insert(self, secret: str, access: Access, change: Change, expires: float) -> None:
        with self._connect() as db:
            db.execute(
                "DELETE FROM promotion_mutation WHERE state='pending' AND expires <= ?",
                (time(),),
            )
            # Keep at most one unused preview per actor/target.
            db.execute("BEGIN IMMEDIATE")
            db.execute(
                "DELETE FROM promotion_mutation "
                "WHERE state='pending' AND scope=? AND target=? AND actor=?",
                (access.scope, change.target, access.subject),
            )
            db.execute(
                "INSERT INTO promotion_mutation "
                "(token, actor, scope, action, target, expected, payload, expires, state) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')",
                (
                    self._digest(secret),
                    access.subject,
                    access.scope,
                    change.action,
                    change.target,
                    change.expected,
                    change.payload.model_dump_json(exclude_none=True) if change.payload else None,
                    expires,
                ),
            )

    def _claim(self, access: Access, secret: str, target: str, *, destructive: bool) -> Change:
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT action, expected, payload FROM promotion_mutation "
                "WHERE token=? AND actor=? AND scope=? AND target=? "
                "AND expires>? AND state='pending'",
                (self._digest(secret), access.subject, access.scope, target, time()),
            ).fetchone()
            if row is None or (row["action"] == "delete") is not destructive:
                raise ApiError("confirmation_invalid", 409, "Confirmation expired or unavailable")
            try:
                db.execute(
                    "UPDATE promotion_mutation SET state='executing', request_id=? WHERE token=?",
                    (access.request_id, self._digest(secret)),
                )
            except sqlite3.IntegrityError:
                raise ApiError(
                    "mutation_in_progress",
                    409,
                    "An earlier change needs to finish or be reconciled",
                ) from None
            match row["action"]:
                case "delete":
                    return Change("delete", target, row["expected"], None)
                case "create":
                    payload = w.PromotionCreate.model_validate_json(row["payload"])
                    return Change("create", target, row["expected"], payload)
                case "update":
                    payload_update = w.PromotionUpdate.model_validate_json(row["payload"])
                    return Change("update", target, row["expected"], payload_update)
                case _:
                    raise RuntimeError("Invalid mutation journal action")

    def _finish(self, secret: str, state: str, outcome: str) -> None:
        with self._connect() as db:
            db.execute(
                "UPDATE promotion_mutation SET state=?, outcome=?, completed_at=?, payload=NULL "
                "WHERE token=? AND state='executing'",
                (state, outcome, time(), self._digest(secret)),
            )

    async def confirm(
        self,
        access: Access,
        target: str,
        secret: str,
        *,
        destructive: bool,
        invalidate: Callable[[str], Awaitable[None]] | None = None,
    ) -> dict[str, object]:
        access.require(DELETE if destructive else WRITE)
        change = await asyncio.to_thread(
            self._claim, access, secret, target, destructive=destructive
        )
        state, outcome = "unknown", "interrupted"
        repo = Promotions(access.scapi, access.request_id)
        dispatched = False
        try:
            if _fingerprint(await self._current(repo, target)) != change.expected:
                raise ApiError(
                    "stale_preview", 409, "Promotion changed after preview; preview again"
                )
            dispatched = True
            if isinstance(change.payload, w.PromotionCreate):
                result: dict[str, object] = (await repo.create(target, change.payload)).model_dump(
                    mode="json", exclude_unset=True
                )
            elif isinstance(change.payload, w.PromotionUpdate):
                result = (await repo.update(target, change.payload)).model_dump(
                    mode="json", exclude_unset=True
                )
            else:
                await repo.delete(target)
                result = {"id": target, "deleted": True}
            state, outcome = "completed", "applied"
            return {**result, "scapiTrace": []}
        except (ApiError, ScapiError) as failure:
            state = (
                "unknown"
                if dispatched and isinstance(failure, ScapiError) and failure.uncertain
                else "failed"
            )
            outcome = failure.code
            raise
        finally:
            self.logger.info(
                "promotion_mutation",
                action=change.action,
                outcome=outcome,
                state=state,
                confirmation_ref=self._digest(secret)[:16],
            )
            with anyio.CancelScope(shield=True):
                try:
                    await asyncio.to_thread(self._finish, secret, state, outcome)
                finally:
                    if invalidate is not None and dispatched and state != "failed":
                        await invalidate(access.scope)
