"""Service-to-service signature for the Business Manager cartridge.

Canonical UTF-8 string, HMAC-SHA256 hex:
timestamp, nonce, siteId, userLogin, conversationId, sha256 hex of the raw body,
joined with newlines. The cartridge builds the same string in
promotionAssistantService.js.
"""

from __future__ import annotations

import hashlib
import hmac
from collections import OrderedDict
from time import time

from app.api.deps import ApiError

_MAX_NONCES = 4096


class BmAuthenticator:
    def __init__(self, secret: str, skew_seconds: int) -> None:
        self._secret = secret
        self._skew = skew_seconds
        self._nonces: OrderedDict[str, int] = OrderedDict()

    def verify(
        self,
        *,
        timestamp: str,
        nonce: str,
        site_id: str,
        user_login: str,
        conversation_id: str,
        body: bytes,
        signature: str,
        now: float | None = None,
    ) -> None:
        if not self._secret:
            raise ApiError("bm_not_configured", 503, "The assistant is unavailable.")
        if _broken(timestamp) or _broken(nonce) or _broken(site_id) or _broken(user_login):
            raise ApiError("unauthorized", 401, "Request was not accepted.")
        if _broken(conversation_id) or _broken(signature):
            raise ApiError("unauthorized", 401, "Request was not accepted.")
        try:
            issued = int(timestamp)
        except ValueError:
            raise ApiError("unauthorized", 401, "Request was not accepted.") from None
        current = int(time() if now is None else now)
        if abs(current - issued) > self._skew:
            raise ApiError("unauthorized", 401, "Request was not accepted.")
        expected = sign(
            self._secret,
            canonical(timestamp, nonce, site_id, user_login, conversation_id, body),
        )
        if not hmac.compare_digest(expected, signature.lower()):
            raise ApiError("unauthorized", 401, "Request was not accepted.")
        self._remember(nonce, current)

    def _remember(self, nonce: str, current: int) -> None:
        cutoff = current - self._skew
        while self._nonces and next(iter(self._nonces.values())) < cutoff:
            self._nonces.popitem(last=False)
        if nonce in self._nonces:
            raise ApiError("unauthorized", 401, "Request was not accepted.")
        if len(self._nonces) >= _MAX_NONCES:
            self._nonces.popitem(last=False)
        self._nonces[nonce] = current


def canonical(
    timestamp: str,
    nonce: str,
    site_id: str,
    user_login: str,
    conversation_id: str,
    body: bytes,
) -> str:
    digest = hashlib.sha256(body).hexdigest()
    return "\n".join((timestamp, nonce, site_id, user_login, conversation_id, digest))


def sign(secret: str, message: str) -> str:
    return hmac.new(secret.encode(), message.encode(), hashlib.sha256).hexdigest()


def _broken(value: str) -> bool:
    return any(char in value for char in "\r\n") or len(value) > 512
