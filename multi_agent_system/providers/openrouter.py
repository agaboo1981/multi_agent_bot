"""OpenRouter provider using the official OpenAI-compatible AsyncOpenAI client."""

from __future__ import annotations

import json
import uuid
from collections.abc import AsyncIterator
from typing import Any

from multi_agent_system.providers.base import (
    BaseProvider,
    LLMMessage,
    LLMResponse,
    ProviderError,
    TokenUsage,
    ToolCall,
    ToolDefinition,
    build_provider_tool_name_maps,
)


class OpenRouterProvider(BaseProvider):
    """OpenRouter integration via OpenAI-compatible API."""

    name = "openrouter"

    def __init__(
        self,
        api_key: str | None,
        base_url: str = "https://openrouter.ai/api/v1",
        app_title: str = "PersonalMultiAgentOS",
    ) -> None:
        self._api_key = api_key
        self._base_url = base_url.rstrip("/")
        self._app_title = app_title
        self._cached_models: list[str] = []

    def is_configured(self) -> bool:
        return bool(self._api_key)

    def _build_client(self, timeout: float = 60.0) -> Any:
        if not self._api_key:
            raise ProviderError("OPENROUTER_API_KEY is not configured.", self.name)
        from openai import AsyncOpenAI

        return AsyncOpenAI(
            api_key=self._api_key,
            base_url=self._base_url,
            timeout=timeout,
            default_headers={
                "X-Title": self._app_title,
            },
        )

    async def validate_connection(self) -> tuple[bool, str]:
        if not self.is_configured():
            return False, "OPENROUTER_API_KEY not configured."
        try:
            models = await self.list_models()
            if models:
                return True, f"Connected ({len(models)} models discovered)."
            return True, "Connected (models endpoint reachable)."
        except Exception as exc:
            return False, f"Validation failed: {exc}"

    async def list_models(self) -> list[str]:
        client = self._build_client(timeout=20.0)
        try:
            resp = await client.models.list()
            models = sorted(
                {m.id for m in getattr(resp, "data", []) if getattr(m, "id", None)}
            )
            self._cached_models = models
            return models
        except Exception as exc:
            raise ProviderError(
                f"Failed to list OpenRouter models: {exc}",
                self.name,
                retryable=True,
            ) from exc
        finally:
            await client.close()

    @staticmethod
    def _convert_messages(
        messages: list[LLMMessage],
        system_prompt: str,
        tool_name_map: dict[str, str] | None = None,
    ) -> list[dict[str, Any]]:
        name_map = tool_name_map or {}
        payload: list[dict[str, Any]] = []
        if system_prompt:
            payload.append({"role": "system", "content": system_prompt})
        for msg in messages:
            if msg.role == "tool":
                payload.append(
                    {
                        "role": "tool",
                        "tool_call_id": msg.tool_call_id or "tool_0",
                        "content": msg.content or "",
                    }
                )
            elif msg.role == "assistant" and msg.tool_calls:
                payload.append(
                    {
                        "role": "assistant",
                        "content": msg.content or None,
                        "tool_calls": [
                            {
                                "id": tc.id,
                                "type": "function",
                                "function": {
                                    "name": name_map.get(tc.name, tc.name),
                                    "arguments": json.dumps(tc.arguments),
                                },
                            }
                            for tc in msg.tool_calls
                        ],
                    }
                )
            else:
                payload.append({"role": msg.role, "content": msg.content})
        return payload

    @staticmethod
    def _convert_tools(
        tools: list[ToolDefinition] | None,
        tool_name_map: dict[str, str] | None = None,
    ) -> list[dict[str, Any]] | None:
        if not tools:
            return None
        name_map = tool_name_map or {}
        return [
            {
                "type": "function",
                "function": {
                    "name": name_map.get(t.name, t.name),
                    "description": t.description,
                    "parameters": t.parameters_schema,
                },
            }
            for t in tools
        ]

    async def generate(
        self,
        messages: list[LLMMessage],
        model: str,
        system_prompt: str = "",
        tools: list[ToolDefinition] | None = None,
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float = 60.0,
    ) -> LLMResponse:
        client = self._build_client(timeout=timeout)
        to_wire, from_wire = build_provider_tool_name_maps(
            tools, messages, allow_dots=False, max_len=64
        )
        try:
            kwargs: dict[str, Any] = {
                "model": model,
                "messages": self._convert_messages(
                    messages, system_prompt, tool_name_map=to_wire
                ),
                "max_tokens": max_output_tokens,
                "temperature": temperature,
            }
            converted_tools = self._convert_tools(tools, tool_name_map=to_wire)
            if converted_tools:
                kwargs["tools"] = converted_tools
                kwargs["tool_choice"] = "auto"

            response = await client.chat.completions.create(**kwargs)
            choice = response.choices[0]
            message = choice.message
            tool_calls: list[ToolCall] = []
            for tc in getattr(message, "tool_calls", None) or []:
                raw_args = tc.function.arguments or "{}"
                try:
                    parsed_args = (
                        json.loads(raw_args)
                        if isinstance(raw_args, str)
                        else dict(raw_args)
                    )
                except json.JSONDecodeError:
                    parsed_args = {"_raw": raw_args}
                raw_name = tc.function.name
                tool_calls.append(
                    ToolCall(
                        id=tc.id or f"call_{uuid.uuid4().hex[:8]}",
                        name=from_wire.get(raw_name, raw_name),
                        arguments=parsed_args,
                    )
                )

            usage_obj = getattr(response, "usage", None)
            usage = TokenUsage(
                prompt_tokens=int(getattr(usage_obj, "prompt_tokens", 0) or 0),
                completion_tokens=int(getattr(usage_obj, "completion_tokens", 0) or 0),
                total_tokens=int(getattr(usage_obj, "total_tokens", 0) or 0),
            )
            return LLMResponse(
                content=message.content or "",
                provider=self.name,
                model=getattr(response, "model", model) or model,
                tool_calls=tool_calls,
                usage=usage,
                finish_reason=str(getattr(choice, "finish_reason", "stop") or "stop"),
            )
        except ProviderError:
            raise
        except Exception as exc:
            status_code = getattr(exc, "status_code", None)
            retryable = status_code in (408, 429, 500, 502, 503, 504) or "timeout" in str(exc).lower()
            raise ProviderError(
                f"OpenRouter request failed: {exc}",
                self.name,
                retryable=retryable,
                status_code=status_code,
            ) from exc
        finally:
            await client.close()

    async def stream_generate(
        self,
        messages: list[LLMMessage],
        model: str,
        system_prompt: str = "",
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float = 60.0,
    ) -> AsyncIterator[str]:
        client = self._build_client(timeout=timeout)
        try:
            stream = await client.chat.completions.create(
                model=model,
                messages=self._convert_messages(messages, system_prompt),
                max_tokens=max_output_tokens,
                temperature=temperature,
                stream=True,
            )
            async for chunk in stream:
                if chunk.choices and chunk.choices[0].delta.content:
                    yield chunk.choices[0].delta.content
        except Exception as exc:
            raise ProviderError(
                f"OpenRouter streaming failed: {exc}",
                self.name,
                retryable=True,
            ) from exc
        finally:
            await client.close()
