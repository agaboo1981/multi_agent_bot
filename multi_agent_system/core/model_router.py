"""Intelligent deterministic Automatic Model Router & SQLite Provider Registry."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone

from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import LLMMessage, ToolDefinition


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def estimate_tokens(text: str) -> int:
    """Fast heuristic token estimator (~4 chars per token)."""
    return max(1, len(text or "") // 4)


@dataclass
class ModelProfile:
    """Registered model metadata used for capability/cost/context routing."""

    registry_id: str
    provider: str
    model_id: str
    base_url: str | None = None
    auth_type: str = "api_key"
    is_free: bool = True
    supports_tools: bool = True
    context_window: int = 32768
    max_output_tokens: int = 4096
    cost_tier: int = 1  # 0 = free, 1 = low cost, 2 = medium, 3 = premium
    avg_latency_ms: float = 800.0
    reliability_score: float = 1.0
    capabilities: list[str] = field(
        default_factory=lambda: ["general", "coding", "reasoning", "research"]
    )
    restrictions: str = ""
    status: str = "active"  # active | disabled
    cooldown_until: float = 0.0
    last_verified_at: str = ""


@dataclass
class RequestClassification:
    """Deterministic analysis of an incoming LLM request."""

    task_type: str  # simple_chat | coding | architecture_reasoning | research | document_analysis | financial_analysis
    estimated_input_tokens: int
    requires_tools: bool
    requires_large_context: bool
    recommended_max_output: int


DEFAULT_SEED_MODELS: list[ModelProfile] = [
    ModelProfile(
        registry_id="caffeine:router",
        provider="caffeine",
        model_id="router",
        base_url="https://inference.caffeine.ai",
        auth_type="api_key",
        is_free=True,
        supports_tools=True,
        context_window=128000,
        max_output_tokens=4096,
        cost_tier=0,
        capabilities=["general", "coding", "architecture_reasoning", "research", "document_analysis", "financial_analysis"],
        restrictions="Caffeine router endpoint",
    ),
    ModelProfile(
        registry_id="openrouter:openrouter/free",
        provider="openrouter",
        model_id="openrouter/free",
        base_url="https://openrouter.ai/api/v1",
        auth_type="api_key",
        is_free=True,
        supports_tools=True,
        context_window=32768,
        max_output_tokens=2048,
        cost_tier=0,
        capabilities=["general", "simple_chat", "research"],
        restrictions="Auto-selects an available free OpenRouter model; variable context window",
    ),
    ModelProfile(
        registry_id="gemini:gemini-2.5-flash",
        provider="gemini",
        model_id="gemini-2.5-flash",
        auth_type="api_key",
        is_free=True,
        supports_tools=True,
        context_window=1000000,
        max_output_tokens=8192,
        cost_tier=1,
        capabilities=["general", "coding", "research", "document_analysis", "simple_chat"],
        restrictions="Google AI Studio free-tier RPM limits",
    ),
    ModelProfile(
        registry_id="gemini:gemini-2.5-pro",
        provider="gemini",
        model_id="gemini-2.5-pro",
        auth_type="api_key",
        is_free=False,
        supports_tools=True,
        context_window=1000000,
        max_output_tokens=8192,
        cost_tier=2,
        capabilities=["coding", "architecture_reasoning", "document_analysis", "financial_analysis"],
    ),
    ModelProfile(
        registry_id="xai:grok-4.7",
        provider="xai",
        model_id="grok-4.7",
        base_url="https://api.x.ai/v1",
        auth_type="api_key",
        is_free=False,
        supports_tools=True,
        context_window=500000,
        max_output_tokens=4096,
        cost_tier=2,
        capabilities=["general", "coding", "architecture_reasoning", "research", "document_analysis"],
        restrictions="Paid xAI API (per-token pricing); requires XAI_API_KEY",
    ),
    ModelProfile(
        registry_id="claude_cli:claude-cli-default",
        provider="claude_cli",
        model_id="claude-cli-default",
        auth_type="cli_subscription",
        is_free=False,
        supports_tools=False,
        context_window=200000,
        max_output_tokens=4096,
        cost_tier=1,
        capabilities=["coding", "architecture_reasoning", "document_analysis"],
        restrictions="No Python tool-calling bridge; plain text/JSON synthesis only",
    ),
    ModelProfile(
        registry_id="gemini_cli:gemini-cli-default",
        provider="gemini_cli",
        model_id="gemini-cli-default",
        auth_type="oauth_cli",
        is_free=True,
        supports_tools=False,
        context_window=1000000,
        max_output_tokens=4096,
        cost_tier=1,
        capabilities=["general", "coding", "research"],
        restrictions="No Python tool-calling bridge",
    ),
]


class ModelRouter:
    """Classifies requests and picks the cheapest capable operational model with smart fallback."""

    def __init__(self, db: DatabaseManager) -> None:
        self.db = db
        self._seed_defaults()

    def _seed_defaults(self) -> None:
        existing = self.db.fetchall("SELECT registry_id FROM provider_registry")
        existing_ids = {r["registry_id"] for r in existing}
        for prof in DEFAULT_SEED_MODELS:
            if prof.registry_id not in existing_ids:
                self.upsert_model(prof)

    def upsert_model(self, prof: ModelProfile) -> None:
        self.db.execute(
            """
            INSERT INTO provider_registry (
                registry_id, provider, model_id, base_url, auth_type, is_free,
                supports_tools, context_window, max_output_tokens, cost_tier,
                avg_latency_ms, reliability_score, capabilities_json, restrictions,
                status, cooldown_until, last_verified_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(registry_id) DO UPDATE SET
                base_url = excluded.base_url,
                is_free = excluded.is_free,
                supports_tools = excluded.supports_tools,
                context_window = excluded.context_window,
                max_output_tokens = excluded.max_output_tokens,
                cost_tier = excluded.cost_tier,
                capabilities_json = excluded.capabilities_json,
                restrictions = excluded.restrictions,
                status = excluded.status,
                last_verified_at = excluded.last_verified_at;
            """,
            (
                prof.registry_id,
                prof.provider,
                prof.model_id,
                prof.base_url,
                prof.auth_type,
                1 if prof.is_free else 0,
                1 if prof.supports_tools else 0,
                int(prof.context_window),
                int(prof.max_output_tokens),
                int(prof.cost_tier),
                float(prof.avg_latency_ms),
                float(prof.reliability_score),
                json.dumps(prof.capabilities),
                prof.restrictions,
                prof.status,
                float(prof.cooldown_until),
                prof.last_verified_at or _now_iso(),
            ),
        )

    def list_models(self, active_only: bool = True) -> list[ModelProfile]:
        sql = (
            "SELECT * FROM provider_registry WHERE status = 'active' ORDER BY cost_tier ASC, context_window DESC"
            if active_only
            else "SELECT * FROM provider_registry ORDER BY cost_tier ASC, context_window DESC"
        )
        rows = self.db.fetchall(sql)
        return [
            ModelProfile(
                registry_id=r["registry_id"],
                provider=r["provider"],
                model_id=r["model_id"],
                base_url=r["base_url"],
                auth_type=r["auth_type"],
                is_free=bool(r["is_free"]),
                supports_tools=bool(r["supports_tools"]),
                context_window=int(r["context_window"]),
                max_output_tokens=int(r["max_output_tokens"]),
                cost_tier=int(r["cost_tier"]),
                avg_latency_ms=float(r["avg_latency_ms"]),
                reliability_score=float(r["reliability_score"]),
                capabilities=json.loads(r["capabilities_json"] or "[]"),
                restrictions=r["restrictions"],
                status=r["status"],
                cooldown_until=float(r["cooldown_until"]),
                last_verified_at=r["last_verified_at"] or "",
            )
            for r in rows
        ]

    def mark_cooldown(
        self, provider: str, model_id: str, seconds: float = 120.0, reason: str = ""
    ) -> None:
        reg_id = f"{provider}:{model_id}"
        until = time.time() + seconds
        self.db.execute(
            """
            UPDATE provider_registry
            SET cooldown_until = ?, reliability_score = MAX(0.1, reliability_score - 0.15),
                restrictions = CASE WHEN ? != '' THEN ? ELSE restrictions END
            WHERE registry_id = ?
            """,
            (until, reason, reason[:200], reg_id),
        )

    def record_success(self, provider: str, model_id: str, latency_ms: float) -> None:
        reg_id = f"{provider}:{model_id}"
        self.db.execute(
            """
            UPDATE provider_registry
            SET avg_latency_ms = CASE WHEN avg_latency_ms <= 0 THEN ? ELSE (avg_latency_ms * 0.7 + ? * 0.3) END,
                reliability_score = MIN(1.0, reliability_score + 0.05),
                cooldown_until = 0.0,
                last_verified_at = ?
            WHERE registry_id = ?
            """,
            (latency_ms, latency_ms, _now_iso(), reg_id),
        )

    @staticmethod
    def classify_request(
        messages: list[LLMMessage],
        system_prompt: str = "",
        tools: list[ToolDefinition] | None = None,
    ) -> RequestClassification:
        """Analyze complexity, domain, context needs, and tool requirements without an LLM call."""
        total_text = system_prompt + "\n" + "\n".join(m.content or "" for m in messages)
        est_tokens = estimate_tokens(total_text)
        last_user = ""
        for m in reversed(messages):
            if m.role == "user":
                last_user = (m.content or "").lower()
                break

        requires_tools = bool(tools)
        requires_large_context = est_tokens > 10000

        if requires_large_context or any(w in last_user for w in ("analyze document", "summarize file", "full report", "contract", "pdf")):
            task_type = "document_analysis"
            rec_out = 3072
        elif any(w in last_user for w in ("architect", "system design", "security audit", "critique", "meeting", "trade-off")):
            task_type = "architecture_reasoning"
            rec_out = 3072
        elif any(w in last_user for w in ("code", "python", "debug", "bug", "pytest", "api", "sql", "function", "implement")):
            task_type = "coding"
            rec_out = 3072
        elif any(w in last_user for w in ("financial", "revenue", "pricing", "naira", "ngn", "unit economics", "budget")):
            task_type = "financial_analysis"
            rec_out = 2560
        elif any(w in last_user for w in ("research", "competitor", "market", "search", "cbn", "sec", "regulation", "verify")):
            task_type = "research"
            rec_out = 2560
        elif est_tokens < 1500 and not requires_tools and len(last_user.split()) <= 20:
            task_type = "simple_chat"
            rec_out = 1024
        else:
            task_type = "general"
            rec_out = 2048

        return RequestClassification(
            task_type=task_type,
            estimated_input_tokens=est_tokens,
            requires_tools=requires_tools,
            requires_large_context=requires_large_context,
            recommended_max_output=rec_out,
        )

    def select_candidates(
        self,
        classification: RequestClassification,
        configured_providers: set[str],
        preferred_provider: str | None = None,
        preferred_model: str | None = None,
        max_cost_tier: int | None = None,
        allowed_providers: frozenset[str] | set[str] | None = None,
    ) -> list[ModelProfile]:
        """Rank compatible models by context capacity, tool support, capability fit, cost, and reliability."""
        now = time.time()
        required_ctx = int(classification.estimated_input_tokens * 1.15) + 512
        configured_lower = {p.lower() for p in configured_providers}
        allowed_lower = (
            {p.lower() for p in allowed_providers}
            if allowed_providers
            else None
        )
        candidates: list[tuple[float, ModelProfile]] = []

        for prof in self.list_models(active_only=True):
            if prof.provider not in configured_providers and prof.provider.lower() not in configured_lower:
                continue
            if allowed_lower is not None and prof.provider.lower() not in allowed_lower:
                continue
            if max_cost_tier is not None and prof.cost_tier > max_cost_tier:
                continue
            if prof.cooldown_until > now:
                continue
            if classification.requires_tools and not prof.supports_tools:
                continue
            if prof.context_window < required_ctx:
                continue

            # Score: higher is better
            score = 0.0
            is_specialized = classification.task_type not in ("simple_chat", "general")
            # A preferred provider/model gets a decisive bonus so it outranks cheaper
            # defaults. For specialized tasks, only boost the preference when the
            # model supports that capability, so routing never downgrades quality.
            if (
                preferred_provider
                and preferred_model
                and prof.provider == preferred_provider
                and prof.model_id == preferred_model
                and (not is_specialized or classification.task_type in prof.capabilities)
            ):
                score += 20.0
            if classification.task_type in prof.capabilities:
                score += 6.5 if is_specialized else 3.0
            elif "general" in prof.capabilities:
                score += 1.0 if is_specialized else 3.0
            if classification.task_type == "simple_chat" and prof.is_free:
                score += 2.0
            if classification.requires_large_context and prof.context_window >= 100000:
                score += 3.0
            score += (3 - min(3, prof.cost_tier)) * 1.5
            score += prof.reliability_score * 2.0
            # Slight latency penalty for very slow models
            score -= min(1.5, prof.avg_latency_ms / 5000.0)
            candidates.append((score, prof))

        candidates.sort(key=lambda pair: pair[0], reverse=True)
        return [p for _, p in candidates]

    @staticmethod
    def trim_messages_to_context(
        messages: list[LLMMessage],
        system_prompt: str,
        context_window: int,
        max_output_tokens: int,
    ) -> list[LLMMessage]:
        """Keep conversation history cleanly inside the selected model's context window."""
        budget_chars = max(2000, (context_window - max_output_tokens - 512) * 4)
        sys_chars = len(system_prompt or "")
        remaining_chars = max(1200, budget_chars - sys_chars)

        if sum(len(m.content or "") for m in messages) <= remaining_chars:
            return messages

        # Always keep the latest user/tool tail intact; summarize dropped middle turns
        kept: list[LLMMessage] = []
        used = 0
        for msg in reversed(messages):
            msg_len = len(msg.content or "")
            if used + msg_len > remaining_chars and kept:
                break
            kept.append(msg)
            used += msg_len
        kept.reverse()

        dropped_count = len(messages) - len(kept)
        if dropped_count > 0:
            summary_msg = LLMMessage(
                role="user",
                content=f"[Context trimmed: {dropped_count} earlier message(s) omitted to fit {context_window}-token context window.]",
            )
            return [summary_msg, *kept]
        return kept
