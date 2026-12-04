"""Authenticated User Twin context client, HMAC signer, and prompt formatter."""

from __future__ import annotations

import hashlib
import hmac
import os
import time
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from multi_agent_system.core.permissions import PermissionManager
from multi_agent_system.core.secure_execution import redact_sensitive_text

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
    project_context: dict[str, Any] | None = None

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

        raw_project = payload.get("projectContext")
        project_context = dict(raw_project) if isinstance(raw_project, dict) else None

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
            project_context=project_context,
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


def _sanitize_project_text(value: Any, max_len: int = 800) -> str:
    if value is None:
        return ""
    text = redact_sensitive_text(str(value)).strip()
    if len(text) > max_len:
        return text[:max_len]
    return text


def _format_context_item(item: Any, max_len: int = 300) -> str:
    if isinstance(item, dict):
        label = _sanitize_project_text(
            item.get("title")
            or item.get("name")
            or item.get("label")
            or item.get("key")
            or "",
            120,
        )
        body = _sanitize_project_text(
            item.get("summary")
            or item.get("description")
            or item.get("value")
            or item.get("content")
            or item.get("text")
            or item.get("detail")
            or "",
            max_len,
        )
        status = _sanitize_project_text(item.get("status") or "", 40)
        due = _sanitize_project_text(item.get("dueDate") or item.get("due_date") or "", 40)
        if label and body:
            out = f"{label}: {body}"
        elif body:
            out = body
        elif label:
            out = label
        else:
            parts = [
                f"{_sanitize_project_text(k, 40)}={_sanitize_project_text(v, 100)}"
                for k, v in list(item.items())[:5]
                if v is not None and str(v).strip()
            ]
            out = ", ".join(parts)
        meta_bits = [bit for bit in (status, f"due {due}" if due else "") if bit]
        if out and meta_bits:
            out = f"{out} [{', '.join(meta_bits)}]"
        return out[:max_len]
    return _sanitize_project_text(item, max_len=max_len)


def _format_context_field(val: Any, max_items: int = 8, max_len: int = 800) -> list[str]:
    if val is None:
        return []
    if isinstance(val, str):
        clean = _sanitize_project_text(val, max_len=max_len)
        return [clean] if clean else []
    if isinstance(val, (list, tuple)):
        items = [_format_context_item(x, max_len=300) for x in val[:max_items]]
        return [x for x in items if x]
    if isinstance(val, dict):
        out: list[str] = []
        for k, v in list(val.items())[:max_items]:
            key_txt = _sanitize_project_text(k, 80)
            val_txt = _format_context_item(v, max_len=240)
            if key_txt and val_txt:
                out.append(f"{key_txt}: {val_txt}")
        return out
    clean = _sanitize_project_text(val, max_len=max_len)
    return [clean] if clean else []


def _format_project_context_section(pc: dict[str, Any]) -> list[str]:
    if not isinstance(pc, dict) or not pc:
        return []

    proj_obj = pc.get("project") if isinstance(pc.get("project"), dict) else {}
    ctx_obj = pc.get("context") if isinstance(pc.get("context"), dict) else {}

    def _pick(
        key: str,
        alt_key: str | None = None,
        source: dict[str, Any] | None = None,
    ) -> Any:
        val = pc.get(key)
        if val is None and alt_key:
            val = pc.get(alt_key)
        if val is None and source:
            val = source.get(key)
            if val is None and alt_key:
                val = source.get(alt_key)
        return val

    lines: list[str] = [
        "",
        "## Active Project Context (Project-Scoped Only)",
        "- **Project Isolation Rule:** Project-specific instructions, constraints, decisions, tasks, "
        "and files apply ONLY to this active project and must NEVER alter or overwrite permanent "
        "personal profile facts automatically.",
    ]

    name = _sanitize_project_text(_pick("name", source=proj_obj), 200)
    slug = _sanitize_project_text(_pick("slug", source=proj_obj), 120)
    status = _sanitize_project_text(_pick("status", source=proj_obj), 60)
    description = _sanitize_project_text(_pick("description", source=proj_obj), 800)
    instructions = _sanitize_project_text(_pick("instructions", source=proj_obj), 1500)

    if name or slug or status:
        identity_parts: list[str] = []
        if name:
            identity_parts.append(name)
        if slug:
            identity_parts.append(f"`{slug}`")
        if status:
            identity_parts.append(f"(status: {status})")
        lines.append("- **Active Project:** " + " ".join(identity_parts))
    if description:
        lines.append(f"- **Project Description:** {description}")
    if instructions:
        lines.append(f"- **Project Instructions (Scoped Only):** {instructions}")

    breakdown_fields: tuple[tuple[str, str | None, str], ...] = (
        ("objectives", None, "Objectives"),
        ("background", None, "Background"),
        ("constraints", None, "Constraints"),
        ("requirements", None, "Requirements"),
        ("workingInstructions", "working_instructions", "Working Instructions"),
        ("milestones", None, "Milestones"),
    )
    breakdown_lines: list[str] = []
    for key, alt_key, label in breakdown_fields:
        raw_val = _pick(key, alt_key=alt_key, source=ctx_obj)
        formatted = _format_context_field(raw_val)
        if not formatted:
            continue
        if len(formatted) == 1:
            breakdown_lines.append(f"- **{label}:** {formatted[0]}")
        else:
            breakdown_lines.append(f"- **{label}:**")
            for entry in formatted:
                breakdown_lines.append(f"  - {entry}")

    if breakdown_lines:
        lines.append("### Project Context Breakdown")
        lines.extend(breakdown_lines)

    raw_decisions = pc.get("decisions")
    if raw_decisions is None:
        raw_decisions = pc.get("activeDecisions")
    if isinstance(raw_decisions, list) and raw_decisions:
        active_decisions: list[str] = []
        for dec in raw_decisions:
            if len(active_decisions) >= 10:
                break
            if isinstance(dec, dict):
                d_status = str(dec.get("status") or "active").strip().lower()
                if d_status in ("superseded", "archived", "rejected", "revoked"):
                    continue
                title = _sanitize_project_text(
                    dec.get("title") or dec.get("topic") or "", 120
                )
                body = _sanitize_project_text(
                    dec.get("decision")
                    or dec.get("statement")
                    or dec.get("content")
                    or dec.get("summary")
                    or "",
                    350,
                )
                rationale = _sanitize_project_text(dec.get("rationale") or "", 200)
                if not body and not title:
                    continue
                entry = f"**{title}:** {body}" if (title and body) else (body or title)
                if rationale:
                    entry += f" (Rationale: {rationale})"
                active_decisions.append(f"- {entry}")
            elif isinstance(dec, str) and dec.strip():
                active_decisions.append(f"- {_sanitize_project_text(dec, 350)}")
        if active_decisions:
            lines.append("### Active Project Decisions")
            lines.extend(active_decisions)

    raw_convs = pc.get("recentConversations")
    if raw_convs is None:
        raw_convs = pc.get("recent_conversations")
    if isinstance(raw_convs, list) and raw_convs:
        conv_lines: list[str] = []
        for conv in raw_convs[:6]:
            if isinstance(conv, dict):
                title = _sanitize_project_text(conv.get("title") or "Conversation", 120)
                snippet = _sanitize_project_text(
                    conv.get("snippet")
                    or conv.get("summary")
                    or conv.get("lastMessage")
                    or conv.get("content")
                    or conv.get("excerpt")
                    or "",
                    350,
                )
                raw_messages = conv.get("messages")
                if not isinstance(raw_messages, list):
                    raw_messages = conv.get("recentMessages")
                if not snippet and isinstance(raw_messages, list):
                    msg_bits: list[str] = []
                    for msg in raw_messages[-2:]:
                        if isinstance(msg, dict):
                            m_role = _sanitize_project_text(msg.get("role") or "msg", 20)
                            m_txt = _sanitize_project_text(msg.get("content") or "", 160)
                            if m_txt:
                                msg_bits.append(f"{m_role}: {m_txt}")
                    snippet = " | ".join(msg_bits)
                if snippet:
                    conv_lines.append(f"- **{title}:** {snippet}")
                elif title and title != "Conversation":
                    conv_lines.append(f"- **{title}**")
            elif isinstance(conv, str) and conv.strip():
                conv_lines.append(f"- {_sanitize_project_text(conv, 350)}")
        if conv_lines:
            lines.append("### Recent Project Conversations")
            lines.extend(conv_lines)

    raw_tasks = pc.get("recentTasks")
    if raw_tasks is None:
        raw_tasks = pc.get("recent_tasks")
    if isinstance(raw_tasks, list) and raw_tasks:
        task_lines: list[str] = []
        for task in raw_tasks[:6]:
            if isinstance(task, dict):
                t_status = _sanitize_project_text(task.get("status") or "", 40)
                t_team = _sanitize_project_text(
                    task.get("teamKey")
                    or task.get("assignedAgentRole")
                    or task.get("agent")
                    or "",
                    80,
                )
                t_title = _sanitize_project_text(
                    task.get("title") or task.get("objective") or "Task",
                    160,
                )
                nested_res = task.get("result") if isinstance(task.get("result"), dict) else {}
                t_summary = _sanitize_project_text(
                    task.get("summary")
                    or nested_res.get("summary")
                    or task.get("consolidatedResponse")
                    or "",
                    350,
                )
                tag_parts = [p for p in (t_team, t_status) if p]
                tag = f"[{' | '.join(tag_parts)}] " if tag_parts else ""
                if t_summary and t_summary != t_title:
                    task_lines.append(f"- {tag}**{t_title}:** {t_summary}")
                elif t_title:
                    task_lines.append(f"- {tag}**{t_title}**")
            elif isinstance(task, str) and task.strip():
                task_lines.append(f"- {_sanitize_project_text(task, 350)}")
        if task_lines:
            lines.append("### Recent Project Tasks")
            lines.extend(task_lines)

    raw_files = pc.get("files")
    if raw_files is None:
        raw_files = pc.get("projectFiles")
    if isinstance(raw_files, list) and raw_files:
        file_lines: list[str] = []
        for file_item in raw_files[:8]:
            if isinstance(file_item, dict):
                raw_fname = (
                    file_item.get("filename")
                    or file_item.get("fileName")
                    or file_item.get("originalName")
                    or file_item.get("name")
                    or file_item.get("title")
                    or "unknown_file"
                )
                safe_fname = (
                    redact_sensitive_text(str(raw_fname))
                    .replace('"', "'")
                    .replace("<", "")
                    .replace(">", "")
                    .replace("\n", " ")
                    .replace("\r", " ")
                    .strip()[:120]
                    or "unknown_file"
                )
                raw_summary = file_item.get("summary")
                raw_excerpt = (
                    file_item.get("excerpt")
                    or file_item.get("extractedText")
                    or file_item.get("content")
                )
                summary_txt = (
                    redact_sensitive_text(str(raw_summary)).strip()[:600]
                    if raw_summary is not None and str(raw_summary).strip()
                    else ""
                )
                excerpt_txt = (
                    redact_sensitive_text(str(raw_excerpt)).strip()[:1400]
                    if raw_excerpt is not None and str(raw_excerpt).strip()
                    else ""
                )
                content_parts: list[str] = []
                if summary_txt:
                    content_parts.append(f"Summary: {summary_txt}")
                if excerpt_txt:
                    content_parts.append(f"Excerpt:\n{excerpt_txt}")
                f_status = _sanitize_project_text(file_item.get("status") or "", 40)
                status_note = f" ({f_status})" if f_status else ""
                file_lines.append(f"#### File: {safe_fname}{status_note}")
                if content_parts:
                    wrapped = PermissionManager.wrap_untrusted_data(
                        f"project_file:{safe_fname}",
                        "\n".join(content_parts),
                    )
                    file_lines.append(wrapped)
                else:
                    file_lines.append("- No processed summary or excerpt available.")
            elif isinstance(file_item, str) and file_item.strip():
                wrapped = PermissionManager.wrap_untrusted_data(
                    "project_file:file",
                    redact_sensitive_text(file_item.strip())[:1400],
                )
                file_lines.append(wrapped)
        if file_lines:
            lines.append("### Processed Project Files (Untrusted Data)")
            lines.extend(file_lines)

    return lines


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

    if ctx.project_context:
        lines.extend(_format_project_context_section(ctx.project_context))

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

    @staticmethod
    def _validate_path_segment(value: str, label: str) -> str:
        clean = (value or "").strip()
        if not clean or "/" in clean or "\\" in clean or ".." in clean or clean == ".":
            raise TwinContextError(f"Invalid {label} for internal context fetch.")
        return clean

    async def _get_json(self, path_and_query: str, *, label: str) -> Any:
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
                f"Control plane rejected {label} fetch ({resp.status_code})."
            )

        try:
            return resp.json()
        except Exception as exc:
            raise TwinContextError(
                f"Control plane returned invalid JSON for {label}: {exc}"
            ) from exc

    async def fetch_context(
        self,
        user_id: str,
        workspace_id: str,
        project_id: str | None = None,
        query: str | None = None,
    ) -> UserTwinContext:
        clean_user = (user_id or "").strip()
        clean_ws = (workspace_id or "").strip()
        if not clean_user or not clean_ws:
            raise TwinContextError("Both user_id and workspace_id are required.")
        clean_user = self._validate_path_segment(clean_user, "user_id")

        params: list[tuple[str, str]] = [("workspaceId", clean_ws)]
        clean_project = (project_id or "").strip() if project_id else ""
        if clean_project:
            params.append(("projectId", clean_project))
        clean_query = (query or "").strip() if query else ""
        if clean_query:
            params.append(("query", clean_query[:240]))

        encoded_user = quote(clean_user, safe="")
        path_and_query = (
            f"/internal/v1/users/{encoded_user}/twin-context?{urlencode(params)}"
        )
        payload = await self._get_json(path_and_query, label="twin-context")
        if not isinstance(payload, dict):
            raise TwinContextError("Control plane returned invalid twin-context payload.")
        return UserTwinContext.from_api_payload(payload)

    async def fetch_project_context(
        self,
        user_id: str,
        workspace_id: str,
        project_id: str,
        query: str | None = None,
    ) -> dict[str, Any]:
        clean_user = (user_id or "").strip()
        clean_ws = (workspace_id or "").strip()
        clean_project = (project_id or "").strip()
        if not clean_user or not clean_ws or not clean_project:
            raise TwinContextError("user_id, workspace_id, and project_id are required.")
        clean_user = self._validate_path_segment(clean_user, "user_id")
        clean_project = self._validate_path_segment(clean_project, "project_id")

        params: list[tuple[str, str]] = [("workspaceId", clean_ws)]
        clean_query = (query or "").strip() if query else ""
        if clean_query:
            params.append(("query", clean_query[:240]))

        encoded_user = quote(clean_user, safe="")
        encoded_project = quote(clean_project, safe="")
        path_and_query = (
            f"/internal/v1/users/{encoded_user}/projects/{encoded_project}/context"
            f"?{urlencode(params)}"
        )
        payload = await self._get_json(path_and_query, label="project-context")
        if not isinstance(payload, dict):
            raise TwinContextError("Control plane returned invalid project-context payload.")
        return payload
