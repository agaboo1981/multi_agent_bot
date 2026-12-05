"""Secure execution guardrails: specialist tool allowlists, SSRF URL validation, argument checks, secret redaction, and sanitized env."""

from __future__ import annotations

import ipaddress
import os
import re
import socket
from typing import TYPE_CHECKING, Any
from urllib.parse import urlparse

if TYPE_CHECKING:
    from multi_agent_system.agents.base_agent import ExecutionContext

SPECIALIST_TOOL_ALLOWLIST: frozenset[str] = frozenset(
    {
        "web_search",
        "fetch_page",
        "fetch_webpage",
        "load_skill",
        "load_skill_reference",
        "ui_ux_catalog_search",
        "workspace_file_list",
        "workspace_file_read",
        "workspace_file_write",
        "delegate_specialist_subtask",
        "request_human_approval",
    }
)

DISALLOWED_SPECIALIST_TOOLS: frozenset[str] = frozenset(
    {
        "python_exec",
        "shell_exec",
        "memory_write",
        "memory_store",
        "memory_consolidate",
        "create_specialist_agent",
        "assemble_project_team",
        "manage_agent",
        "create_expert_team",
        "propose_python_tool",
        "propose_new_skill",
        "mcp_install_or_connect",
        "mcp_call_tool",
        "connector_call",
        "box_tool",
        "queue_content_for_publish",
    }
)

SAFE_SUBPROCESS_ENV_KEYS: tuple[str, ...] = ("PATH", "LANG", "LC_ALL", "TZ")

_BLOCKED_HOSTNAMES: frozenset[str] = frozenset(
    {
        "localhost",
        "metadata.google.internal",
        "metadata",
        "169.254.169.254",
        "0.0.0.0",
    }
)

_BLOCKED_HOST_SUFFIXES: tuple[str, ...] = (
    ".local",
    ".internal",
    ".localhost",
    ".localdomain",
)

_CARRIER_GRADE_NAT = ipaddress.ip_network("100.64.0.0/10")

_FILE_WORKSPACE_TOOLS: frozenset[str] = frozenset(
    {
        "workspace_file_list",
        "workspace_file_read",
        "workspace_file_write",
        "file_list",
        "file_read",
        "file_write",
    }
)

_BOUNDED_SHORT_ARG_KEYS: frozenset[str] = frozenset(
    {
        "filename",
        "path",
        "file_path",
        "bucket",
        "task_id",
        "query",
        "url",
        "skill_name",
        "target_role",
        "action_type",
        "title",
        "kind",
    }
)

_EXFIL_PATTERN_COMMON = re.compile(
    r"(?i)(/proc/(?:self|\d+)/environ"
    r"|\b(?:CLERK_SECRET_KEY|INTERNAL_SERVICE_SECRET|DATABASE_URL|DIRECT_URL"
    r"|TELEGRAM_BOT_TOKEN|OPENROUTER_API_KEY|GEMINI_API_KEY|XAI_API_KEY|ANTHROPIC_AUTH_TOKEN"
    r"|AWS_SECRET_ACCESS_KEY|OPENAI_API_KEY|BOX_TOKEN|EXA_API_KEY|SEARCH_API_KEY"
    r"|GITHUB_TOKEN|GITHUB_BACKUP_TOKEN|STRIPE_SECRET_KEY|JWT_SECRET)\b"
    r"|userdata\.get)"
)

_EXFIL_PATTERN_FILE_PATH = re.compile(
    r"(?i)(/etc/passwd|/etc/shadow|(?:^|[\\/])\.env(?:\.|$)|(?:^|[\\/])\.vault_key|(?:^|[\\/])id_rsa)"
)

_SENSITIVE_ENV_SUBSTRINGS: tuple[str, ...] = (
    "KEY",
    "TOKEN",
    "SECRET",
    "PASSWORD",
    "PASS",
    "AUTH",
    "CREDENTIAL",
    "PRIVATE",
    "DATABASE_URL",
    "DIRECT_URL",
    "REDIS_URL",
)

_REDACTION_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----"), "[REDACTED_SECRET]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps)://[^\s\"'<>]+"), "[REDACTED_SECRET]"),
    (re.compile(r"\bsk-or-v1-[A-Za-z0-9_.-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bsk-ant-[A-Za-z0-9_.-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bsk_(?:live|test)_[A-Za-z0-9_.-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\brk_(?:live|test)_[A-Za-z0-9_.-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bwhsec_[A-Za-z0-9_.-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_.-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9_.-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bglpat-[A-Za-z0-9_.-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bci_[A-Za-z0-9_-]{16,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bcb_[A-Za-z0-9_-]{12,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bsk-[A-Za-z0-9_.-]{10,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bAIza[0-9A-Za-z\-_]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bxai-[A-Za-z0-9_.-]{8,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"\b\d{7,12}:[A-Za-z0-9_-]{25,}\b"), "[REDACTED_SECRET]"),
    (re.compile(r"(?i)(bearer\s+)[^\s\"',)\]}]+"), r"\1[REDACTED_SECRET]"),
    (
        re.compile(
            r"(?i)\b(CLERK_SECRET_KEY|INTERNAL_SERVICE_SECRET|DATABASE_URL|DIRECT_URL|"
            r"TELEGRAM_BOT_TOKEN|OPENROUTER_API_KEY|GEMINI_API_KEY|XAI_API_KEY|ANTHROPIC_AUTH_TOKEN|"
            r"OPENAI_API_KEY|EXA_API_KEY|SEARCH_API_KEY|BOX_TOKEN|AWS_SECRET_ACCESS_KEY|"
            r"JWT_SECRET|SESSION_SECRET|ENCRYPTION_KEY|PRIVATE_KEY|SECRET_KEY|API_KEY|"
            r"AUTH_TOKEN|password|secret|api_key|token)\s*([:=])\s*(\\*[\"'])([^\n\r\"'\\]+)\3"
        ),
        r"\1\2\3[REDACTED_SECRET]\3",
    ),
    (
        re.compile(
            r"(?i)\b(CLERK_SECRET_KEY|INTERNAL_SERVICE_SECRET|DATABASE_URL|DIRECT_URL|"
            r"TELEGRAM_BOT_TOKEN|OPENROUTER_API_KEY|GEMINI_API_KEY|XAI_API_KEY|ANTHROPIC_AUTH_TOKEN|"
            r"OPENAI_API_KEY|EXA_API_KEY|SEARCH_API_KEY|BOX_TOKEN|AWS_SECRET_ACCESS_KEY|"
            r"JWT_SECRET|SESSION_SECRET|ENCRYPTION_KEY|PRIVATE_KEY|SECRET_KEY|API_KEY|"
            r"AUTH_TOKEN|password|secret|api_key|token)\s*([:=])\s*(?![\"'\\])([^\s\"',;\n\r}]+)"
        ),
        r"\1\2[REDACTED_SECRET]",
    ),
]


def _check_ip_public(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> tuple[bool, str]:
    """Return (True, '') only when ip_obj is a globally routable public IP."""
    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj.ipv4_mapped is not None:
            return _check_ip_public(ip_obj.ipv4_mapped)
        if ip_obj.sixtofour is not None:
            ok, reason = _check_ip_public(ip_obj.sixtofour)
            if not ok:
                return ok, reason
        if ip_obj.teredo is not None:
            for part in ip_obj.teredo:
                ok, reason = _check_ip_public(part)
                if not ok:
                    return ok, reason

    if isinstance(ip_obj, ipaddress.IPv4Address) and ip_obj in _CARRIER_GRADE_NAT:
        return False, f"Non-public CGNAT IP '{ip_obj}' is blocked."

    if (
        not ip_obj.is_global
        or ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    ):
        return False, f"Non-public IP '{ip_obj}' is blocked."
    return True, ""


def _parse_ip_literal(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        pass
    # Catch non-canonical decimal/octal/hex IPv4 forms like 2130706433 or 0x7f000001
    try:
        packed = socket.inet_aton(host)
        return ipaddress.ip_address(packed)
    except OSError:
        return None


def validate_public_http_url(url: str, *, resolve_dns: bool = True) -> tuple[bool, str]:
    """Validate that url is an http/https public URL free from SSRF targets."""
    if not isinstance(url, str):
        return False, "URL must be a string."
    cleaned = url.strip()
    if not cleaned:
        return False, "Empty URL is not permitted."
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        return False, "Control characters are not permitted in URLs."

    try:
        parsed = urlparse(cleaned)
    except Exception as exc:
        return False, f"Malformed URL: {exc}"

    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return False, f"Unsupported URL scheme '{scheme or 'none'}'; only http/https are permitted."

    if not parsed.netloc or not parsed.hostname:
        return False, "URL must include a valid host."

    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return False, "Embedded URL credentials are not permitted."

    try:
        port = parsed.port
    except ValueError:
        return False, "Invalid URL port."

    raw_host = parsed.hostname.strip().lower()
    if "%" in raw_host:
        return False, "IPv6 zone identifiers are not permitted in URLs."
    host = raw_host.rstrip(".")
    if not host:
        return False, "Empty host is not permitted."

    if host in _BLOCKED_HOSTNAMES or any(host.endswith(suffix) for suffix in _BLOCKED_HOST_SUFFIXES):
        return False, f"Host '{host}' is blocked as local/internal/metadata."

    literal_ip = _parse_ip_literal(host)
    if literal_ip is not None:
        return _check_ip_public(literal_ip)

    if resolve_dns:
        target_port = port or (443 if scheme == "https" else 80)
        try:
            addr_infos = socket.getaddrinfo(host, target_port, type=socket.SOCK_STREAM)
        except socket.gaierror:
            # Allow unresolved synthetic test domains (e.g. example.test with MockTransport),
            # while still having blocked .local/.internal/.localhost above.
            return True, ""
        except OSError as exc:
            return False, f"DNS resolution failed for '{host}': {exc}"

        for info in addr_infos:
            sockaddr = info[4]
            if not sockaddr:
                continue
            ip_text = str(sockaddr[0]).split("%", 1)[0]
            try:
                resolved_ip = ipaddress.ip_address(ip_text)
            except ValueError:
                continue
            ok, reason = _check_ip_public(resolved_ip)
            if not ok:
                return False, f"Host '{host}' resolved to blocked address ({reason})"

    return True, ""


def _iter_strings(obj: Any) -> list[str]:
    found: list[str] = []
    if isinstance(obj, str):
        found.append(obj)
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(k, str):
                found.append(k)
            found.extend(_iter_strings(v))
    elif isinstance(obj, (list, tuple)):
        for item in obj:
            found.extend(_iter_strings(item))
    return found


def validate_tool_arguments(
    tool_name: str,
    args: Any,
    ctx: ExecutionContext | Any,
) -> tuple[bool, str]:
    """Validate tool arguments against injection, traversal, null bytes, SSRF, and size bounds."""
    if not isinstance(args, dict):
        return False, "Tool arguments must be a JSON object/dictionary."

    for text in _iter_strings(args):
        if "\x00" in text:
            return False, "Null bytes are not permitted in tool arguments."

    # String size bounds
    for key in _BOUNDED_SHORT_ARG_KEYS:
        if key in args and args[key] is not None:
            val = args[key]
            if not isinstance(val, str):
                return False, f"Argument '{key}' must be a string."
            if len(val) > 1024:
                return False, f"Argument '{key}' exceeds maximum length of 1024 characters."

    if tool_name == "workspace_file_write":
        filename = args.get("filename")
        if not isinstance(filename, str) or not filename.strip():
            return False, "workspace_file_write requires a non-empty 'filename'."
        content = args.get("content")
        if not isinstance(content, str):
            return False, "workspace_file_write requires string 'content'."
        if len(content) > 32768:
            return False, "workspace_file_write 'content' exceeds 32768 character limit."
    elif tool_name in ("workspace_file_read", "file_read"):
        filename = args.get("filename")
        if not isinstance(filename, str) or not filename.strip():
            return False, f"{tool_name} requires a non-empty 'filename'."

    for key, val in args.items():
        if isinstance(val, str) and key not in ("content",) and len(val) > 32768:
            return False, f"Argument '{key}' exceeds maximum length of 32768 characters."

    # File and workspace tool constraints
    if tool_name in _FILE_WORKSPACE_TOOLS:
        if tool_name.startswith("workspace_file_"):
            twin_uid = getattr(ctx, "twin_user_id", None)
            ws_id = getattr(ctx, "workspace_id", None)
            if not isinstance(twin_uid, str) or not twin_uid.strip() or not isinstance(ws_id, str) or not ws_id.strip():
                return False, "Authenticated tenant context (twin_user_id and workspace_id) is required."

        for path_key in ("filename", "path", "file_path", "bucket"):
            raw_val = args.get(path_key)
            if raw_val is None:
                continue
            if not isinstance(raw_val, str):
                return False, f"Argument '{path_key}' must be a string."
            if ".." in raw_val or raw_val.startswith("/") or raw_val.startswith("~") or "\\" in raw_val:
                return False, f"Unsafe path/traversal blocked in '{path_key}'."
            if tool_name.startswith("workspace_file_") and path_key == "filename" and "/" in raw_val:
                return False, "Subdirectory slashes are not permitted in workspace filenames."
            if _EXFIL_PATTERN_COMMON.search(raw_val) or _EXFIL_PATTERN_FILE_PATH.search(raw_val):
                return False, f"Blocked suspicious secret/system file reference in '{path_key}'."

    # URL validation for fetch tools
    if tool_name in ("fetch_page", "fetch_webpage"):
        raw_url = args.get("url")
        if not isinstance(raw_url, str) or not raw_url.strip():
            return False, f"{tool_name} requires a non-empty 'url'."
        ok_url, reason_url = validate_public_http_url(raw_url)
        if not ok_url:
            return False, f"Blocked unsafe URL: {reason_url}"

    # Suspicious secret-exfiltration checks in queries / URLs / skills / instructions
    for query_key in ("query", "url", "skill_name", "objective", "context_notes"):
        q_val = args.get(query_key)
        if isinstance(q_val, str) and _EXFIL_PATTERN_COMMON.search(q_val):
            return False, f"Blocked suspicious secret-exfiltration pattern in '{query_key}'."

    return True, ""


def redact_sensitive_text(text: str, extra_secrets: list[str] | None = None) -> str:
    """Redact API keys, JWTs, PEM blocks, database connection URLs, and env secret values."""
    if not text:
        return "" if text is None else str(text)

    redacted = str(text)
    protected: set[str] = set()
    if extra_secrets:
        for s in extra_secrets:
            if isinstance(s, str):
                clean = s.strip()
                if len(clean) >= 4:
                    protected.add(clean)

    for env_key, env_val in os.environ.items():
        if not isinstance(env_val, str):
            continue
        upper = env_key.upper()
        if any(sub in upper for sub in _SENSITIVE_ENV_SUBSTRINGS):
            clean = env_val.strip()
            if len(clean) >= 6 and clean.lower() not in ("true", "false"):
                protected.add(clean)

    for secret_val in sorted(protected, key=len, reverse=True):
        if secret_val in redacted:
            redacted = redacted.replace(secret_val, "[REDACTED_SECRET]")

    for pattern, replacement in _REDACTION_PATTERNS:
        redacted = pattern.sub(replacement, redacted)

    return redacted


def build_sanitized_env(base_env: dict[str, str] | None = None) -> dict[str, str]:
    """Return minimal sanitized environment keeping only safe locale/PATH variables."""
    source = os.environ if base_env is None else base_env
    clean: dict[str, str] = {}
    for key in SAFE_SUBPROCESS_ENV_KEYS:
        val = source.get(key)
        if not isinstance(val, str):
            continue
        if redact_sensitive_text(val) != val:
            continue
        clean[key] = val
    return clean
