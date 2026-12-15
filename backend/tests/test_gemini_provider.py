from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Annotated, Literal

import httpx
import pytest
from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationError
from structlog.testing import capture_logs

from app.ai.provider import GeminiProvider, GeminiSettings, ProviderError

pytestmark = pytest.mark.asyncio

_KEY = "synthetic-gemini-key"
_PROMPT = "private merchant prompt"
_SYSTEM = "private system instructions"
_OUTPUT = "private generated text"

type _Responder = Callable[[httpx.Request], httpx.Response]


def _settings(**overrides: object) -> GeminiSettings:
    return GeminiSettings.model_validate(
        {
            "api_key": _KEY,
            "model": "models/gemini-fast",
            "reasoning_model": "gemini-reasoning",
            "embedding_model": "gemini-text-embedding",
            "input_cost_per_1m": 0.1,
            "output_cost_per_1m": 0.4,
            "embedding_cost_per_1m": 0.2,
            **overrides,
        }
    )


@asynccontextmanager
async def _mock(
    respond: _Responder, config: GeminiSettings | None = None
) -> AsyncIterator[GeminiProvider]:
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(respond),
        follow_redirects=True,
        params={"client-param": "never-transmitted"},
        headers={"X-Unrelated-Header": "never-transmitted"},
        trust_env=False,
    ) as client:
        yield GeminiProvider(client, config or _settings())


def _generate(parts: list[dict[str, object]], *, finish: str = "STOP") -> dict[str, object]:
    return {"candidates": [{"content": {"parts": parts}, "finishReason": finish}]}


def _assert_request(request: httpx.Request, method: str, suffix: str) -> None:
    assert request.method == method
    assert str(request.url) == f"https://generativelanguage.googleapis.com/v1beta/models/{suffix}"
    assert request.headers["x-goog-api-key"] == _KEY
    assert "x-unrelated-header" not in request.headers
    assert _KEY not in str(request.url)


class Predicate(BaseModel):
    kind: Literal["equal"]
    field: Annotated[str, Field(min_length=2)]


class Plan(BaseModel):
    model_config = ConfigDict(extra="forbid")

    predicate: Predicate = Field(description="Gemini forbids this sibling on a ref")
    optional_predicate: Predicate | None = None


async def test_settings_validate_and_hide_api_key() -> None:
    config = GeminiSettings(api_key=SecretStr(_KEY), model="models/gemini-custom")
    assert config.model == config.reasoning_model == "gemini-custom"
    assert _KEY not in repr(config)
    assert _KEY not in config.model_dump_json()
    with pytest.raises(ValidationError) as invalid:
        _settings(api_key=f"{_KEY}\r\nanother header")
    assert _KEY not in str(invalid.value)
    for fields in (
        {"api_key": ""},
        {"model": "https://not-google.example"},
        {"reasoning_model": "../models/other"},
        {"max_output_tokens": 0},
        {"timeout_seconds": 0},
        {"max_response_bytes": 4_000_000},
        {"input_cost_per_1m": float("inf")},
    ):
        with pytest.raises(ValidationError):
            _settings(**fields)


async def test_structured_rest_normalizes_schema_and_validates_result() -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        _assert_request(request, "POST", "gemini-reasoning:generateContent")
        body = json.loads(request.content)
        assert body["contents"] == [{"role": "user", "parts": [{"text": _PROMPT}]}]
        assert body["systemInstruction"] == {"parts": [{"text": _SYSTEM}]}
        config = body["generationConfig"]
        assert config["maxOutputTokens"] == 256
        assert config["responseMimeType"] == "application/json"
        assert "responseSchema" not in config
        schema = config["responseJsonSchema"]
        assert schema["required"] == ["predicate"]
        assert schema["additionalProperties"] is False
        assert schema["propertyOrdering"] == ["predicate", "optional_predicate"]
        assert schema["properties"]["predicate"] == {"$ref": "#/$defs/Predicate"}
        assert schema["properties"]["optional_predicate"] == {
            "anyOf": [{"$ref": "#/$defs/Predicate"}, {"type": "null"}]
        }
        fields = schema["$defs"]["Predicate"]["properties"]
        assert fields["kind"]["enum"] == ["equal"]
        assert "const" not in fields["kind"]
        assert "minLength" not in fields["field"]
        return httpx.Response(
            200,
            json=_generate(
                [
                    {"thought": True, "text": "never included"},
                    {"text": '{"predicate":'},
                    {"text": '{"kind":"equal","field":"id"}}'},
                ]
            ),
        )

    async with _mock(respond, _settings(max_output_tokens=256)) as provider:
        result = await provider.structured(_PROMPT, Plan, system=_SYSTEM, reasoning=True)
    assert result.predicate == Predicate(kind="equal", field="id")
    assert result.optional_predicate is None


class OptionalTree(BaseModel):
    children: list[OptionalTree] = Field(default_factory=list, max_length=4)


class RequiredTree(BaseModel):
    child: RequiredTree | None


async def test_native_refs_allow_optional_but_not_required_nullable_recursion() -> None:
    sent = 0

    def respond(request: httpx.Request) -> httpx.Response:
        nonlocal sent
        sent += 1
        body = json.loads(request.content)
        schema = body["generationConfig"]["responseJsonSchema"]
        assert schema["$ref"] == "#/$defs/OptionalTree"
        items = schema["$defs"]["OptionalTree"]["properties"]["children"]["items"]
        assert items == {"$ref": "#/$defs/OptionalTree"}
        return httpx.Response(200, json=_generate([{"text": '{"children":[{}]}'}]))

    async with _mock(respond) as provider:
        tree = await provider.structured(_PROMPT, OptionalTree, system=_SYSTEM)
        with pytest.raises(ProviderError, match="^invalid_schema$"):
            await provider.structured(_PROMPT, RequiredTree, system=_SYSTEM)
    assert tree.children == [OptionalTree()]
    assert sent == 1


async def test_complete_records_sanitized_usage_and_bills_thinking_tokens() -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        _assert_request(request, "POST", "gemini-fast:generateContent")
        body = json.loads(request.content)
        assert body["generationConfig"] == {"maxOutputTokens": 1024}
        return httpx.Response(
            200,
            json={
                **_generate(
                    [
                        {"text": "private ", "thought": True},
                        {"text": "private "},
                        {"text": "generated text"},
                    ]
                ),
                "usageMetadata": {
                    "promptTokenCount": 1000,
                    "candidatesTokenCount": 200,
                    "thoughtsTokenCount": 50,
                    "totalTokenCount": 1250,
                },
            },
        )

    with capture_logs() as logs:
        async with _mock(respond) as provider:
            assert await provider.complete(_PROMPT, system=_SYSTEM) == _OUTPUT
    assert len(logs) == 1
    event = logs[0]
    assert event["event"] == "gemini_call"
    assert event["operation"] == "complete"
    assert event["outcome"] == "ok"
    assert event["latency_ms"] >= 0
    assert event["input_tokens"] == 1000
    assert event["output_tokens"] == 200
    assert event["thought_tokens"] == 50
    assert event["total_tokens"] == 1250
    assert event["estimated_cost_usd"] == pytest.approx(0.0002)
    assert all(value not in repr(logs) for value in (_KEY, _PROMPT, _SYSTEM, _OUTPUT))


async def test_embed_count_tokens_and_health_use_documented_rest_shapes() -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith(":embedContent"):
            _assert_request(request, "POST", "gemini-text-embedding:embedContent")
            assert json.loads(request.content) == {
                "model": "models/gemini-text-embedding",
                "content": {"parts": [{"text": _PROMPT}]},
            }
            return httpx.Response(
                200,
                json={
                    "embedding": {"values": [0.2, 1, -0.5]},
                    "usageMetadata": {"promptTokenCount": 11},
                },
            )
        if path.endswith("gemini-fast:countTokens"):
            _assert_request(request, "POST", "gemini-fast:countTokens")
            assert json.loads(request.content) == {
                "contents": [{"role": "user", "parts": [{"text": _PROMPT}]}]
            }
            return httpx.Response(200, json={"totalTokens": 0})
        if path.endswith("gemini-reasoning:countTokens"):
            _assert_request(request, "POST", "gemini-reasoning:countTokens")
            assert json.loads(request.content) == {
                "generateContentRequest": {
                    "model": "models/gemini-reasoning",
                    "contents": [{"role": "user", "parts": [{"text": _PROMPT}]}],
                    "systemInstruction": {"parts": [{"text": _SYSTEM}]},
                }
            }
            return httpx.Response(200, json={"totalTokens": 12})
        _assert_request(request, "GET", "gemini-fast")
        assert request.content == b""
        assert request.extensions["timeout"]["read"] == 2.0
        return httpx.Response(200, json={"name": "models/gemini-fast"})

    with capture_logs() as logs:
        async with _mock(respond) as provider:
            vector = await provider.embed(_PROMPT)
            assert vector == [0.2, 1.0, -0.5]
            assert all(isinstance(value, float) for value in vector)
            assert await provider.count_tokens(_PROMPT) == 0
            assert await provider.count_tokens(_PROMPT, system=_SYSTEM, reasoning=True) == 12
            assert await provider.health() is True
    assert [event["operation"] for event in logs] == [
        "embed",
        "count_tokens",
        "count_tokens",
        "health",
    ]
    assert logs[0]["input_tokens"] == 11
    assert logs[0]["estimated_cost_usd"] == pytest.approx(0.0000022)
    assert logs[2]["total_tokens"] == 12
    assert logs[2]["estimated_cost_usd"] is None


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (301, "unavailable"),
        (400, "request_rejected"),
        (401, "auth"),
        (403, "auth"),
        (404, "model_not_found"),
        (408, "timeout"),
        (429, "rate_limited"),
        (500, "unavailable"),
        (503, "unavailable"),
        (504, "timeout"),
    ],
)
async def test_http_errors_are_sanitized_and_never_redirect_or_retry(
    status: int, code: str
) -> None:
    calls = 0

    def respond(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        _assert_request(request, "POST", "gemini-fast:generateContent")
        return httpx.Response(
            status,
            headers={"Location": "https://not-google.example/path"},
            json={"error": {"message": f"{_KEY} {_PROMPT} {_OUTPUT}"}},
        )

    with capture_logs() as logs:
        async with _mock(respond) as provider:
            with pytest.raises(ProviderError) as caught:
                await provider.complete(_PROMPT, system=_SYSTEM)
    assert calls == 1
    assert caught.value.code == str(caught.value) == code
    assert caught.value.__context__ is None
    assert logs[0]["outcome"] == code
    assert all(value not in repr(logs) for value in (_KEY, _PROMPT, _SYSTEM, _OUTPUT))


@pytest.mark.parametrize(
    ("envelope", "code"),
    [
        ({"promptFeedback": {"blockReason": "SAFETY"}}, "blocked"),
        (_generate([{"text": "filtered text"}], finish="SAFETY"), "blocked"),
        (_generate([{"text": "partial text"}], finish="MAX_TOKENS"), "truncated"),
        (_generate([{"text": "partial text"}], finish="CONTINUATION"), "truncated"),
        (_generate([{"text": "partial text"}], finish="OTHER"), "invalid_response"),
        (_generate([{"text": "thought only", "thought": True}]), "invalid_response"),
        (_generate([{"text": "  "}]), "invalid_response"),
        ({"candidates": []}, "invalid_response"),
        (["not an object"], "invalid_response"),
    ],
)
async def test_unusable_generation_is_not_returned(envelope: object, code: str) -> None:
    async with _mock(lambda _: httpx.Response(200, json=envelope)) as provider:
        with pytest.raises(ProviderError) as caught:
            await provider.complete(_PROMPT, system=_SYSTEM)
    assert caught.value.code == code


@pytest.mark.parametrize(
    "answer",
    [
        f"not JSON: {_OUTPUT}",
        '{"predicate":{"kind":"equal","field":"a"}}',
        '{"predicate":{"kind":"equal","field":42}}',
        '{"predicate":{"kind":"equal","field":"id"},"extra":true}',
    ],
)
async def test_invalid_structured_answer_keeps_billable_usage_without_leaking(answer: str) -> None:
    payload = {
        **_generate([{"text": answer}]),
        "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 4},
    }
    with capture_logs() as logs:
        async with _mock(lambda _: httpx.Response(200, json=payload)) as provider:
            with pytest.raises(ProviderError, match="^invalid_response$") as caught:
                await provider.structured(_PROMPT, Plan, system=_SYSTEM)
    assert caught.value.__context__ is None
    assert logs[0]["outcome"] == "invalid_response"
    assert logs[0]["output_tokens"] == 4
    assert answer not in repr(logs)


@pytest.mark.parametrize("values", ["[]", "[true]", '["1.2"]', "[1e3000]", "[null]"])
async def test_embed_rejects_empty_non_numeric_or_non_finite_vectors(values: str) -> None:
    content = '{"embedding":{"values":' + values + "}}"
    async with _mock(lambda _: httpx.Response(200, content=content)) as provider:
        with pytest.raises(ProviderError, match="^invalid_response$"):
            await provider.embed(_PROMPT)


@pytest.mark.parametrize("count", [-1, True, "0", 2**31, None])
async def test_count_tokens_rejects_malformed_counts(count: object) -> None:
    async with _mock(lambda _: httpx.Response(200, json={"totalTokens": count})) as provider:
        with pytest.raises(ProviderError, match="^invalid_response$"):
            await provider.count_tokens(_PROMPT)


async def test_malformed_body_and_unhealthy_model_are_handled() -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(200, content=f"invalid JSON {_OUTPUT}")
        return httpx.Response(200, json={"name": "models/another-model"})

    async with _mock(respond) as provider:
        with pytest.raises(ProviderError, match="^invalid_response$") as caught:
            await provider.complete(_PROMPT, system=_SYSTEM)
        assert caught.value.__context__ is None
        assert await provider.health() is False


@pytest.mark.parametrize(
    ("text", "code"),
    [
        ("é" * 64, "request_too_large"),
        ("x" * 130, "request_too_large"),
        ("\ud800", "invalid_input"),
        ("  ", "invalid_input"),
    ],
)
async def test_request_bounds_apply_before_transport(text: str, code: str) -> None:
    def respond(_: httpx.Request) -> httpx.Response:
        pytest.fail("Invalid or oversized requests must not reach transport")

    async with _mock(respond, _settings(max_request_bytes=128)) as provider:
        with pytest.raises(ProviderError) as caught:
            await provider.embed(text)
    assert caught.value.code == code


class BoundedStream(httpx.AsyncByteStream):
    def __init__(self) -> None:
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield b"x" * 50
        yield b"x" * 50
        pytest.fail("The response stream must stop when the byte limit is hit")

    async def aclose(self) -> None:
        self.closed = True


async def test_response_byte_limit_counts_streamed_bytes_and_closes_response() -> None:
    stream = BoundedStream()
    async with _mock(
        lambda _: httpx.Response(200, stream=stream), _settings(max_response_bytes=90)
    ) as provider:
        with pytest.raises(ProviderError, match="^response_too_large$"):
            await provider.complete(_PROMPT, system=_SYSTEM)
    assert stream.closed


class SlowStream(httpx.AsyncByteStream):
    def __init__(self) -> None:
        self.started = asyncio.Event()
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[bytes]:
        yield b"{"
        self.started.set()
        await asyncio.Event().wait()

    async def aclose(self) -> None:
        self.closed = True


async def test_wall_timeout_covers_body_and_closes_response() -> None:
    stream = SlowStream()
    async with _mock(
        lambda _: httpx.Response(200, stream=stream), _settings(timeout_seconds=0.05)
    ) as provider:
        with pytest.raises(ProviderError, match="^timeout$") as caught:
            await provider.complete(_PROMPT, system=_SYSTEM)
    assert caught.value.__context__ is None
    assert stream.started.is_set() and stream.closed


async def test_cancellation_is_propagated_and_closes_response() -> None:
    stream = SlowStream()
    with capture_logs() as logs:
        async with _mock(lambda _: httpx.Response(200, stream=stream)) as provider:
            task = asyncio.create_task(provider.complete(_PROMPT, system=_SYSTEM))
            await stream.started.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
    assert stream.closed
    assert logs[0]["outcome"] == "cancelled"


@pytest.mark.parametrize(
    ("error", "code"), [(httpx.ReadTimeout, "timeout"), (httpx.ConnectError, "unavailable")]
)
async def test_transport_error_is_redacted_and_health_is_false(
    error: type[httpx.RequestError], code: str
) -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        raise error(f"{_KEY} {_PROMPT} {_OUTPUT}", request=request)

    with capture_logs() as logs:
        async with _mock(respond) as provider:
            with pytest.raises(ProviderError) as caught:
                await provider.complete(_PROMPT, system=_SYSTEM)
            assert await provider.health() is False
    assert str(caught.value) == code
    assert caught.value.__context__ is None
    assert all(value not in repr(logs) for value in (_KEY, _PROMPT, _SYSTEM, _OUTPUT))
