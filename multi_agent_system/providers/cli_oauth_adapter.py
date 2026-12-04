"""Official CLI / Subscription-authenticated & generic OpenAI-compatible provider adapters.

Strictly uses officially supported CLI interfaces (`claude -p`, `gemini`) or
standard OpenAI-compatible APIs. Never scrapes browser cookies, impersonates
interactive clients, or bypasses provider terms of service.
"""

from __future__ import annotations

import asyncio
import json
import shutil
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
)


def _format_prompt(messages: list[LLMMessage], system_prompt: str) -> str:
    parts: list[str] = []
    if system_prompt:
        parts.append(f"[SYSTEM]\n{system_prompt}\n")
    for m in messages:
        parts.append(f"[{m.role.upper()}]\n{m.content}")
    return "\n\n".join(parts)


class ClaudeCodeCLIProvider(BaseProvider):
    """Official Claude Code CLI adapter (`claude -p ... --output-format json`)."""

    name = "claude_cli"

    def __init__(self) -> None:
        self.binary = shutil.which("claude")
        self.supports_tools = False
        self.execution_limitations = (
            "Requires local `claude` CLI installed and signed in via `claude login`. "
            "Does not support custom JSON tool schemas from Python; plain text/JSON output only, "
            "and subject to Anthropic subscription usage limits."
        )

    def is_configured(self) -> bool:
        return bool(self.binary)

    async def list_models(self) -> list[str]:
        return ["claude-cli-default"] if self.is_configured() else []

    async def validate_connection(self) -> tuple[bool, str]:
        if not self.binary:
            return False, "Official `claude` CLI binary not installed in this runtime."
        try:
            proc = await asyncio.create_subprocess_exec(
                self.binary,
                "--version",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=10.0)
            if proc.returncode == 0:
                return True, f"Claude CLI detected ({out.decode(errors='replace').strip()})."
            return False, "Claude CLI returned non-zero status."
        except Exception as exc:
            return False, f"Claude CLI check failed: {exc}"

    async def generate(
        self,
        messages: list[LLMMessage],
        model: str = "claude-cli-default",
        system_prompt: str = "",
        tools: list[ToolDefinition] | None = None,
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float = 60.0,
    ) -> LLMResponse:
        if not self.binary:
            raise ProviderError("Official `claude` CLI is not installed.", self.name)
        prompt = _format_prompt(messages, system_prompt)
        proc = await asyncio.create_subprocess_exec(
            self.binary,
            "-p",
            prompt,
            "--output-format",
            "json",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out_b, err_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError as exc:
            proc.kill()
            await proc.wait()
            raise ProviderError("Claude CLI timed out.", self.name, retryable=True) from exc

        if proc.returncode != 0:
            raise ProviderError(
                f"Claude CLI failed: {err_b.decode(errors='replace').strip()}",
                self.name,
            )
        raw_out = out_b.decode("utf-8", errors="replace").strip()
        text = raw_out
        try:
            parsed = json.loads(raw_out)
            if isinstance(parsed, dict):
                text = str(parsed.get("result") or parsed.get("content") or raw_out)
        except json.JSONDecodeError:
            pass
        return LLMResponse(
            content=text,
            provider=self.name,
            model=model or "claude-cli-default",
            usage=TokenUsage(),
        )


class GeminiCLIProvider(BaseProvider):
    """Official Gemini CLI adapter (`gemini -p ...`) when installed and OAuth-authenticated."""

    name = "gemini_cli"

    def __init__(self) -> None:
        self.binary = shutil.which("gemini")
        self.execution_limitations = (
            "Requires `@google/gemini-cli` installed and signed in via Google OAuth (`gemini`). "
            "No custom Python function-calling bridge; best for text/code synthesis."
        )

    def is_configured(self) -> bool:
        return bool(self.binary)

    async def list_models(self) -> list[str]:
        return ["gemini-cli-default"] if self.is_configured() else []

    async def validate_connection(self) -> tuple[bool, str]:
        if not self.binary:
            return False, "Official `gemini` CLI binary not installed in this runtime."
        try:
            proc = await asyncio.create_subprocess_exec(
                self.binary,
                "--version",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=10.0)
            if proc.returncode == 0:
                return True, f"Gemini CLI detected ({out.decode(errors='replace').strip()})."
            return False, "Gemini CLI returned non-zero status."
        except Exception as exc:
            return False, f"Gemini CLI check failed: {exc}"

    async def generate(
        self,
        messages: list[LLMMessage],
        model: str = "gemini-cli-default",
        system_prompt: str = "",
        tools: list[ToolDefinition] | None = None,
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float = 60.0,
    ) -> LLMResponse:
        if not self.binary:
            raise ProviderError("Official `gemini` CLI is not installed.", self.name)
        prompt = _format_prompt(messages, system_prompt)
        proc = await asyncio.create_subprocess_exec(
            self.binary,
            "-p",
            prompt,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out_b, err_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError as exc:
            proc.kill()
            await proc.wait()
            raise ProviderError("Gemini CLI timed out.", self.name, retryable=True) from exc

        if proc.returncode != 0:
            raise ProviderError(
                f"Gemini CLI failed: {err_b.decode(errors='replace').strip()}",
                self.name,
            )
        return LLMResponse(
            content=out_b.decode("utf-8", errors="replace").strip(),
            provider=self.name,
            model=model or "gemini-cli-default",
            usage=TokenUsage(),
        )


class OpenAICompatibleProvider(BaseProvider):
    """Generic adapter for dynamically discovered OpenAI-compatible inference providers or Ollama."""

    def __init__(
        self,
        name: str,
        base_url: str,
        api_key: str | None = None,
        default_model: str = "default",
    ) -> None:
        self.name = name
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key or "not-required"
        self._has_real_key = bool(api_key) or "localhost" in base_url or "127.0.0.1" in base_url
        self._default_model = default_model

    def is_configured(self) -> bool:
        return self._has_real_key and bool(self._base_url)

    def _build_client(self, timeout: float = 60.0) -> Any:
        from openai import AsyncOpenAI

        return AsyncOpenAI(
            api_key=self._api_key,
            base_url=self._base_url,
            timeout=timeout,
        )

    async def list_models(self) -> list[str]:
        client = self._build_client(timeout=20.0)
        try:
            resp = await client.models.list()
            return sorted({m.id for m in getattr(resp, "data", []) if getattr(m, "id", None)})
        except Exception:
            return [self._default_model]
        finally:
            await client.close()

    async def validate_connection(self) -> tuple[bool, str]:
        if not self.is_configured():
            return False, f"Credentials not configured for {self.name}."
        try:
            resp = await self.generate(
                messages=[LLMMessage(role="user", content="Reply OK.")],
                model=self._default_model,
                max_output_tokens=12,
                temperature=0.0,
                timeout=20.0,
            )
            return True, f"Connected (model={resp.model})."
        except Exception as exc:
            return False, f"Validation failed: {exc}"

    async def generate(
        self,
        messages: list[LLMMessage],
        model: str = "",
        system_prompt: str = "",
        tools: list[ToolDefinition] | None = None,
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float = 60.0,
    ) -> LLMResponse:
        from multi_agent_system.providers.base import build_provider_tool_name_maps
        from multi_agent_system.providers.openrouter import OpenRouterProvider

        client = self._build_client(timeout=timeout)
        target_model = model or self._default_model
        to_wire, from_wire = build_provider_tool_name_maps(
            tools, messages, allow_dots=False, max_len=64
        )
        try:
            kwargs: dict[str, Any] = {
                "model": target_model,
                "messages": OpenRouterProvider._convert_messages(
                    messages, system_prompt, tool_name_map=to_wire
                ),
                "max_tokens": max_output_tokens,
                "temperature": temperature,
            }
            conv_tools = OpenRouterProvider._convert_tools(tools, tool_name_map=to_wire)
            if conv_tools:
                kwargs["tools"] = conv_tools
                kwargs["tool_choice"] = "auto"

            response = await client.chat.completions.create(**kwargs)
            choice = response.choices[0]
            msg = choice.message
            tool_calls: list[ToolCall] = []
            for tc in getattr(msg, "tool_calls", None) or []:
                raw_args = tc.function.arguments or "{}"
                try:
                    parsed_args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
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
            return LLMResponse(
                content=msg.content or "",
                provider=self.name,
                model=getattr(response, "model", target_model) or target_model,
                tool_calls=tool_calls,
                usage=TokenUsage(
                    prompt_tokens=int(getattr(usage_obj, "prompt_tokens", 0) or 0),
                    completion_tokens=int(getattr(usage_obj, "completion_tokens", 0) or 0),
                    total_tokens=int(getattr(usage_obj, "total_tokens", 0) or 0),
                ),
            )
        except Exception as exc:
            status_code = getattr(exc, "status_code", None)
            retryable = status_code in (408, 429, 500, 502, 503, 504) or "timeout" in str(exc).lower()
            raise ProviderError(
                f"{self.name} request failed: {exc}",
                self.name,
                retryable=retryable,
                status_code=status_code,
            ) from exc
        finally:
            await client.close()


def inspect_official_cli_capabilities() -> dict[str, Any]:
    """Report availability and documented constraints of official CLI account adapters."""
    claude = ClaudeCodeCLIProvider()
    gemini = GeminiCLIProvider()
    return {
        "claude_cli": {
            "installed": claude.is_configured(),
            "auth_method": "Official `claude login` subscription auth",
            "supports_tools": False,
            "limitations": claude.execution_limitations,
        },
        "gemini_cli": {
            "installed": gemini.is_configured(),
            "auth_method": "Official Google OAuth (`gemini` CLI)",
            "supports_tools": False,
            "limitations": gemini.execution_limitations,
        },
    }
