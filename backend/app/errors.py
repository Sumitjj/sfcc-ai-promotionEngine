from uuid import uuid4

from fastapi import Request
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse

_HTTP_ERRORS = {
    400: ("bad_request", "Invalid request"),
    401: ("unauthorized", "Authentication required"),
    403: ("forbidden", "Access denied"),
    404: ("not_found", "Not found"),
    405: ("method_not_allowed", "Method not allowed"),
    409: ("conflict", "Request conflicts with current state"),
    429: ("rate_limited", "Too many requests"),
    503: ("service_unavailable", "Service unavailable"),
}
_SAFE_HEADERS = {"allow", "retry-after", "www-authenticate"}


def error_response(
    status: int, code: str, message: str, request_id: str, headers: dict[str, str] | None = None
) -> JSONResponse:
    return JSONResponse(
        status_code=status,
        content={"error": message, "code": code, "requestId": request_id},
        headers={
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            **(headers or {}),
        },
    )


def _request_id(request: Request) -> str:
    request_id = getattr(request.state, "request_id", None)
    return request_id if isinstance(request_id, str) else uuid4().hex


async def handle_http_error(request: Request, exc: Exception) -> JSONResponse:
    if not isinstance(exc, HTTPException):
        raise exc
    status = exc.status_code
    fallback = (
        ("internal_error", "Internal server error")
        if status >= 500
        else ("http_error", "Request failed")
    )
    code, message = _HTTP_ERRORS.get(status, fallback)
    headers = {
        key: value for key, value in (exc.headers or {}).items() if key.lower() in _SAFE_HEADERS
    }
    return error_response(status, code, message, _request_id(request), headers)


async def handle_validation_error(request: Request, _exc: Exception) -> JSONResponse:
    return error_response(
        422, "validation_error", "Request validation failed", _request_id(request)
    )
