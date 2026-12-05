"""Unified ModelGateway with retries, budget enforcement, token logging, and explicit fallback."""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timezone

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import AgentModelConfig, SystemSettings
from multi_agent_system.core.model_router import ModelProfile, ModelRouter
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import (
    BaseProvider,
    LLMMessage,
    LLMResponse,
    ProviderError,
    ToolDefinition,
)
from multi_agent_system.providers.caffeine import CaffeineProvider
from multi_agent_system.providers.cli_oauth_adapter import (
    ClaudeCodeCLIProvider,
    GeminiCLIProvider,
    OpenAICompatibleProvider,
)
from multi_agent_system.providers.gemini import GeminiProvider
from multi_agent_system.providers.openrouter import OpenRouterProvider
from multi_agent_system.providers.xai import XAIProvider

logger = logging.getLogger(__name__)


class BudgetExceededError(Exception):
    """Raised when a task exceeds its configured token budget."""


class ModelGateway:
    """Routes agent LLM requests across xAI, Gemini, OpenRouter, and Caffeine."""

    DEFAULT_FALLBACK_MODELS: dict[str, str] = {
        "gemini": "gemini-2.5-flash",
        "openrouter": "openrouter/free",
        "caffeine": "router",
        "xai": "grok-4.7",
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
        self.router = ModelRouter(db=db)
        if providers is not None:
            self.providers = providers
        else:
            self.providers = {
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
                "xai": XAIProvider(
                    api_key=secrets.get("XAI_API_KEY"),
                    base_url=settings.xai_base_url,
                    default_model=settings.xai_default_model,
                ),
            }
            for cli_prov in (ClaudeCodeCLIProvider(), GeminiCLIProvider()):
                if cli_prov.is_configured():
                    self.providers[cli_prov.name] = cli_prov
            self._load_approved_external_providers()
        self._provider_status: dict[str, tuple[bool, str]] = {}
        self._sync_agent_settings_from_db()

    def _load_approved_external_providers(self) -> None:
        """Instantiate any approved external OpenAI-compatible providers from provider_registry."""
        for prof in self.router.list_models(active_only=True):
            if prof.provider in self.providers or not prof.base_url:
                continue
            key_name = f"PROVIDER_{prof.provider.upper()}_API_KEY"
            api_key = self.secrets.get(key_name)
            if api_key or "localhost" in prof.base_url or "127.0.0.1" in prof.base_url:
                self.providers[prof.provider] = OpenAICompatibleProvider(
                    name=prof.provider,
                    base_url=prof.base_url,
                    api_key=api_key,
                    default_model=prof.model_id,
                )

    def register_external_provider(
        self,
        profile: ModelProfile,
        api_key: str | None = None,
    ) -> None:
        """Register a verified external provider into both router registry and live providers."""
        self.router.upsert_model(profile)
        if profile.base_url:
            self.providers[profile.provider] = OpenAICompatibleProvider(
                name=profile.provider,
                base_url=profile.base_url,
                api_key=api_key or self.secrets.get(f"PROVIDER_{profile.provider.upper()}_API_KEY"),
                default_model=profile.model_id,
            )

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
        timeout = (
            max(
                self.settings.request_timeout_seconds,
                self.settings.xai_request_timeout_seconds,
            )
            if provider.name == "xai"
            else self.settings.request_timeout_seconds
        )
        for attempt in range(self.settings.max_retries + 1):
            try:
                return await provider.generate(
                    messages=messages,
                    model=model,
                    system_prompt=system_prompt,
                    tools=tools,
                    max_output_tokens=max_output_tokens,
                    temperature=temperature,
                    timeout=timeout,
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
        bypass_budget: bool = False,
        max_cost_tier: int | None = None,
        allowed_providers: frozenset[str] | set[str] | None = None,
    ) -> LLMResponse:
        """Generate an LLM response for a specific agent with explicit fallback reporting."""
        if task_id and not bypass_budget:
            used = self.get_task_token_usage(task_id)
            cap = budget_limit or self.settings.default_task_token_budget
            if used >= cap:
                raise BudgetExceededError(
                    f"Task {task_id} reached its token budget ({used}/{cap} tokens)."
                )

        cfg = self.get_agent_config(agent_name)
        configured_set = {
            name for name, prov in self.providers.items() if prov.is_configured()
        }

        allowed_lower = (
            {p.lower() for p in allowed_providers}
            if allowed_providers
            else None
        )
        registry_models = self.router.list_models(active_only=False)
        now = time.time()
        cooling_down = {
            (prof.provider.lower(), prof.model_id)
            for prof in registry_models
            if prof.cooldown_until > now
        }
        cost_tier_by_model: dict[tuple[str, str], int] = (
            {
                (prof.provider.lower(), prof.model_id): prof.cost_tier
                for prof in registry_models
            }
            if max_cost_tier is not None
            else {}
        )

        def _is_policy_allowed(prov_name: str, model_name: str) -> bool:
            pname_lower = prov_name.lower()
            if allowed_lower is not None and pname_lower not in allowed_lower:
                return False
            if max_cost_tier is not None:
                tier = cost_tier_by_model.get((pname_lower, model_name))
                if tier is None or tier > max_cost_tier:
                    return False
            return True

        # Check if explicit override exists or intelligent auto-routing should pick candidates
        classification = self.router.classify_request(
            messages=messages, system_prompt=system_prompt, tools=tools
        )
        candidates: list[tuple[str, str, int]] = []  # (provider, model, context_window)

        explicit_override = (
            cfg.provider != "auto"
            and cfg.model != "auto"
            and not self.settings.auto_routing_enabled
        )
        if explicit_override:
            primary_cooling = (cfg.provider.lower(), cfg.model) in cooling_down
            if (
                cfg.provider in configured_set
                and not primary_cooling
                and _is_policy_allowed(cfg.provider, cfg.model)
            ):
                candidates.append((cfg.provider, cfg.model, 128000))
            # Healthy fallbacks first, then cooled-down providers as a last resort.
            for allow_cooling in (False, True):
                for fb_name in self.settings.provider_fallback_order:
                    fb_mod = self.DEFAULT_FALLBACK_MODELS.get(fb_name, "router")
                    is_cooling = (fb_name.lower(), fb_mod) in cooling_down
                    if (
                        fb_name != cfg.provider
                        and fb_name in configured_set
                        and is_cooling == allow_cooling
                        and _is_policy_allowed(fb_name, fb_mod)
                    ):
                        candidates.append((fb_name, fb_mod, 128000))
            if (
                cfg.provider in configured_set
                and primary_cooling
                and _is_policy_allowed(cfg.provider, cfg.model)
            ):
                candidates.append((cfg.provider, cfg.model, 128000))
        else:
            pref_prov = None if cfg.provider == "auto" else cfg.provider
            pref_mod = None if cfg.model == "auto" else cfg.model
            ranked = self.router.select_candidates(
                classification=classification,
                configured_providers=configured_set,
                preferred_provider=pref_prov,
                preferred_model=pref_mod,
                max_cost_tier=max_cost_tier,
                allowed_providers=allowed_providers,
            )
            for prof in ranked:
                candidates.append((prof.provider, prof.model_id, prof.context_window))

            # Guarantee explicit/fallback configured providers remain reachable even if not in registry
            if (
                pref_prov
                and pref_mod
                and pref_prov in configured_set
                and (pref_prov, pref_mod) not in [(p, m) for p, m, _ in candidates]
                and _is_policy_allowed(pref_prov, pref_mod)
            ):
                candidates.append((pref_prov, pref_mod, 128000))
            for fb_name in self.settings.provider_fallback_order:
                fb_mod = self.DEFAULT_FALLBACK_MODELS.get(fb_name, "router")
                if (
                    fb_name in configured_set
                    and (fb_name, fb_mod) not in [(p, m) for p, m, _ in candidates]
                    and _is_policy_allowed(fb_name, fb_mod)
                ):
                    candidates.append((fb_name, fb_mod, 128000))

        primary_name = candidates[0][0] if candidates else cfg.provider
        primary_model = candidates[0][1] if candidates else cfg.model

        if not candidates:
            raise ProviderError(
                "All configured AI providers failed: no candidate matched model policy.",
                provider=primary_name,
            )

        failure_reasons: list[str] = []
        for idx, (prov_name, model_name, ctx_win) in enumerate(candidates):
            provider = self.providers.get(prov_name)
            if provider is None or not provider.is_configured():
                # Missing credentials are not a provider failure: skip silently so an
                # unconfigured default (e.g. xAI without XAI_API_KEY) does not trigger
                # fallback notices or warning spam.
                continue

            max_out = min(cfg.max_output_tokens, max(512, classification.recommended_max_output))
            trimmed_msgs = self.router.trim_messages_to_context(
                messages=messages,
                system_prompt=system_prompt,
                context_window=ctx_win,
                max_output_tokens=max_out,
            )
            t0 = time.monotonic()
            try:
                response = await self._call_with_retries(
                    provider=provider,
                    messages=trimmed_msgs,
                    model=model_name,
                    system_prompt=system_prompt,
                    tools=tools,
                    max_output_tokens=max_out,
                    temperature=cfg.temperature,
                )
                elapsed_ms = (time.monotonic() - t0) * 1000.0
                self.router.record_success(prov_name, model_name, elapsed_ms)

                if idx > 0 and failure_reasons:
                    response.fallback_used = True
                    response.fallback_notice = (
                        f"Model fallback activated for {agent_name}: "
                        f"'{primary_name}:{primary_model}' failed ({failure_reasons[0]}). "
                        f"Switched to '{prov_name}:{response.model}'."
                    )
                    logger.warning(response.fallback_notice)

                self._record_usage(task_id, agent_name, response)
                return response
            except Exception as exc:
                safe_err = self.secrets.redact(str(exc))
                # Cool down failed/rate-limited/context-overflow model so router selects another immediately
                cooldown = 300.0 if any(x in safe_err.lower() for x in ("429", "rate", "context", "quota")) else 90.0
                self.router.mark_cooldown(prov_name, model_name, seconds=cooldown, reason=safe_err)
                failure_reasons.append(f"{prov_name} ({model_name}): {safe_err}")
                logger.warning("Provider %s (%s) failed for %s: %s", prov_name, model_name, agent_name, safe_err)

        if not failure_reasons:
            failure_reasons.append("no configured provider was available")
        raise ProviderError(
            "All configured AI providers failed: " + " | ".join(failure_reasons),
            provider=primary_name,
        )
