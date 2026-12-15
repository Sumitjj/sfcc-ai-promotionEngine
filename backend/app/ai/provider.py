"""Bounded async adapter for the Gemini Developer API (v1beta)."""

import asyncio
import json
import math
import re
from collections.abc import Callable
from dataclasses import dataclass
from time import perf_counter
from typing import Annotated, Literal

import httpx
import structlog
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError, field_validator
from pydantic.errors import PydanticUserError

from app.telemetry import Outcome, Telemetry, current_telemetry, dependency_span, finish_dependency

_ORIGIN = "https://generativelanguage.googleapis.com/v1beta"
_DEFAULT_MODEL = "gemini-3.5-flash-lite"
_MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
_LOGGER = structlog.get_logger(__name__)

type _Object = dict[str, object]
type _Operation = Literal["structured", "complete", "embed", "count_tokens", "health"]
type _ErrorCode = Literal[
    "auth",
    "blocked",
    "invalid_input",
    "invalid_response",
    "invalid_schema",
    "model_not_found",
    "rate_limited",
    "request_rejected",
    "request_too_large",
    "response_too_large",
    "timeout",
    "truncated",
    "unavailable",
]
type _Tariff = Annotated[float, Field(ge=0, le=1_000_000)]


class GeminiSettings(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", hide_input_in_errors=True)

    api_key: Annotated[SecretStr, Field(min_length=1, max_length=512)]
    model: str = Field(default=_DEFAULT_MODEL, validate_default=True)
    reasoning_model: str = Field(default_factory=lambda data: str(data["model"]))
    embedding_model: str = Field(default="gemini-embedding-001", validate_default=True)
    timeout_seconds: Annotated[float, Field(gt=0, le=120)] = 20.0
    health_timeout_seconds: Annotated[float, Field(gt=0, le=10)] = 2.0
    max_output_tokens: Annotated[int, Field(ge=1, le=65_536)] = 1024
    max_request_bytes: Annotated[int, Field(ge=1, le=2_097_152)] = 131_072
    max_response_bytes: Annotated[int, Field(ge=1, le=2_097_152)] = 262_144
    input_cost_per_1m: _Tariff | None = None
    output_cost_per_1m: _Tariff | None = None
    embedding_cost_per_1m: _Tariff | None = None

    @field_validator("api_key")
    @classmethod
    def _valid_header_value(cls, value: SecretStr) -> SecretStr:
        if not re.fullmatch(r"[!-~]+", value.get_secret_value()):
            raise ValueError("Invalid Gemini API key format")
        return value

    @field_validator("model", "reasoning_model", "embedding_model")
    @classmethod
    def _valid_model_id(cls, value: str) -> str:
        model_id = value.removeprefix("models/")
        if not _MODEL_ID.fullmatch(model_id):
            raise ValueError("Invalid Gemini model ID")
        return model_id


class ProviderError(Exception):
    """Public failure category; never contains remote messages or request data."""

    def __init__(self, code: _ErrorCode) -> None:
        super().__init__(code)
        self.code = code


_SCHEMA_VALUES = (
    "$id",
    "$anchor",
    "type",
    "format",
    "title",
    "description",
    "enum",
    "minItems",
    "maxItems",
    "minimum",
    "maximum",
    "required",
    "propertyOrdering",
)


def _wire_schema(source: _Object) -> _Object:
    """Project Pydantic JSON Schema onto the subset accepted by generateContent."""
    definitions = _object(source.get("$defs"))
    required_refs: dict[str, set[str]] = {name: set() for name in definitions}

    def project(value: object, refs: set[str] | None, depth: int) -> _Object:
        if not isinstance(value, dict) or depth > 32:
            raise ProviderError("invalid_schema")
        ref = value.get("$ref")
        if ref is not None:
            if (
                not isinstance(ref, str)
                or not ref.startswith("#/$defs/")
                or (target := ref.removeprefix("#/$defs/")) not in definitions
            ):
                raise ProviderError("invalid_schema")
            if refs is not None:
                refs.add(target)
            # Gemini disallows non-$ siblings even though Pydantic can emit them.
            return {"$ref": ref}

        result = {key: value[key] for key in _SCHEMA_VALUES if key in value}
        const = value.get("const")
        if type(const) in (str, int, float):
            result["enum"] = [const]
        if "enum" in result and (
            not isinstance(result["enum"], list)
            or any(type(item) not in (str, int, float) for item in result["enum"])
        ):
            result.pop("enum")
        properties = _object(value.get("properties"))
        if "properties" in value:
            required = value.get("required", [])
            result["properties"] = {
                name: project(child, refs if name in required else None, depth + 1)
                for name, child in properties.items()
            }
            result.setdefault("propertyOrdering", list(properties))
        for key in ("items", "additionalProperties"):
            child = value.get(key)
            if key == "additionalProperties" and isinstance(child, bool):
                result[key] = child
            elif isinstance(child, dict):
                result[key] = project(child, refs if key == "items" else None, depth + 1)
        for key in ("anyOf", "oneOf", "prefixItems"):
            choices = value.get(key)
            if isinstance(choices, list):
                result[key] = [project(choice, refs, depth + 1) for choice in choices]
        return result

    root = project(source, None, 0)
    if definitions:
        root["$defs"] = {
            name: project(definition, required_refs[name], 0)
            for name, definition in definitions.items()
        }

    # Nullable alternatives don't make a required recursive property supported.
    # An optional property can terminate a cycle; required-only edges cannot.
    visiting: set[str] = set()
    checked: set[str] = set()

    def check(name: str, depth: int) -> None:
        if name in visiting or depth > 32:
            raise ProviderError("invalid_schema")
        if name in checked:
            return
        visiting.add(name)
        for ref_name in required_refs[name]:
            check(ref_name, depth + 1)
        visiting.remove(name)
        checked.add(name)

    for name in definitions:
        check(name, 0)
    return root


def _object(value: object) -> _Object:
    return value if isinstance(value, dict) else {}


def _tokens(value: object) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 2**31 - 1:
        return value
    return None


@dataclass(frozen=True)
class _Usage:
    input: int | None = None
    output: int | None = None
    thoughts: int | None = None
    total: int | None = None

    @classmethod
    def read(cls, operation: _Operation, response: _Object) -> "_Usage":
        if operation == "count_tokens":
            count = _tokens(response.get("totalTokens"))
            return cls(input=count, total=count)
        usage = _object(response.get("usageMetadata"))
        return cls(
            input=_tokens(usage.get("promptTokenCount")),
            output=_tokens(usage.get("candidatesTokenCount")),
            thoughts=_tokens(usage.get("thoughtsTokenCount")),
            total=_tokens(usage.get("totalTokenCount")),
        )

    def cost(self, operation: _Operation, config: GeminiSettings) -> float | None:
        if operation == "embed":
            rate = config.embedding_cost_per_1m
            if self.input is not None and rate is not None:
                return self.input * rate / 1_000_000
            return None
        if operation not in {"structured", "complete"}:
            return None
        input_rate, output_rate = config.input_cost_per_1m, config.output_cost_per_1m
        if self.input is None or input_rate is None or output_rate is None:
            return None
        billed_output = (self.output or 0) + (self.thoughts or 0)
        return (self.input * input_rate + billed_output * output_rate) / 1_000_000


_BLOCKED_FINISH_REASONS = (
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
    "ESCALATION",
)


def _generated_text(response: _Object) -> str:
    block = _object(response.get("promptFeedback")).get("blockReason")
    if isinstance(block, str) and block not in ("", "BLOCK_REASON_UNSPECIFIED"):
        raise ProviderError("blocked")
    candidates = response.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        raise ProviderError("invalid_response")
    candidate = _object(candidates[0])
    finish = candidate.get("finishReason")
    if finish in _BLOCKED_FINISH_REASONS:
        raise ProviderError("blocked")
    if finish in ("MAX_TOKENS", "CONTINUATION"):
        raise ProviderError("truncated")
    if finish not in (None, "STOP"):
        raise ProviderError("invalid_response")
    parts = _object(candidate.get("content")).get("parts")
    if not isinstance(parts, list):
        raise ProviderError("invalid_response")
    fragments = [
        text
        for part in parts
        if (item := _object(part)).get("thought") is not True
        and isinstance(text := item.get("text"), str)
    ]
    text = "".join(fragments)
    if not text.strip():
        raise ProviderError("invalid_response")
    return text


def _embedding(response: _Object) -> list[float]:
    values = _object(response.get("embedding")).get("values")
    if not isinstance(values, list) or not values:
        raise ProviderError("invalid_response")
    vector: list[float] = []
    for value in values:
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            raise ProviderError("invalid_response")
        try:
            number = float(value)
        except OverflowError:
            raise ProviderError("invalid_response") from None
        if not math.isfinite(number):
            raise ProviderError("invalid_response")
        vector.append(number)
    return vector


def _token_count(response: _Object) -> int:
    count = _tokens(response.get("totalTokens"))
    if count is None:
        raise ProviderError("invalid_response")
    return count


def _status_code(status: int) -> _ErrorCode:
    if status in (401, 403):
        return "auth"
    if status == 404:
        return "model_not_found"
    if status == 429:
        return "rate_limited"
    if status in (408, 504):
        return "timeout"
    if 400 <= status < 500:
        return "request_rejected"
    return "unavailable"


def _content(text: str, role: str | None = None) -> _Object:
    content: _Object = {"parts": [{"text": text}]}
    if role is not None:
        content["role"] = role
    return content


class GeminiProvider:
    def __init__(
        self, http: httpx.AsyncClient, config: GeminiSettings, *, telemetry: Telemetry | None = None
    ) -> None:
        self._http = http
        self._config = config
        self._telemetry = telemetry

    def _model(self, reasoning: bool) -> str:
        return self._config.reasoning_model if reasoning else self._config.model

    async def structured[T: BaseModel](
        self, prompt: str, schema: type[T], *, system: str, reasoning: bool = False
    ) -> T:
        def schema_request() -> _Object:
            try:
                wire = _wire_schema(schema.model_json_schema())
            except (PydanticUserError, RecursionError):
                pass
            else:
                return self._generation_body(prompt, system, wire)
            raise ProviderError("invalid_schema")

        def parse(response: _Object) -> T:
            try:
                return schema.model_validate_json(_generated_text(response), strict=True)
            except ValidationError:
                pass
            raise ProviderError("invalid_response")

        return await self._call(
            "structured", self._model(reasoning), "generateContent", schema_request, parse
        )

    async def complete(self, prompt: str, *, system: str, reasoning: bool = False) -> str:
        return await self._call(
            "complete",
            self._model(reasoning),
            "generateContent",
            lambda: self._generation_body(prompt, system),
            _generated_text,
        )

    async def embed(self, text: str) -> list[float]:
        model = self._config.embedding_model

        def body() -> _Object:
            self._check_text(text)
            return {"model": f"models/{model}", "content": _content(text)}

        return await self._call("embed", model, "embedContent", body, _embedding)

    async def count_tokens(
        self, text: str, *, system: str | None = None, reasoning: bool = False
    ) -> int:
        """Return the chosen model's token count, optionally including system instructions."""
        model = self._model(reasoning)

        def body() -> _Object:
            self._check_text(text, system or "")
            contents = [_content(text, "user")]
            if not system:
                return {"contents": contents}
            return {
                "generateContentRequest": {
                    "model": f"models/{model}",
                    "contents": contents,
                    "systemInstruction": _content(system),
                }
            }

        return await self._call("count_tokens", model, "countTokens", body, _token_count)

    async def health(self) -> bool:
        """Check credentials and primary generation model via metadata, without generation."""
        model = self._config.model

        def parse(response: _Object) -> bool:
            if response.get("name") != f"models/{model}":
                raise ProviderError("invalid_response")
            return True

        try:
            return await self._call("health", model, None, None, parse)
        except ProviderError:
            return False

    def _check_text(self, text: str, system: str = "") -> None:
        limit = self._config.max_request_bytes
        if len(text) + len(system) > limit:
            raise ProviderError("request_too_large")
        if not text.strip():
            raise ProviderError("invalid_input")
        # UTF-8 and serialized JSON byte length are checked before the transport.

    def _generation_body(self, prompt: str, system: str, schema: _Object | None = None) -> _Object:
        self._check_text(prompt, system)
        config: _Object = {"maxOutputTokens": self._config.max_output_tokens}
        if schema is not None:
            config.update(responseMimeType="application/json", responseJsonSchema=schema)
        body: _Object = {"contents": [_content(prompt, "user")], "generationConfig": config}
        if system:
            body["systemInstruction"] = _content(system)
        return body

    async def _call[T](
        self,
        operation: _Operation,
        model: str,
        action: str | None,
        body: Callable[[], _Object] | None,
        parse: Callable[[_Object], T],
    ) -> T:
        start = perf_counter()
        usage = _Usage()
        outcome = "ok"
        metric_outcome: Outcome = "ok"
        telemetry = current_telemetry(self._telemetry)
        logger = telemetry.logger if telemetry else _LOGGER
        with dependency_span(telemetry, "gemini", operation) as span:
            try:
                response = await self._request(model, action, body() if body is not None else None)
                usage = _Usage.read(operation, response)
                return parse(response)
            except ProviderError as error:
                outcome, metric_outcome = error.code, "error"
                raise
            except asyncio.CancelledError:
                outcome = metric_outcome = "cancelled"
                raise
            except Exception:
                outcome, metric_outcome = "internal_error", "error"
                raise
            finally:
                elapsed = perf_counter() - start
                cost = usage.cost(operation, self._config)
                if telemetry is not None:
                    telemetry.observe_model(
                        operation,
                        metric_outcome,
                        elapsed,
                        tokens=(
                            ("input", usage.input),
                            ("output", usage.output),
                            ("thought", usage.thoughts),
                            ("total", usage.total),
                        ),
                        cost=cost,
                    )
                    finish_dependency(span, metric_outcome)
                    if usage.input is not None:
                        span.set_attribute("gen_ai.usage.input_tokens", usage.input)
                    if usage.output is not None:
                        span.set_attribute("gen_ai.usage.output_tokens", usage.output)
                    if cost is not None:
                        span.set_attribute("app.model.estimated_cost_usd", cost)
                logger.info(
                    "gemini_call",
                    operation=operation,
                    outcome=outcome,
                    latency_ms=round(elapsed * 1000, 2),
                    input_tokens=usage.input,
                    output_tokens=usage.output,
                    thought_tokens=usage.thoughts,
                    total_tokens=usage.total,
                    estimated_cost_usd=cost,
                )

    async def _request(self, model: str, action: str | None, payload: _Object | None) -> _Object:
        if self._http.is_closed:
            raise ProviderError("unavailable")
        headers = {
            "X-Goog-Api-Key": self._config.api_key.get_secret_value(),
            "Accept": "application/json",
            "Accept-Encoding": "identity",
        }
        content = None
        if payload is not None:
            try:
                content = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
            except ValueError:
                pass
            if content is None:
                raise ProviderError("invalid_input")
            if len(content) > self._config.max_request_bytes:
                raise ProviderError("request_too_large")
            headers["Content-Type"] = "application/json"
        url = f"{_ORIGIN}/models/{model}"
        budget = self._config.timeout_seconds
        if action is None:
            budget = min(budget, self._config.health_timeout_seconds)
        request = httpx.Request(
            "GET" if action is None else "POST",
            f"{url}:{action}" if action is not None else url,
            headers=headers,
            content=content,
            extensions={"timeout": httpx.Timeout(budget).as_dict()},
        )
        try:
            async with asyncio.timeout(budget):
                response = await self._http.send(
                    request, stream=True, auth=None, follow_redirects=False
                )
                try:
                    return await self._read(response)
                finally:
                    await response.aclose()
        except (TimeoutError, httpx.TimeoutException):
            code: _ErrorCode = "timeout"
        except httpx.RequestError:
            code = "unavailable"
        raise ProviderError(code)

    async def _read(self, response: httpx.Response) -> _Object:
        if not response.is_success:
            raise ProviderError(_status_code(response.status_code))
        if response.headers.get("Content-Encoding", "identity").lower() != "identity":
            raise ProviderError("invalid_response")
        limit = self._config.max_response_bytes
        raw = bytearray()
        async for chunk in response.aiter_bytes():
            if len(raw) + len(chunk) > limit:
                raise ProviderError("response_too_large")
            raw.extend(chunk)
        try:
            result: object = json.loads(raw)
        except (ValueError, RecursionError):
            pass
        else:
            if isinstance(result, dict):
                return result
        raise ProviderError("invalid_response")
