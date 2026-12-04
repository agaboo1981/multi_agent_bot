"""Google Gemini provider using the official google-genai SDK with dynamic model discovery."""

from __future__ import annotations

import asyncio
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


class GeminiProvider(BaseProvider):
    """Google Gemini integration via google.genai SDK."""

    name = "gemini"

    def __init__(self, api_key: str | None) -> None:
        self._api_key = api_key
        self._discovered_models: list[str] = []

    def is_configured(self) -> bool:
        return bool(self._api_key)

    def _build_client(self) -> Any:
        if not self._api_key:
            raise ProviderError("GEMINI_API_KEY is not configured.", self.name)
        from google import genai

        return genai.Client(api_key=self._api_key)

    async def list_models(self) -> list[str]:
        """Discover available Gemini models supporting generateContent."""
        client = self._build_client()

        def _sync_list() -> list[str]:
            discovered: list[str] = []
            for m in client.models.list():
                name = getattr(m, "name", "") or ""
                actions = getattr(m, "supported_actions", None) or []
                if name.startswith("models/"):
                    short = name[len("models/") :]
                else:
                    short = name
                if "gemini" in short.lower() and (
                    not actions or "generateContent" in actions
                ):
                    discovered.append(short)
            return sorted(set(discovered))

        try:
            models = await asyncio.to_thread(_sync_list)
            self._discovered_models = models
            return models
        except Exception as exc:
            raise ProviderError(
                f"Failed to discover Gemini models: {exc}",
                self.name,
                retryable=True,
            ) from exc

    async def validate_connection(self) -> tuple[bool, str]:
        if not self.is_configured():
            return False, "GEMINI_API_KEY not configured."
        try:
            models = await self.list_models()
            if not models:
                return False, "No generateContent Gemini models returned by API."
            return True, f"Connected ({len(models)} models discovered; e.g. {models[0]})."
        except Exception as exc:
            return False, f"Validation failed: {exc}"

    async def resolve_model(self, requested_model: str) -> str:
        """Ensure requested model exists in discovered models or pick a verified fallback."""
        if not self._discovered_models:
            try:
                await self.list_models()
            except Exception:
                return requested_model
        if not self._discovered_models or requested_model in self._discovered_models:
            return requested_model
        # Prefer stable flash variants from discovered models
        for candidate in ("gemini-2.5-flash", "gemini-2.0-flash", "gemini-2.5-pro"):
            if candidate in self._discovered_models:
                return candidate
        return self._discovered_models[0]

    @staticmethod
    def _build_contents(
        messages: list[LLMMessage],
        tool_name_map: dict[str, str] | None = None,
    ) -> list[Any]:
        from google.genai import types

        name_map = tool_name_map or {}
        contents: list[Any] = []
        for msg in messages:
            if msg.role == "system":
                continue
            if msg.role == "tool":
                t_name = msg.name or "tool"
                contents.append(
                    types.Content(
                        role="user",
                        parts=[
                            types.Part.from_function_response(
                                name=name_map.get(t_name, t_name),
                                response={"result": msg.content},
                            )
                        ],
                    )
                )
            elif msg.role == "assistant":
                parts: list[Any] = []
                if msg.content:
                    parts.append(types.Part.from_text(text=msg.content))
                for tc in msg.tool_calls:
                    parts.append(
                        types.Part.from_function_call(
                            name=name_map.get(tc.name, tc.name),
                            args=tc.arguments,
                        )
                    )
                if parts:
                    contents.append(types.Content(role="model", parts=parts))
            else:
                contents.append(
                    types.Content(
                        role="user",
                        parts=[types.Part.from_text(text=msg.content)],
                    )
                )
        return contents

    @staticmethod
    def _build_tools(
        tools: list[ToolDefinition] | None,
        tool_name_map: dict[str, str] | None = None,
    ) -> list[Any] | None:
        if not tools:
            return None
        from google.genai import types

        name_map = tool_name_map or {}
        declarations = []
        for t in tools:
            declarations.append(
                types.FunctionDeclaration(
                    name=name_map.get(t.name, t.name),
                    description=t.description,
                    parameters_json_schema=t.parameters_schema,
                )
            )
        return [types.Tool(function_declarations=declarations)]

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
        from google.genai import types

        client = self._build_client()
        resolved_model = await self.resolve_model(model)
        to_wire, from_wire = build_provider_tool_name_maps(
            tools, messages, allow_dots=True, max_len=64
        )
        contents = self._build_contents(messages, tool_name_map=to_wire)
        tool_objs = self._build_tools(tools, tool_name_map=to_wire)

        config = types.GenerateContentConfig(
            system_instruction=system_prompt or None,
            max_output_tokens=max_output_tokens,
            temperature=temperature,
            tools=tool_objs,
        )

        def _sync_call() -> Any:
            return client.models.generate_content(
                model=resolved_model,
                contents=contents,
                config=config,
            )

        try:
            response = await asyncio.wait_for(
                asyncio.to_thread(_sync_call), timeout=timeout
            )
            text_parts: list[str] = []
            tool_calls: list[ToolCall] = []

            candidates = getattr(response, "candidates", None) or []
            if candidates and getattr(candidates[0], "content", None):
                for part in candidates[0].content.parts or []:
                    if getattr(part, "text", None):
                        text_parts.append(part.text)
                    fc = getattr(part, "function_call", None)
                    if fc is not None:
                        args = getattr(fc, "args", {}) or {}
                        if not isinstance(args, dict):
                            args = json.loads(json.dumps(args, default=str))
                        raw_name = fc.name
                        tool_calls.append(
                            ToolCall(
                                id=f"gemini_{uuid.uuid4().hex[:8]}",
                                name=from_wire.get(raw_name, raw_name),
                                arguments=dict(args),
                            )
                        )

            usage_meta = getattr(response, "usage_metadata", None)
            prompt_toks = int(getattr(usage_meta, "prompt_token_count", 0) or 0)
            comp_toks = int(getattr(usage_meta, "candidates_token_count", 0) or 0)
            total_toks = int(
                getattr(usage_meta, "total_token_count", prompt_toks + comp_toks) or 0
            )

            return LLMResponse(
                content="\n".join(text_parts).strip(),
                provider=self.name,
                model=resolved_model,
                tool_calls=tool_calls,
                usage=TokenUsage(
                    prompt_tokens=prompt_toks,
                    completion_tokens=comp_toks,
                    total_tokens=total_toks,
                ),
            )
        except asyncio.TimeoutError as exc:
            raise ProviderError(
                f"Gemini request timed out after {timeout}s.",
                self.name,
                retryable=True,
                status_code=408,
            ) from exc
        except ProviderError:
            raise
        except Exception as exc:
            msg = str(exc)
            retryable = any(
                code in msg.lower()
                for code in ("429", "503", "500", "resource_exhausted", "unavailable", "timeout")
            )
            raise ProviderError(
                f"Gemini request failed: {exc}",
                self.name,
                retryable=retryable,
            ) from exc
