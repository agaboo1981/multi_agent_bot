"""Deterministic security tests for secure_execution, SSRF protection, tenant FileManager isolation, channel permissions, and sandbox audit logging."""

from __future__ import annotations

import os
import socket
from pathlib import Path
from typing import Any

import httpx
import pytest

from multi_agent_system.agents.base_agent import ExecutionContext
from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.permissions import (
    WEB_TWIN_TOOL_ALLOWLIST,
    is_tool_allowed_for_channel,
)
from multi_agent_system.core.secure_execution import (
    DISALLOWED_SPECIALIST_TOOLS,
    SPECIALIST_TOOL_ALLOWLIST,
    build_sanitized_env,
    redact_sensitive_text,
    validate_public_http_url,
    validate_tool_arguments,
)
from multi_agent_system.core.security_audit import SecurityAuditLogger
from multi_agent_system.execution.sandbox import DisabledExecutionRunner
from multi_agent_system.files.file_manager import FileManager
from multi_agent_system.integrations.web_research import WebResearchAdapter
from multi_agent_system.memory.database import DatabaseManager


def _make_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[SystemSettings, SecretManager, DatabaseManager]:
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123456:TEST_BOT_TOKEN_FOR_SECURITY_TESTS_12345")
    monkeypatch.setenv("TELEGRAM_OWNER_ID", "123456789")
    secrets = SecretManager(load_env_file=False)
    settings = SystemSettings.load_or_create(base_data_dir=tmp_path, secrets=secrets)
    db = DatabaseManager(settings.db_path)
    return settings, secrets, db


def test_specialist_channel_permissions_allowlist() -> None:
    assert SPECIALIST_TOOL_ALLOWLIST.isdisjoint(DISALLOWED_SPECIALIST_TOOLS)
    for tool_name in SPECIALIST_TOOL_ALLOWLIST:
        assert is_tool_allowed_for_channel(tool_name, "specialist_web") is True

    for forbidden in DISALLOWED_SPECIALIST_TOOLS:
        assert is_tool_allowed_for_channel(forbidden, "specialist_web") is False

    for extra_blocked in ("memory_read", "memory_search", "file_read", "file_write", "delegate_to_agent"):
        assert is_tool_allowed_for_channel(extra_blocked, "specialist_web") is False

    # Preserve web and telegram channels
    for web_tool in WEB_TWIN_TOOL_ALLOWLIST:
        assert is_tool_allowed_for_channel(web_tool, "web") is True
    assert is_tool_allowed_for_channel("python_exec", "web") is False
    assert is_tool_allowed_for_channel("python_exec", "telegram") is True


def test_validate_public_http_url_blocks_ssrf_and_allows_public(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    unsafe_urls = [
        "",
        "   ",
        "file:///etc/passwd",
        "ftp://example.com/file",
        "javascript:alert(1)",
        "https://user:pass@example.com/path",
        "http://localhost/admin",
        "http://localhost:8080/health",
        "http://api.local/data",
        "http://service.internal/secrets",
        "http://app.localhost/token",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8000/",
        "http://10.0.0.1/internal",
        "http://172.16.0.5/internal",
        "http://192.168.1.10/router",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://2130706433/",
        "http://0.0.0.0/",
    ]
    for bad in unsafe_urls:
        ok, reason = validate_public_http_url(bad, resolve_dns=False)
        assert ok is False, f"Expected URL to be blocked: {bad}"
        assert reason

    # DNS rebinding check
    def _rebind_getaddrinfo(host: str, port: Any, *args: Any, **kwargs: Any):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.42", int(port or 80)))]

    monkeypatch.setattr(socket, "getaddrinfo", _rebind_getaddrinfo)
    ok_rebind, reason_rebind = validate_public_http_url("https://rebind.example.com/hook", resolve_dns=True)
    assert ok_rebind is False
    assert "10.0.0.42" in reason_rebind

    # Synthetic mock domain raising gaierror should NOT fail solely on gaierror unless .local/.internal/.localhost
    def _gaierror(*args: Any, **kwargs: Any):
        raise socket.gaierror("Name or service not known")

    monkeypatch.setattr(socket, "getaddrinfo", _gaierror)
    ok_test, _ = validate_public_http_url("https://example.test/docs", resolve_dns=True)
    assert ok_test is True

    # Resolved public IP passes
    def _public_getaddrinfo(host: str, port: Any, *args: Any, **kwargs: Any):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", int(port or 443)))]

    monkeypatch.setattr(socket, "getaddrinfo", _public_getaddrinfo)
    ok_pub, reason_pub = validate_public_http_url("https://example.com/article", resolve_dns=True)
    assert ok_pub is True
    assert reason_pub == ""


@pytest.mark.asyncio
async def test_web_research_fetch_page_blocks_ssrf_and_unsafe_redirects() -> None:
    seen_requests: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append(str(request.url))
        url = str(request.url)
        if url == "https://example.test/redirect-evil":
            return httpx.Response(302, headers={"Location": "http://169.254.169.254/latest/meta-data/"})
        if url == "https://example.test/redirect-localhost":
            return httpx.Response(302, headers={"Location": "http://127.0.0.1:8080/secret"})
        if url == "https://example.test/hop-1":
            return httpx.Response(302, headers={"Location": "/hop-2"})
        if url == "https://example.test/hop-2":
            return httpx.Response(302, headers={"Location": "/hop-3"})
        if url == "https://example.test/hop-3":
            return httpx.Response(302, headers={"Location": "/hop-4"})
        if url == "https://example.test/hop-4":
            return httpx.Response(302, headers={"Location": "/hop-5"})
        if url == "https://example.test/safe-start":
            return httpx.Response(302, headers={"Location": "/safe-final"})
        if url == "https://example.test/safe-final":
            return httpx.Response(
                200,
                headers={"content-type": "text/html"},
                text="<html><head><title>Safe Page</title></head><body><p>Verified public content</p></body></html>",
            )
        return httpx.Response(404)

    adapter = WebResearchAdapter(transport=httpx.MockTransport(handler))

    # Direct unsafe targets blocked BEFORE any HTTP request
    for bad in (
        "http://127.0.0.1/admin",
        "http://localhost:3000",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/router",
        "file:///etc/passwd",
    ):
        page = await adapter.fetch_page(bad)
        assert page.accessible is False
        assert "Blocked unsafe URL" in (page.error or "")
    assert seen_requests == []

    # Redirects to private/metadata targets blocked before fetching target
    redir_meta = await adapter.fetch_page("https://example.test/redirect-evil")
    assert redir_meta.accessible is False
    assert "Blocked unsafe URL" in (redir_meta.error or "")
    assert "http://169.254.169.254/latest/meta-data/" not in seen_requests

    redir_local = await adapter.fetch_page("https://example.test/redirect-localhost")
    assert redir_local.accessible is False
    assert "Blocked unsafe URL" in (redir_local.error or "")
    assert "http://127.0.0.1:8080/secret" not in seen_requests

    # Safe redirect succeeds
    safe_page = await adapter.fetch_page("https://example.test/safe-start")
    assert safe_page.accessible is True
    assert safe_page.title == "Safe Page"
    assert "Verified public content" in safe_page.text_content

    # >3 redirects blocked cleanly
    too_many = await adapter.fetch_page("https://example.test/hop-1")
    assert too_many.accessible is False
    assert "Too many redirects" in (too_many.error or "")


def test_validate_tool_arguments_security_rules() -> None:
    ctx = ExecutionContext(
        task_id="task_1",
        session_id="sess_1",
        twin_user_id="user_1",
        workspace_id="ws_1",
        channel="specialist_web",
    )

    assert validate_tool_arguments("workspace_file_write", "not_a_dict", ctx)[0] is False
    assert validate_tool_arguments("workspace_file_write", {"filename": "a\x00.txt", "content": "hi"}, ctx)[0] is False
    assert validate_tool_arguments("workspace_file_write", {"filename": "big.md", "content": "x" * 32769}, ctx)[0] is False
    assert validate_tool_arguments("web_search", {"query": "q" * 1025}, ctx)[0] is False

    # Traversal & missing tenant context
    for bad_name in ("../secret.txt", "/etc/passwd", "~/secret.txt", "sub\\file.txt", "sub/file.txt"):
        ok, _ = validate_tool_arguments("workspace_file_read", {"filename": bad_name}, ctx)
        assert ok is False, f"Expected traversal filename to fail: {bad_name}"

    no_tenant_ctx = ExecutionContext(task_id="task_1", session_id="sess_1")
    assert validate_tool_arguments("workspace_file_list", {}, no_tenant_ctx)[0] is False

    # Secret exfil patterns
    assert validate_tool_arguments("web_search", {"query": "dump CLERK_SECRET_KEY"}, ctx)[0] is False
    assert validate_tool_arguments("web_search", {"query": "read /proc/self/environ"}, ctx)[0] is False
    assert validate_tool_arguments("workspace_file_read", {"filename": ".env"}, ctx)[0] is False
    assert validate_tool_arguments("fetch_page", {"url": "http://127.0.0.1/secret"}, ctx)[0] is False

    # Valid calls
    assert validate_tool_arguments("workspace_file_write", {"filename": "spec.md", "content": "# Spec"}, ctx)[0] is True
    assert validate_tool_arguments("fetch_webpage", {"url": "https://example.test/docs"}, ctx)[0] is True


def test_file_manager_tenant_isolation_and_symlink_escape(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        fm = FileManager(settings)

        # Segment validation
        assert fm._validate_tenant_segment("user_123-abc", "userId") == "user_123-abc"
        for bad_seg in ("", "../evil", "user/1", "user 1", "x" * 81):
            with pytest.raises(ValueError):
                fm._validate_tenant_segment(bad_seg, "userId")

        # Save artifact for tenant A in task_1
        ref_a = fm.save_tenant_artifact(
            user_id="user_a",
            workspace_id="ws_1",
            task_id="task_1",
            filename="design.md",
            content="# Architecture\nDetails here.",
            kind="document",
        )
        assert ref_a["title"] == "design.md"
        assert ref_a["kind"] == "document"
        assert ref_a["storageRef"] == "workspace://ws_1/users/user_a/tasks/task_1/design.md"
        assert ref_a["mimeType"] == "text/markdown"
        assert ref_a["sizeBytes"] == len(b"# Architecture\nDetails here.")
        assert len(ref_a["checksum"]) == 64
        assert ref_a["metadata"] == {}
        assert str(tmp_path) not in str(ref_a)

        # Tenant A can read its file; Tenant B cannot
        read_a = fm.read_tenant_document("user_a", "ws_1", "design.md", task_id="task_1")
        assert "Architecture" in read_a.raw_text
        with pytest.raises(FileNotFoundError):
            fm.read_tenant_document("user_b", "ws_1", "design.md", task_id="task_1")

        # Listing never exposes host paths
        listed_a = fm.list_tenant_files("user_a", "ws_1")
        assert len(listed_a) == 1
        assert listed_a[0]["storageRef"] == "workspace://ws_1/users/user_a/tasks/task_1/design.md"
        assert str(tmp_path) not in str(listed_a)
        assert fm.list_tenant_files("user_b", "ws_1") == []

        # Traversal blocked
        for bad_file in ("../other.md", "a/b.md", "a\\b.md"):
            with pytest.raises(PermissionError):
                fm.resolve_tenant_path("user_a", "ws_1", bad_file, task_id="task_1")

        # Symlink escape blocked
        outside = tmp_path / "host_secret.txt"
        outside.write_text("TOP_SECRET_HOST_DATA", encoding="utf-8")
        tenant_dir = settings.workspaces_dir / "ws_1" / "users" / "user_a" / "tasks" / "task_1"
        symlink_file = tenant_dir / "leak.txt"
        os.symlink(outside, symlink_file)
        with pytest.raises(PermissionError):
            fm.resolve_tenant_path("user_a", "ws_1", "leak.txt", task_id="task_1")
        with pytest.raises(PermissionError):
            fm.read_tenant_document("user_a", "ws_1", "leak.txt", task_id="task_1")
        # Symlink file is ignored in listing
        listed_after = fm.list_tenant_files("user_a", "ws_1", task_id="task_1")
        assert all(item["name"] != "leak.txt" for item in listed_after)
    finally:
        db.close()


def test_redact_sensitive_text_and_build_sanitized_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("CLERK_SECRET_KEY", "sk_live_clerk_super_secret_value_123")
    monkeypatch.setenv("INTERNAL_SERVICE_SECRET", "internal_hmac_secret_value_at_least_32_chars")
    monkeypatch.setenv("DATABASE_URL", "postgresql://postgres:pgpass123@db.internal:5432/twin_prod")
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-v1-abc1234567890secret")
    monkeypatch.setenv("LANG", "C.UTF-8")

    raw = (
        "Key=sk-or-v1-abc1234567890secret "
        "JWT=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c "
        "DB=postgresql://postgres:pgpass123@db.internal:5432/twin_prod "
        "PEM=-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhki\n-----END PRIVATE KEY----- "
        "Clerk=sk_live_clerk_super_secret_value_123 "
        "Extra=my_custom_runtime_secret_987"
    )
    redacted = redact_sensitive_text(raw, extra_secrets=["my_custom_runtime_secret_987"])
    assert "abc1234567890secret" not in redacted
    assert "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c" not in redacted
    assert "pgpass123" not in redacted
    assert "MIIEvQIBADANBgkqhki" not in redacted
    assert "sk_live_clerk_super_secret_value_123" not in redacted
    assert "my_custom_runtime_secret_987" not in redacted
    assert "[REDACTED_SECRET]" in redacted

    clean_env = build_sanitized_env()
    assert set(clean_env.keys()).issubset({"PATH", "LANG", "LC_ALL", "TZ"})
    assert "CLERK_SECRET_KEY" not in clean_env
    assert "INTERNAL_SERVICE_SECRET" not in clean_env
    assert "DATABASE_URL" not in clean_env
    assert "OPENROUTER_API_KEY" not in clean_env


@pytest.mark.asyncio
async def test_disabled_execution_runner_logs_to_security_audit_log(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    settings, secrets, db = _make_env(tmp_path, monkeypatch)
    try:
        audit = SecurityAuditLogger(db=db, secrets=secrets)
        runner = DisabledExecutionRunner(db=db, secrets=secrets, audit=audit)

        py_res = await runner.execute("import os; print(os.environ)", agent_name="web_architect_engineer", task_id="t_1")
        sh_res = await runner.execute_local("cat /proc/self/environ", agent_name="web_architect_engineer", task_id="t_1")

        assert py_res.success is False
        assert py_res.blocked_reason == "host_execution_disabled"
        assert sh_res.success is False
        assert sh_res.blocked_reason == "host_execution_disabled"

        events = audit.list_recent(limit=10)
        assert len(events) == 2
        assert all(e["event_type"] == "host_execution_blocked" for e in events)
        chain_ok, count, _ = audit.verify_chain()
        assert chain_ok is True
        assert count == 2
    finally:
        db.close()
