import asyncio
from dataclasses import dataclass, field
from time import monotonic

import httpx
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError

from app.integrations.sfcc.config import Credentials, Scope, Site
from app.integrations.sfcc.errors import ScapiError

# Public Account Manager OAuth endpoint, not a credential.
TOKEN_URL = "https://account.demandware.com/dwsso/oauth2/access_token"  # nosec B105


class TokenResponse(BaseModel):
    model_config = ConfigDict(strict=True, hide_input_in_errors=True)

    access_token: SecretStr = Field(min_length=1)
    expires_in: int = Field(gt=0)
    token_type: str = "Bearer"


@dataclass(frozen=True)
class AccessToken:
    value: SecretStr = field(repr=False)
    refresh_at: float


class AccountManager:
    """One instance per site configuration and credential pair, reused across requests."""

    def __init__(
        self,
        client: httpx.AsyncClient,
        site: Site,
        read: Credentials,
        write: Credentials | None = None,
    ) -> None:
        self._client = client
        self._tenant = site.tenant_id
        self._read = read
        self._write = write
        self._tokens: dict[Scope, AccessToken] = {}
        self._locks = {scope: asyncio.Lock() for scope in Scope}

    async def token(self, scope: Scope, *, rejected: AccessToken | None = None) -> AccessToken:
        # Object identity ensures a late 401 cannot discard another request's refreshed token.
        cached = self._tokens.get(scope)
        if cached is not None and cached is not rejected and monotonic() < cached.refresh_at:
            return cached
        async with self._locks[scope]:
            cached = self._tokens.get(scope)
            if cached is not None and cached is not rejected and monotonic() < cached.refresh_at:
                return cached
            self._tokens.pop(scope, None)
            credentials = self._write if scope is Scope.PROMOTIONS_WRITE else self._read
            if credentials is None:
                raise ScapiError("write_credentials_missing", "account_manager")
            token = await self._renew(scope, credentials)
            self._tokens[scope] = token
            return token

    async def _renew(self, scope: Scope, credentials: Credentials) -> AccessToken:
        started = monotonic()
        try:
            response = await self._client.post(
                TOKEN_URL,
                auth=httpx.BasicAuth(
                    credentials.client_id.get_secret_value(),
                    credentials.client_secret.get_secret_value(),
                ),
                data={
                    "grant_type": "client_credentials",
                    "scope": f"SALESFORCE_COMMERCE_API:{self._tenant} {scope}",
                },
                follow_redirects=False,
            )
        except httpx.RequestError:
            raise ScapiError("oauth_unavailable", "account_manager") from None
        if response.status_code != 200:
            code = "oauth_rejected" if response.status_code < 500 else "oauth_unavailable"
            raise ScapiError(code, "account_manager", response.status_code)
        try:
            token = TokenResponse.model_validate_json(response.content)
        except ValidationError:
            raise ScapiError("oauth_invalid_response", "account_manager") from None
        lifetime = token.expires_in
        refresh_at = started + lifetime - min(30, lifetime / 10)
        if token.token_type.lower() != "bearer" or refresh_at <= monotonic():
            raise ScapiError("oauth_invalid_response", "account_manager")
        # Restrict the header value before it can enter HTTPX error or trace data.
        value = token.access_token.get_secret_value()
        if not value.isascii() or any(not 33 <= ord(char) <= 126 for char in value):
            raise ScapiError("oauth_invalid_response", "account_manager")
        return AccessToken(token.access_token, refresh_at)
