from dataclasses import dataclass
from uuid import uuid4

import jwt
from fastapi import Request
from fastapi.exceptions import RequestValidationError
from starlette.responses import JSONResponse

from app.errors import error_response
from app.guards import ActorRateLimit
from app.identity import IdentityUnavailable, OidcVerifier
from app.integrations.sfcc.client import ScapiClient
from app.integrations.sfcc.errors import ScapiError

READ = "promotion:read"
WRITE = "promotion:write"
DELETE = "promotion:delete"


class ApiError(Exception):
    def __init__(
        self, code: str, status: int, message: str, *, retry_after: int | None = None
    ) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.message = message
        self.retry_after = retry_after


@dataclass(frozen=True)
class Access:
    scapi: ScapiClient
    request_id: str
    subject: str
    roles: frozenset[str]
    scope: str

    def require(self, role: str) -> None:
        if role not in self.roles:
            raise ApiError("forbidden", 403, "Access denied")


def request_id(request: Request) -> str:
    value = getattr(request.state, "request_id", None)
    return value if isinstance(value, str) else uuid4().hex


def _loopback(request: Request) -> bool:
    client = request.client
    return client is not None and client.host in {"127.0.0.1", "::1"}


async def get_access(request: Request) -> Access:
    verifier = request.app.state.verifier
    # A local workbench has no login proxy. Loopback requests on the local
    # environment use the server-configured site when identity is not configured.
    if (
        not isinstance(verifier, OidcVerifier)
        and getattr(request.app.state, "environment", None) == "local"
        and not request.headers.getlist("Authorization")
        and _loopback(request)
    ):
        scapi = request.app.state.scapi
        if not isinstance(scapi, ScapiClient):
            raise ApiError("salesforce_not_configured", 503, "Salesforce is not configured")
        scope = f"{scapi.site.organization_id}/{scapi.site.site_id}"
        return Access(
            scapi,
            request_id(request),
            "local-operator",
            frozenset({READ, WRITE, DELETE}),
            scope,
        )
    if not isinstance(verifier, OidcVerifier):
        raise ApiError("identity_not_configured", 503, "Identity service is not configured")
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        origins = request.headers.getlist("Origin")
        allowed = str(verifier.config.browser_origin).rstrip("/")
        if (origins and origins != [allowed]) or request.headers.get(
            "Sec-Fetch-Site"
        ) == "cross-site":
            raise ApiError("origin_denied", 403, "Request origin is not allowed")
    values = request.headers.getlist("Authorization")
    scheme, _, token = values[0].partition(" ") if len(values) == 1 else ("", "", "")
    if scheme.lower() != "bearer" or not token:
        raise ApiError("unauthorized", 401, "Authentication required")
    try:
        claims = await verifier.verify(token)
    except jwt.InvalidTokenError:
        raise ApiError("unauthorized", 401, "Authentication required") from None
    except IdentityUnavailable:
        raise ApiError("identity_unavailable", 503, "Identity service is unavailable") from None
    subject = claims.get("sub")
    if not isinstance(subject, str) or not 1 <= len(subject) <= 256:
        raise ApiError("unauthorized", 401, "Authentication required")
    scapi = request.app.state.scapi
    if not isinstance(scapi, ScapiClient):
        raise ApiError("salesforce_not_configured", 503, "Salesforce is not configured")
    scope = f"{scapi.site.organization_id}/{scapi.site.site_id}"
    grants = claims.get("promotion_sites")
    site_roles = grants.get(scope) if isinstance(grants, dict) else None
    roles = (
        frozenset(
            role for role in site_roles if isinstance(role, str) and role in {READ, WRITE, DELETE}
        )
        if isinstance(site_roles, list)
        else frozenset()
    )
    access = Access(scapi, request_id(request), subject, roles, scope)
    access.require(READ)
    limiter = getattr(request.app.state, "actor_rate_limit", None)
    if isinstance(limiter, ActorRateLimit):
        wait = limiter.retry_after(scope, subject, expensive=request.method != "GET")
        if wait is not None:
            raise ApiError("rate_limited", 429, "Too many requests", retry_after=wait)
    return access


def _legacy(request: Request) -> bool:
    return request.url.path.startswith("/api/") and not request.url.path.startswith("/api/v1/")


async def handle_api_error(request: Request, exc: Exception) -> JSONResponse:
    if not isinstance(exc, ApiError):
        raise exc
    headers = {"WWW-Authenticate": "Bearer"} if exc.status == 401 else {}
    if exc.retry_after is not None:
        headers["Retry-After"] = str(exc.retry_after)
    return error_response(exc.status, exc.code, exc.message, request_id(request), headers)


async def handle_scapi_error(request: Request, exc: Exception) -> JSONResponse:
    if not isinstance(exc, ScapiError):
        raise exc
    if exc.uncertain:
        status, code, message = 409, "write_outcome_unknown", "Write outcome needs reconciliation"
    else:
        status = {
            "not_found": 404,
            "forbidden": 403,
            "rate_limited": 429,
            "timeout": 504,
            "conflict": 409,
            "invalid_request": 422,
            "invalid_path": 422,
            "write_credentials_missing": 503,
        }.get(exc.code, 502)
        if _legacy(request):
            status = 400 if request.url.path.startswith("/api/promotions/") else 500
        code = exc.code
        message = "Salesforce could not complete the request"
    return error_response(status, code, message, request_id(request))


async def handle_api_validation(request: Request, exc: Exception) -> JSONResponse:
    if not isinstance(exc, RequestValidationError):
        raise exc
    legacy_promotion = _legacy(request) and request.url.path.startswith("/api/promotions/")
    return error_response(
        400 if legacy_promotion else 422,
        "validation_error",
        "Request validation failed",
        request_id(request),
    )
