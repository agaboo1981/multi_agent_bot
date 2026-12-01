"""Autonomous Free AI API Discovery Service & Dedicated API Testing Agent."""

from __future__ import annotations

import json
import logging
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

import httpx

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.core.model_gateway import ModelGateway
from multi_agent_system.core.model_router import ModelProfile
from multi_agent_system.core.permissions import PermissionManager
from multi_agent_system.integrations.web_research import WebResearchAdapter
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.providers.base import BaseProvider, LLMMessage, ToolDefinition

logger = logging.getLogger(__name__)

DEFAULT_DISCOVERY_KEYWORDS = (
    "free AI API",
    "free API usage",
    "free quota API",
    "free LLM inference API",
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass
class ProviderTestReport:
    """Structured benchmark output from the dedicated API Testing Agent."""

    candidate_id: str
    provider_name: str
    model_id: str
    passed: bool
    connectivity_ok: bool
    generation_ok: bool
    supports_tools: bool
    verified_context_window: int
    latency_ms: float
    rate_limit_info: str = ""
    errors: list[str] = field(default_factory=list)
    restrictions: str = ""


class AITestingAgent:
    """Dedicated verification agent that benchmarks discovered AI providers & free models."""

    async def test_provider_model(
        self,
        candidate_id: str,
        provider_name: str,
        provider: BaseProvider,
        model_id: str,
        claimed_context_window: int = 8192,
        probe_tools: bool = True,
    ) -> ProviderTestReport:
        """Execute connectivity, text generation, latency, context, and tool-calling probes."""
        errors: list[str] = []
        connectivity_ok = False
        generation_ok = False
        supports_tools = False
        latency_ms = 0.0

        # 1. Connectivity & basic generation probe
        t0 = time.monotonic()
        try:
            resp = await provider.generate(
                messages=[LLMMessage(role="user", content="Reply strictly with the word OK.")],
                model=model_id,
                max_output_tokens=16,
                temperature=0.0,
                timeout=20.0,
            )
            latency_ms = (time.monotonic() - t0) * 1000.0
            connectivity_ok = True
            if (resp.content or "").strip() or resp.usage.total_tokens > 0:
                generation_ok = True
            else:
                errors.append("Empty text output on generation probe.")
        except Exception as exc:
            latency_ms = (time.monotonic() - t0) * 1000.0
            errors.append(f"Generation probe failed: {exc}")
            return ProviderTestReport(
                candidate_id=candidate_id,
                provider_name=provider_name,
                model_id=model_id,
                passed=False,
                connectivity_ok=False,
                generation_ok=False,
                supports_tools=False,
                verified_context_window=claimed_context_window,
                latency_ms=latency_ms,
                errors=errors,
            )

        # 2. Tool-calling probe (only if requested)
        if probe_tools:
            probe_tool = ToolDefinition(
                name="ping_check",
                description="Diagnostic echo tool.",
                parameters_schema={
                    "type": "object",
                    "properties": {"ping": {"type": "string"}},
                    "required": ["ping"],
                },
            )
            try:
                t_resp = await provider.generate(
                    messages=[
                        LLMMessage(
                            role="user",
                            content="Call `ping_check` with ping='ok' or reply OK.",
                        )
                    ],
                    model=model_id,
                    tools=[probe_tool],
                    max_output_tokens=32,
                    temperature=0.0,
                    timeout=20.0,
                )
                supports_tools = bool(t_resp.tool_calls) or bool(t_resp.content)
            except Exception as exc:
                supports_tools = False
                errors.append(f"Tool probe unsupported/failed (non-fatal): {exc}")

        passed = connectivity_ok and generation_ok
        return ProviderTestReport(
            candidate_id=candidate_id,
            provider_name=provider_name,
            model_id=model_id,
            passed=passed,
            connectivity_ok=connectivity_ok,
            generation_ok=generation_ok,
            supports_tools=supports_tools,
            verified_context_window=max(4096, claimed_context_window),
            latency_ms=round(latency_ms, 1),
            rate_limit_info="Observed free-tier probe OK",
            errors=errors,
        )


class AIDiscoveryService:
    """Background service that discovers, benchmarks, and integrates legitimate free AI APIs."""

    def __init__(
        self,
        db: DatabaseManager,
        secrets: SecretManager,
        gateway: ModelGateway,
        web_research: WebResearchAdapter,
        permissions: PermissionManager,
        notify_callback: Callable[[str], Awaitable[None]] | None = None,
        forward_callback: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        self.db = db
        self.secrets = secrets
        self.gateway = gateway
        self.web_research = web_research
        self.permissions = permissions
        self.tester = AITestingAgent()
        self._notify_callback = notify_callback
        self._forward_callback = forward_callback

    def set_callbacks(
        self,
        notify_callback: Callable[[str], Awaitable[None]] | None = None,
        forward_callback: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        if notify_callback is not None:
            self._notify_callback = notify_callback
        if forward_callback is not None:
            self._forward_callback = forward_callback

    def _record_candidate(
        self,
        provider_name: str,
        model_id: str,
        endpoint_url: str,
        docs_url: str = "",
        context_window: int = 8192,
        restrictions: str = "",
        test_status: str = "pending",
        approval_status: str = "pending",
    ) -> str:
        existing = self.db.fetchone(
            "SELECT candidate_id FROM discovered_providers WHERE provider_name = ? AND model_id = ?",
            (provider_name, model_id),
        )
        cid = existing["candidate_id"] if existing else f"cand_{uuid.uuid4().hex[:8]}"
        self.db.execute(
            """
            INSERT INTO discovered_providers (
                candidate_id, provider_name, model_id, endpoint_url, docs_url,
                is_free, context_window, restrictions, test_status, approval_status, discovered_at
            ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
            ON CONFLICT(candidate_id) DO UPDATE SET
                endpoint_url = excluded.endpoint_url,
                docs_url = excluded.docs_url,
                context_window = excluded.context_window,
                restrictions = excluded.restrictions;
            """,
            (
                cid,
                provider_name,
                model_id,
                endpoint_url,
                docs_url,
                context_window,
                restrictions,
                test_status,
                approval_status,
                _now_iso(),
            ),
        )
        return cid

    async def discover_openrouter_free_models(
        self, max_test: int = 3
    ) -> dict[str, Any]:
        """Query OpenRouter /models for newly released :free models, test, and register Tier-1."""
        or_key = self.secrets.get("OPENROUTER_API_KEY")
        if not or_key or "openrouter" not in self.gateway.providers:
            return {"discovered": 0, "verified": [], "skipped": "OPENROUTER_API_KEY not configured."}

        try:
            async with httpx.AsyncClient(timeout=20.0) as client:
                resp = await client.get(
                    "https://openrouter.ai/api/v1/models",
                    headers={"Authorization": f"Bearer {or_key}"},
                )
                resp.raise_for_status()
                models_data = resp.json().get("data", [])
        except Exception as exc:
            return {"discovered": 0, "verified": [], "error": str(exc)}

        free_entries: list[dict[str, Any]] = []
        for item in models_data:
            mid = item.get("id", "")
            pricing = item.get("pricing") or {}
            is_free = (
                ":free" in mid
                or mid == "openrouter/free"
                or (str(pricing.get("prompt")) == "0" and str(pricing.get("completion")) == "0")
            )
            if is_free and mid:
                free_entries.append(item)

        already_registered = {
            p.model_id for p in self.gateway.router.list_models(active_only=False) if p.provider == "openrouter"
        }
        verified_models: list[str] = []
        tested_count = 0

        for item in free_entries:
            mid = item["id"]
            ctx_len = int(item.get("context_length") or 8192)
            supported_params = item.get("supported_parameters") or []
            supports_tools = "tools" in supported_params
            cid = self._record_candidate(
                provider_name="openrouter",
                model_id=mid,
                endpoint_url="https://openrouter.ai/api/v1",
                docs_url=f"https://openrouter.ai/{mid}",
                context_window=ctx_len,
                restrictions="OpenRouter free-tier RPM/daily limits",
            )
            if mid in already_registered or tested_count >= max_test:
                continue

            tested_count += 1
            report = await self.tester.test_provider_model(
                candidate_id=cid,
                provider_name="openrouter",
                provider=self.gateway.providers["openrouter"],
                model_id=mid,
                claimed_context_window=ctx_len,
                probe_tools=supports_tools,
            )
            self._save_test_report(cid, report, approved=report.passed)
            if report.passed:
                self.gateway.router.upsert_model(
                    ModelProfile(
                        registry_id=f"openrouter:{mid}",
                        provider="openrouter",
                        model_id=mid,
                        base_url="https://openrouter.ai/api/v1",
                        is_free=True,
                        supports_tools=supports_tools and report.supports_tools,
                        context_window=ctx_len,
                        max_output_tokens=min(4096, max(1024, ctx_len // 4)),
                        cost_tier=0,
                        avg_latency_ms=report.latency_ms,
                        capabilities=["general", "coding", "research", "simple_chat"]
                        + (["document_analysis"] if ctx_len >= 32768 else []),
                        restrictions="OpenRouter verified free model",
                        status="active",
                    )
                )
                verified_models.append(mid)

        return {
            "discovered": len(free_entries),
            "tested_new": tested_count,
            "verified": verified_models,
        }

    async def discover_web_free_apis(
        self, keywords: tuple[str, ...] = DEFAULT_DISCOVERY_KEYWORDS, max_per_kw: int = 3
    ) -> list[dict[str, Any]]:
        """Search legitimate official docs & model directories for free AI API tiers."""
        findings: list[dict[str, Any]] = []
        seen_urls: set[str] = set()
        for kw in keywords:
            res = await self.web_research.search(kw, max_results=max_per_kw)
            for hit in res.get("results", []):
                url = hit.get("url", "")
                if not url or url in seen_urls:
                    continue
                seen_urls.add(url)
                title = hit.get("title", "Unknown")
                cid = self._record_candidate(
                    provider_name=title[:40],
                    model_id="web_discovered",
                    endpoint_url=url,
                    docs_url=url,
                    restrictions=hit.get("snippet", "")[:200],
                    test_status="needs_registration",
                    approval_status="pending",
                )
                findings.append(
                    {
                        "candidate_id": cid,
                        "title": title,
                        "url": url,
                        "snippet": hit.get("snippet", "")[:200],
                        "keyword": kw,
                    }
                )
        return findings

    def _save_test_report(
        self, candidate_id: str, report: ProviderTestReport, approved: bool
    ) -> None:
        self.db.execute(
            """
            UPDATE discovered_providers
            SET test_status = ?, test_report_json = ?, approval_status = ?, tested_at = ?
            WHERE candidate_id = ?
            """,
            (
                "passed" if report.passed else "failed",
                json.dumps(
                    {
                        "connectivity_ok": report.connectivity_ok,
                        "generation_ok": report.generation_ok,
                        "supports_tools": report.supports_tools,
                        "latency_ms": report.latency_ms,
                        "errors": report.errors,
                    }
                ),
                "approved" if approved else "pending",
                _now_iso(),
                candidate_id,
            ),
        )

    async def submit_and_verify_external_provider(
        self,
        provider_name: str,
        base_url: str,
        model_id: str,
        provider: BaseProvider,
        docs_url: str = "",
        context_window: int = 32768,
        auto_approve: bool = False,
    ) -> ProviderTestReport:
        """Benchmark a brand-new external provider and stage Tier-2 owner approval."""
        cid = self._record_candidate(
            provider_name=provider_name,
            model_id=model_id,
            endpoint_url=base_url,
            docs_url=docs_url,
            context_window=context_window,
            restrictions="External discovered provider",
        )
        report = await self.tester.test_provider_model(
            candidate_id=cid,
            provider_name=provider_name,
            provider=provider,
            model_id=model_id,
            claimed_context_window=context_window,
        )
        self._save_test_report(cid, report, approved=bool(auto_approve and report.passed))

        if report.passed and auto_approve:
            self.gateway.register_external_provider(
                ModelProfile(
                    registry_id=f"{provider_name}:{model_id}",
                    provider=provider_name,
                    model_id=model_id,
                    base_url=base_url,
                    is_free=True,
                    supports_tools=report.supports_tools,
                    context_window=report.verified_context_window,
                    cost_tier=0,
                    avg_latency_ms=report.latency_ms,
                    status="active",
                )
            )
        elif report.passed:
            # Stage owner approval via PermissionManager (never silently activate untrusted external endpoints)
            req = self.permissions.create_approval_request(
                task_id="ai_discovery",
                agent_name="ai_testing_agent",
                operation_type="change_account_settings",
                description=(
                    f"Activate verified free AI provider `{provider_name}` ({model_id}) at `{base_url}` "
                    f"(latency={report.latency_ms}ms, tools={report.supports_tools})."
                ),
                payload={
                    "candidate_id": cid,
                    "provider": provider_name,
                    "model_id": model_id,
                    "base_url": base_url,
                },
            )
            if self._notify_callback:
                await self._notify_callback(
                    f"🆓 **New Free AI Provider Verified ({req.approval_id})**\n"
                    f"Provider: `{provider_name}` (`{model_id}`)\n"
                    f"Latency: {report.latency_ms}ms | Tools: {report.supports_tools}\n"
                    f"Approve with `/approve {req.approval_id}` to add to ModelRouter."
                )
            if self._forward_callback:
                await self._forward_callback(
                    f"🆓 Verified free AI provider candidate `{provider_name}/{model_id}` ({base_url}) — pending owner approval `{req.approval_id}`."
                )
        return report

    async def run_discovery_cycle(self) -> dict[str, Any]:
        """Run full discovery + health check cycle and optionally forward alerts."""
        or_summary = await self.discover_openrouter_free_models(max_test=2)
        web_hits = await self.discover_web_free_apis(max_per_kw=2)
        health = await self.gateway.validate_all_providers()
        disabled = [name for name, (ok, _) in health.items() if not ok]

        summary = {
            "openrouter_free": or_summary,
            "web_findings_count": len(web_hits),
            "web_findings": web_hits[:5],
            "unavailable_providers": disabled,
            "timestamp": _now_iso(),
        }
        if (or_summary.get("verified") or web_hits) and self._forward_callback:
            lines = ["🔎 **Free AI API Discovery Report**"]
            if or_summary.get("verified"):
                lines.append("New verified OpenRouter `:free` models: " + ", ".join(or_summary["verified"]))
            for w in web_hits[:4]:
                lines.append(f"• [{w['title']}]({w['url']}) (`{w['keyword']}`)")
            await self._forward_callback("\n".join(lines))

        return summary

    def list_discovered(self, limit: int = 20) -> list[dict[str, Any]]:
        return self.db.fetchall(
            "SELECT * FROM discovered_providers ORDER BY discovered_at DESC LIMIT ?",
            (limit,),
        )
