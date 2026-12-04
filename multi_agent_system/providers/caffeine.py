"""Caffeine inference provider using the official Anthropic Python SDK."""

from __future__ import annotations

import inspect
import json
import uuid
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


class CaffeineProvider(BaseProvider):
    """Caffeine Anthropic-compatible Messages API provider."""

    name = "caffeine"

    def __init__(
        self,
        auth_token: str | None,
        base_url: str = "https://inference.caffeine.ai",
        default_model: str = "router",
    ) -> None:
        self._auth_token = auth_token
        self._base_url = base_url.rstrip("/")
        self._default_model = default_model

    def is_configured(self) -> bool:
        return bool(self._auth_token)

    def _build_client(self, timeout: float = 60.0) -> Any:
        if not self._auth_token:
            raise ProviderError("ANTHROPIC_AUTH_TOKEN is not configured.", self.name)
        from anthropic import AsyncAnthropic

        return AsyncAnthropic(
            base_url=self._base_url,
            auth_token=self._auth_token,
            timeout=timeout,
        )

    async def list_models(self) -> list[str]:
        return [self._default_model]

    async def validate_connection(self) -> tuple[bool, str]:
        """Verify actual compatibility against https://inference.caffeine.ai/v1/messages."""
        if not self.is_configured():
            return False, "ANTHROPIC_AUTH_TOKEN not configured."
        try:
            resp = await self.generate(
                messages=[LLMMessage(role="user", content="Reply with OK.")],
                model=self._default_model,
                max_output_tokens=8,
                temperature=0.0,
                timeout=20.0,
            )
            return True, f"Connected (model={resp.model}, tokens={resp.usage.total_tokens})."
        except Exception as exc:
            return False, f"Compatibility/Auth check failed: {exc}"

    @staticmethod
    def _convert_messages(
        messages: list[LLMMessage],
        tool_name_map: dict[str, str] | None = None,
    ) -> list[dict[str, Any]]:
        name_map = tool_name_map or {}
        converted: list[dict[str, Any]] = []
        for msg in messages:
            if msg.role == "system":
                continue
            if msg.role == "tool":
                converted.append(
                    {
                        "role": "user",
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": msg.tool_call_id or "tool_0",
                                "content": msg.content or "",
                            }
                        ],
                    }
                )
            elif msg.role == "assistant" and msg.tool_calls:
                blocks: list[dict[str, Any]] = []
                if msg.content:
                    blocks.append({"type": "text", "text": msg.content})
                for tc in msg.tool_calls:
                    blocks.append(
                        {
                            "type": "tool_use",
                            "id": tc.id,
                            "name": name_map.get(tc.name, tc.name),
                            "input": tc.arguments,
                        }
                    )
                converted.append({"role": "assistant", "content": blocks})
            else:
                converted.append({"role": msg.role, "content": msg.content or " "})
        return converted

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
                "name": name_map.get(t.name, t.name),
                "description": t.description,
                "input_schema": t.parameters_schema,
            }
            for t in tools
        ]

    async def generate(
        self,
        messages: list[LLMMessage],
        model: str = "router",
        system_prompt: str = "",
        tools: list[ToolDefinition] | None = None,
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float = 60.0,
    ) -> LLMResponse:
        client = self._build_client(timeout=timeout)
        target_model = model or self._default_model
        to_wire, from_wire = build_provider_tool_name_maps(
            tools, messages, allow_dots=False, max_len=64
        )
        try:
            kwargs: dict[str, Any] = {
                "model": target_model,
                "messages": self._convert_messages(messages, tool_name_map=to_wire),
                "max_tokens": max_output_tokens,
            }
            if "temperature" in inspect.signature(client.messages.create).parameters:
                kwargs["temperature"] = temperature
            if system_prompt:
                kwargs["system"] = system_prompt
            converted_tools = self._convert_tools(tools, tool_name_map=to_wire)
            if converted_tools:
                kwargs["tools"] = converted_tools

            response = await client.messages.create(**kwargs)
            text_parts: list[str] = []
            tool_calls: list[ToolCall] = []

            for block in getattr(response, "content", []) or []:
                btype = getattr(block, "type", None)
                if btype == "text":
                    text_parts.append(getattr(block, "text", ""))
                elif btype == "tool_use":
                    raw_input = getattr(block, "input", {}) or {}
                    if isinstance(raw_input, str):
                        try:
                            raw_input = json.loads(raw_input)
                        except json.JSONDecodeError:
                            raw_input = {"_raw": raw_input}
                    raw_name = getattr(block, "name", "")
                    tool_calls.append(
                        ToolCall(
                            id=getattr(block, "id", None) or f"caf_{uuid.uuid4().hex[:8]}",
                            name=from_wire.get(raw_name, raw_name),
                            arguments=dict(raw_input),
                        )
                    )

            usage_obj = getattr(response, "usage", None)
            in_toks = int(getattr(usage_obj, "input_tokens", 0) or 0)
            out_toks = int(getattr(usage_obj, "output_tokens", 0) or 0)
            return LLMResponse(
                content="\n".join(text_parts).strip(),
                provider=self.name,
                model=getattr(response, "model", target_model) or target_model,
                tool_calls=tool_calls,
                usage=TokenUsage(
                    prompt_tokens=in_toks,
                    completion_tokens=out_toks,
                    total_tokens=in_toks + out_toks,
                ),
                finish_reason=str(getattr(response, "stop_reason", "end_turn") or "stop"),
            )
        except ProviderError:
            raise
        except Exception as exc:
            status_code = getattr(exc, "status_code", None)
            retryable = status_code in (408, 429, 500, 502, 503, 504) or "timeout" in str(exc).lower()
            raise ProviderError(
                f"Caffeine request failed: {exc}",
                self.name,
                retryable=retryable,
                status_code=status_code,
            ) from exc
        finally:
            await client.close()
