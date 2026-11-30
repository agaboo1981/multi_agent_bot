"""Unified ModelGateway with retries, budget enforcement, token logging, and explicit fallback."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from typing import Any

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import AgentModelConfig, SystemSettings
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import (
    BaseProvider,
    LLMMessage,
    LLMResponse,
    ProviderError,
    ToolDefinition,
)
from multi_agent_system.providers.caffeine import CaffeineProvider
from multi_agent_system.providers.gemini import GeminiProvider
from multi_agent_system.providers.openrouter import OpenRouterProvider

logger = logging.getLogger(__name__)


class BudgetExceededError(Exception):
    """Raised when a task exceeds its configured token budget."""


class ModelGateway:
    """Routes agent LLM requests across Gemini, OpenRouter, and Caffeine."""

    DEFAULT_FALLBACK_MODELS: dict[str, str] = {
        "gemini": "gemini-2.5-flash",
        "openrouter": "openrouter/free",
        "caffeine": "router",
    }

    def __init__(
        self,
        settings: SystemSettings,
        secrets: SecretManager,
        db: DatabaseManager,
        providers: dict[str, BaseProvider] | None = None,
    ) -> None:
        self.settings = settings
        self.secrets = secrets
        self.db = db
        self.providers: dict[str, BaseProvider] = providers or {
            "openrouter": OpenRouterProvider(
                api_key=secrets.get("OPENROUTER_API_KEY"),
                base_url=settings.openrouter_base_url,
            ),
            "gemini": GeminiProvider(
                api_key=secrets.get("GEMINI_API_KEY"),
            ),
            "caffeine": CaffeineProvider(
                auth_token=secrets.get("ANTHROPIC_AUTH_TOKEN"),
                base_url=settings.caffeine_base_url,
                default_model=settings.caffeine_default_model,
            ),
        }
        self._provider_status: dict[str, tuple[bool, str]] = {}
        self._sync_agent_settings_from_db()

    def _sync_agent_settings_from_db(self) -> None:
        """Load persisted per-agent provider/model overrides from SQLite, or seed them."""
        now = datetime.now(timezone.utc).isoformat()
        for agent_name, cfg in self.settings.agent_configs.items():
            row = self.db.fetchone(
                "SELECT * FROM agent_settings WHERE agent_name = ?",
                (agent_name.lower(),),
            )
            if row:
                cfg.provider = row["provider"]
                cfg.model = row["model"]
                cfg.max_output_tokens = int(row["max_output_tokens"])
                cfg.temperature = float(row["temperature"])
            else:
                self.db.execute(
                    """
                    INSERT INTO agent_settings (agent_name, provider, model, max_output_tokens, temperature, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        agent_name.lower(),
                        cfg.provider,
                        cfg.model,
                        cfg.max_output_tokens,
                        cfg.temperature,
                        now,
                    ),
                )

    def get_agent_config(self, agent_name: str) -> AgentModelConfig:
        key = agent_name.lower()
        if key not in self.settings.agent_configs:
            self.settings.agent_configs[key] = AgentModelConfig()
        return self.settings.agent_configs[key]

    def set_agent_model(
        self, agent_name: str, provider_name: str, model_name: str
    ) -> AgentModelConfig:
        """Persist a per-agent provider/model selection to both SQLite and YAML."""
        pname = provider_name.lower().strip()
        if pname not in self.providers:
            raise ValueError(
                f"Unknown provider '{provider_name}'. Available: {', '.join(self.providers)}"
            )
        cfg = self.get_agent_config(agent_name)
        cfg.provider = pname
        cfg.model = model_name.strip()
        now = datetime.now(timezone.utc).isoformat()
        self.db.execute(
            """
            INSERT INTO agent_settings (agent_name, provider, model, max_output_tokens, temperature, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(agent_name) DO UPDATE SET
                provider = excluded.provider,
                model = excluded.model,
                updated_at = excluded.updated_at;
            """,
            (
                agent_name.lower(),
                cfg.provider,
                cfg.model,
                cfg.max_output_tokens,
                cfg.temperature,
                now,
            ),
        )
        self.settings.save_runtime_config()
        return cfg

    async def validate_all_providers(self) -> dict[str, tuple[bool, str]]:
        """Run live connectivity/compatibility checks for all configured providers."""
        results: dict[str, tuple[bool, str]] = {}
        for name, prov in self.providers.items():
            if not prov.is_configured():
                results[name] = (False, "Not configured (API key missing).")
            else:
                results[name] = await prov.validate_connection()
        self._provider_status = results
        return results

    def get_provider_status(self) -> dict[str, tuple[bool, str]]:
        if not self._provider_status:
            return {
                name: (prov.is_configured(), "Configured (not yet probed)" if prov.is_configured() else "Missing credentials")
                for name, prov in self.providers.items()
            }
        return dict(self._provider_status)

    async def list_models(self, provider_name: str | None = None) -> dict[str, list[str]]:
        targets = (
            {provider_name.lower(): self.providers[provider_name.lower()]}
            if provider_name
            else self.providers
        )
        output: dict[str, list[str]] = {}
        for name, prov in targets.items():
            if not prov.is_configured():
                output[name] = []
                continue
            try:
                output[name] = await prov.list_models()
            except Exception as exc:
                logger.warning("Failed listing models for %s: %s", name, exc)
                output[name] = []
        return output

    def get_task_token_usage(self, task_id: str) -> int:
        row = self.db.fetchone(
            "SELECT COALESCE(SUM(total_tokens), 0) AS used FROM provider_usage_log WHERE task_id = ?",
            (task_id,),
        )
        return int(row["used"]) if row else 0

    def get_total_token_usage(self) -> dict[str, int]:
        rows = self.db.fetchall(
            """
            SELECT provider, COALESCE(SUM(total_tokens), 0) AS total_tokens
            FROM provider_usage_log
            GROUP BY provider
            """
        )
        return {r["provider"]: int(r["total_tokens"]) for r in rows}

    def _record_usage(
        self,
        task_id: str | None,
        agent_name: str,
        response: LLMResponse,
    ) -> None:
        self.db.execute(
            """
            INSERT INTO provider_usage_log (
                task_id, agent_name, provider, model,
                prompt_tokens, completion_tokens, total_tokens,
                fallback_used, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                task_id,
                agent_name.lower(),
                response.provider,
                response.model,
                response.usage.prompt_tokens,
                response.usage.completion_tokens,
                response.usage.total_tokens,
                1 if response.fallback_used else 0,
                datetime.now(timezone.utc).isoformat(),
            ),
        )

    async def _call_with_retries(
        self,
        provider: BaseProvider,
        messages: list[LLMMessage],
        model: str,
        system_prompt: str,
        tools: list[ToolDefinition] | None,
        max_output_tokens: int,
        temperature: float,
    ) -> LLMResponse:
        last_exc: Exception | None = None
        for attempt in range(self.settings.max_retries + 1):
            try:
                return await provider.generate(
                    messages=messages,
                    model=model,
                    system_prompt=system_prompt,
                    tools=tools,
                    max_output_tokens=max_output_tokens,
                    temperature=temperature,
                    timeout=self.settings.request_timeout_seconds,
                )
            except ProviderError as exc:
                last_exc = exc
                if not exc.retryable or attempt >= self.settings.max_retries:
                    raise
                backoff = min(4.0, 0.5 * (2**attempt))
                await asyncio.sleep(backoff)
        raise ProviderError(str(last_exc or "Unknown error"), provider.name)

    async def generate_for_agent(
        self,
        agent_name: str,
        messages: list[LLMMessage],
        system_prompt: str = "",
        tools: list[ToolDefinition] | None = None,
        task_id: str | None = None,
        budget_limit: int | None = None,
    ) -> LLMResponse:
        """Generate an LLM response for a specific agent with explicit fallback reporting."""
        if task_id:
            used = self.get_task_token_usage(task_id)
            cap = budget_limit or self.settings.default_task_token_budget
            if used >= cap:
                raise BudgetExceededError(
                    f"Task {task_id} reached its token budget ({used}/{cap} tokens)."
                )

        cfg = self.get_agent_config(agent_name)
        primary_name = cfg.provider
        primary_model = cfg.model

        # Build candidate chain: primary first, then configured fallback providers
        candidates: list[tuple[str, str]] = [(primary_name, primary_model)]
        for fb_name in self.settings.provider_fallback_order:
            if fb_name != primary_name and fb_name in self.providers:
                candidates.append(
                    (fb_name, self.DEFAULT_FALLBACK_MODELS.get(fb_name, "router"))
                )

        failure_reasons: list[str] = []
        for idx, (prov_name, model_name) in enumerate(candidates):
            provider = self.providers.get(prov_name)
            if provider is None or not provider.is_configured():
                reason = f"{prov_name} is not configured"
                failure_reasons.append(reason)
                continue

            try:
                response = await self._call_with_retries(
                    provider=provider,
                    messages=messages,
                    model=model_name,
                    system_prompt=system_prompt,
                    tools=tools,
                    max_output_tokens=cfg.max_output_tokens,
                    temperature=cfg.temperature,
                )
                if idx > 0:
                    response.fallback_used = True
                    response.fallback_notice = (
                        f"⚠️ Provider fallback activated for {agent_name.upper()}: "
                        f"primary '{primary_name}' ({primary_model}) failed ({failure_reasons[0]}). "
                        f"Switched to '{prov_name}' ({response.model})."
                    )
                    logger.warning(response.fallback_notice)

                self._record_usage(task_id, agent_name, response)
                return response
            except Exception as exc:
                safe_err = self.secrets.redact(str(exc))
                failure_reasons.append(f"{prov_name} ({model_name}): {safe_err}")
                logger.warning("Provider %s failed for %s: %s", prov_name, agent_name, safe_err)

        raise ProviderError(
            "All configured AI providers failed: " + " | ".join(failure_reasons),
            provider=primary_name,
        )
