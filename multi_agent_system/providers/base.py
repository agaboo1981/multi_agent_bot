"""Unified data models and abstract base class for AI providers."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any


class ProviderError(Exception):
    """Raised when a model provider call fails."""

    def __init__(
        self,
        message: str,
        provider: str,
        retryable: bool = False,
        status_code: int | None = None,
    ) -> None:
        super().__init__(message)
        self.provider = provider
        self.retryable = retryable
        self.status_code = status_code


@dataclass
class ToolDefinition:
    """Provider-agnostic tool/function schema."""

    name: str
    description: str
    parameters_schema: dict[str, Any]


@dataclass
class ToolCall:
    """Normalized tool invocation emitted by an LLM."""

    id: str
    name: str
    arguments: dict[str, Any]


@dataclass
class LLMMessage:
    """Normalized chat message."""

    role: str  # system | user | assistant | tool
    content: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_call_id: str | None = None
    name: str | None = None


@dataclass
class TokenUsage:
    """Token accounting metadata."""

    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0

    def __add__(self, other: "TokenUsage") -> "TokenUsage":
        return TokenUsage(
            prompt_tokens=self.prompt_tokens + other.prompt_tokens,
            completion_tokens=self.completion_tokens + other.completion_tokens,
            total_tokens=self.total_tokens + other.total_tokens,
        )


@dataclass
class LLMResponse:
    """Normalized response returned by providers and ModelGateway."""

    content: str
    provider: str
    model: str
    tool_calls: list[ToolCall] = field(default_factory=list)
    usage: TokenUsage = field(default_factory=TokenUsage)
    fallback_used: bool = False
    fallback_notice: str | None = None
    finish_reason: str = "stop"
    raw_metadata: dict[str, Any] = field(default_factory=dict)


class BaseProvider(ABC):
    """Abstract interface implemented by OpenRouter, Gemini, and Caffeine."""

    name: str = "base"

    @abstractmethod
    def is_configured(self) -> bool:
        """Return True if credentials exist for this provider."""
        ...

    @abstractmethod
    async def validate_connection(self) -> tuple[bool, str]:
        """Validate live API connectivity and return (ok, human_message)."""
        ...

    @abstractmethod
    async def list_models(self) -> list[str]:
        """Discover or list available models for this provider."""
        ...

    @abstractmethod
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
        """Execute a single completion / tool-calling request."""
        ...

    async def stream_generate(
        self,
        messages: list[LLMMessage],
        model: str,
        system_prompt: str = "",
        max_output_tokens: int = 2048,
        temperature: float = 0.2,
        timeout: float = 60.0,
    ) -> AsyncIterator[str]:
        """Stream text chunks where supported; defaults to yielding full response."""
        resp = await self.generate(
            messages=messages,
            model=model,
            system_prompt=system_prompt,
            tools=None,
            max_output_tokens=max_output_tokens,
            temperature=temperature,
            timeout=timeout,
        )
        if resp.content:
            yield resp.content
