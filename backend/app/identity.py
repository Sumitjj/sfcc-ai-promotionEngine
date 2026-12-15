import asyncio
from collections.abc import Mapping
from time import monotonic

import httpx
import jwt
from pydantic import BaseModel, ConfigDict, Field, HttpUrl, field_validator


class IdentitySettings(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)

    issuer: str = Field(min_length=8, max_length=512)
    jwks_url: HttpUrl
    audience: str = Field(min_length=1, max_length=256)
    browser_origin: HttpUrl

    @field_validator("jwks_url", "browser_origin")
    @classmethod
    def https(cls, url: HttpUrl) -> HttpUrl:
        if url.scheme != "https" or url.username or url.password or url.fragment:
            raise ValueError("Expected HTTPS without credentials or fragment")
        return url

    @field_validator("browser_origin")
    @classmethod
    def origin_only(cls, url: HttpUrl) -> HttpUrl:
        if url.path not in ("", "/") or url.query:
            raise ValueError("Expected an origin without path or query")
        return url


class IdentityUnavailable(Exception):
    pass


class OidcVerifier:
    """Validates access tokens from a configured issuer; never follows token-supplied URLs."""

    def __init__(self, http: httpx.AsyncClient, config: IdentitySettings) -> None:
        self._http = http
        self.config = config
        self._keys: dict[str, jwt.PyJWK] = {}
        self._expires = 0.0
        self._next_refresh = 0.0
        self._lock = asyncio.Lock()

    async def verify(self, token: str) -> Mapping[str, object]:
        if not token or len(token) > 16_384:
            raise jwt.InvalidTokenError()
        header = jwt.get_unverified_header(token)
        kid = header.get("kid")
        if header.get("alg") != "RS256" or not isinstance(kid, str) or not 1 <= len(kid) <= 128:
            raise jwt.InvalidTokenError()
        key = await self._key(kid)
        return jwt.decode(
            token,
            key,
            algorithms=["RS256"],
            issuer=self.config.issuer,
            audience=self.config.audience,
            options={"require": ["iss", "aud", "sub", "exp", "iat"], "verify_sub": True},
            leeway=5,
        )

    async def health(self) -> bool:
        await self._refresh(None)
        return bool(self._keys)

    async def _refresh(self, kid: str | None) -> None:
        if (kid is None or kid in self._keys) and monotonic() < self._expires:
            return
        async with self._lock:
            now = monotonic()
            if (kid is None or kid in self._keys) and now < self._expires:
                return
            if now >= self._next_refresh:
                # Bound unknown-kid refreshes and failed dependency calls.
                self._next_refresh = now + 5
                try:
                    async with asyncio.timeout(5):
                        response = await self._http.get(
                            str(self.config.jwks_url), follow_redirects=False
                        )
                    response.raise_for_status()
                    if len(response.content) > 65_536:
                        raise ValueError()
                    payload = response.json()
                    raw = payload.get("keys") if isinstance(payload, dict) else None
                    if not isinstance(raw, list) or not 1 <= len(raw) <= 50:
                        raise ValueError()
                    keys: dict[str, jwt.PyJWK] = {}
                    for entry in raw:
                        if not isinstance(entry, dict):
                            continue
                        ident = entry.get("kid")
                        if (
                            not isinstance(ident, str)
                            or entry.get("kty") != "RSA"
                            or entry.get("alg", "RS256") != "RS256"
                            or entry.get("use", "sig") != "sig"
                        ):
                            continue
                        if ident in keys:
                            raise ValueError()
                        keys[ident] = jwt.PyJWK.from_dict(entry, algorithm="RS256")
                    if not keys:
                        raise ValueError()
                except (TimeoutError, httpx.HTTPError, jwt.PyJWTError, ValueError, TypeError):
                    raise IdentityUnavailable() from None
                self._keys = keys
                self._expires = monotonic() + 300
            if monotonic() >= self._expires:
                raise IdentityUnavailable()

    async def _key(self, kid: str) -> jwt.PyJWK:
        await self._refresh(kid)
        key = self._keys.get(kid)
        if key is None:
            raise jwt.InvalidTokenError()
        return key
