"""Authenticated User Twin context client, HMAC signer, and prompt formatter."""

from __future__ import annotations

import hashlib
import hmac
import os
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

PROFILE_DOMAIN_LABELS: tuple[tuple[str, str], ...] = (
    ("identity", "Identity"),
    ("goals", "Goals & Priorities"),
    ("challenges", "Challenges"),
    ("behaviour", "Behaviour & Routine"),
    ("communication", "Communication Style"),
    ("interests", "Interests"),
    ("resources", "Resources & Support"),
    ("twin_preferences", "Twin Preferences & Guardrails"),
)


class TwinContextError(RuntimeError):
    """Raised when retrieving authenticated User Twin context fails."""


@dataclass
class UserTwinContext:
    """Structured User Twin profile and onboarding context retrieved from TypeScript API."""

    user_id: str
    workspace_id: str
    display_name: str
    onboarding_status: str = "not_started"
    answered_question_keys: list[str] = field(default_factory=list)
    missing_required_keys: list[str] = field(default_factory=list)
    domains: dict[str, list[dict[str, Any]]] = field(default_factory=dict)
    memories: list[dict[str, Any]] = field(default_factory=list)
    memory_settings: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_api_payload(cls, payload: dict[str, Any]) -> "UserTwinContext":
        user = payload.get("user") or {}
        onboarding = payload.get("onboarding") or {}
        raw_domains = payload.get("domains") or {}
        domains: dict[str, list[dict[str, Any]]] = {}
        for key, _ in PROFILE_DOMAIN_LABELS:
            items = raw_domains.get(key)
            domains[key] = list(items) if isinstance(items, list) else []

        raw_memories = payload.get("memories")
        memories = list(raw_memories) if isinstance(raw_memories, list) else []

        return cls(
            user_id=str(user.get("id") or ""),
            workspace_id=str(payload.get("workspaceId") or ""),
            display_name=str(user.get("displayName") or "User"),
            onboarding_status=str(onboarding.get("status") or "not_started"),
            answered_question_keys=list(onboarding.get("answeredQuestionKeys") or []),
            missing_required_keys=list(onboarding.get("missingRequiredKeys") or []),
            domains=domains,
            memories=memories,
            memory_settings=dict(payload.get("memorySettings") or {}),
        )


def sign_internal_request(
    secret: str,
    method: str,
    path_and_query: str,
    timestamp: int | None = None,
) -> dict[str, str]:
    """Generate HMAC-SHA256 service-to-service headers matching TypeScript internal-auth.guard.ts."""
    ts = int(time.time()) if timestamp is None else int(timestamp)
    canonical = f"{ts}.{method.upper()}.{path_and_query}"
    signature = hmac.new(
        secret.encode("utf-8"),
        canonical.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return {
        "x-internal-timestamp": str(ts),
        "x-internal-signature": signature,
    }


def verify_internal_request(
    secret: str,
    method: str,
    path_and_query: str,
    timestamp: str,
    signature: str,
    now: int | None = None,
    max_skew: int = 60,
) -> bool:
    """Verify HMAC-SHA256 internal request signature with constant-time compare."""
    if not secret or len(secret) < 32:
        return False
    if not timestamp or not signature:
        return False
    try:
        ts = int(str(timestamp).strip())
    except ValueError:
        return False

    current = int(time.time()) if now is None else int(now)
    if abs(current - ts) > max_skew:
        return False

    canonical = f"{ts}.{method.upper()}.{path_and_query}"
    expected = hmac.new(
        secret.encode("utf-8"),
        canonical.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    provided = str(signature).strip().lower()
    if len(provided) != 64:
        return False
    return hmac.compare_digest(expected, provided)


def format_user_twin_context(ctx: UserTwinContext) -> str:
    """Render authenticated User Twin context into a bounded, prompt-ready section."""
    lines: list[str] = [
        "## Authenticated User Twin Context",
        f"- **User:** {ctx.display_name}",
        f"- **Onboarding Status:** {ctx.onboarding_status}",
    ]

    if ctx.answered_question_keys:
        lines.append(
            "- **Already Answered Onboarding Topics:** "
            + ", ".join(ctx.answered_question_keys)
        )
        lines.append(
            "- **Continuity Rule:** Do NOT re-ask questions the user has already answered above; "
            "apply these preferences and facts directly."
        )

    if ctx.missing_required_keys and ctx.onboarding_status != "completed":
        lines.append(
            "- **Incomplete Profile Areas:** "
            + ", ".join(ctx.missing_required_keys)
            + " (proceed helpfully with available context; only ask briefly if essential for the current request)."
        )

    fact_lines: list[str] = []
    for domain_key, domain_label in PROFILE_DOMAIN_LABELS:
        facts = ctx.domains.get(domain_key) or []
        active = [
            f for f in facts if isinstance(f, dict) and f.get("status") != "superseded"
        ]
        if not active:
            continue
        rendered_items = "; ".join(
            f"{f.get('key', 'fact')}: {str(f.get('value', '')).strip()[:400]}"
            for f in active[:8]
            if str(f.get("value", "")).strip()
        )
        if rendered_items:
            fact_lines.append(f"- **{domain_label}:** {rendered_items}")

    if fact_lines:
        lines.append("### Confirmed Profile Facts")
        lines.extend(fact_lines)
    elif ctx.onboarding_status == "not_started":
        lines.append(
            "- No structured onboarding profile facts yet; infer carefully from the conversation "
            "and offer helpful defaults."
        )

    active_memories = [
        m
        for m in ctx.memories
        if isinstance(m, dict)
        and m.get("status") != "superseded"
        and str(m.get("content", "")).strip()
    ]
    if active_memories:
        lines.append("### Relevant Conversation Memories")
        for mem in active_memories[:12]:
            cat = str(mem.get("category") or "episodic")
            proj = mem.get("projectSlug") or mem.get("project_slug")
            scope_tag = f"{cat}:{proj}" if proj else cat
            title = str(mem.get("title") or "note")
            content = str(mem.get("content") or "").strip()[:400]
            lines.append(f"- [{scope_tag}] **{title}:** {content}")

    return "\n".join(lines)


class UserTwinContextClient:
    """Async HTTP client fetching isolated User Twin context from the TypeScript control plane."""

    def __init__(
        self,
        base_url: str,
        internal_secret: str,
        timeout: float = 10.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        if not base_url or not internal_secret:
            raise ValueError("base_url and internal_secret are required for UserTwinContextClient.")
        self.base_url = base_url.rstrip("/")
        self.internal_secret = internal_secret
        self.timeout = timeout
        self._transport = transport

    @classmethod
    def from_env(cls) -> "UserTwinContextClient | None":
        base_url = (os.environ.get("INTERNAL_API_BASE_URL") or "").strip()
        secret = (os.environ.get("INTERNAL_SERVICE_SECRET") or "").strip()
        if not base_url or not secret:
            return None
        return cls(base_url=base_url, internal_secret=secret)

    async def fetch_context(self, user_id: str, workspace_id: str) -> UserTwinContext:
        clean_user = (user_id or "").strip()
        clean_ws = (workspace_id or "").strip()
        if not clean_user or not clean_ws:
            raise TwinContextError("Both user_id and workspace_id are required.")

        path_and_query = (
            f"/internal/v1/users/{clean_user}/twin-context?workspaceId={clean_ws}"
        )
        headers = sign_internal_request(
            secret=self.internal_secret,
            method="GET",
            path_and_query=path_and_query,
        )

        try:
            async with httpx.AsyncClient(
                base_url=self.base_url,
                timeout=self.timeout,
                transport=self._transport,
            ) as client:
                resp = await client.get(path_and_query, headers=headers)
        except Exception as exc:
            raise TwinContextError(f"Failed contacting control plane: {exc}") from exc

        if resp.status_code != 200:
            raise TwinContextError(
                f"Control plane rejected twin-context fetch ({resp.status_code})."
            )

        return UserTwinContext.from_api_payload(resp.json())
