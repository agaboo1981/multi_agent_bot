"""Tamper-evident security audit logging, project/daily budget enforcement, and watchdog checks."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.memory.database import DatabaseManager

GENESIS_HASH = "0" * 64


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _compute_entry_hash(
    prev_hash: str,
    event_type: str,
    actor: str,
    severity: str,
    details_json: str,
    created_at: str,
) -> str:
    payload = f"{prev_hash}|{event_type}|{actor}|{severity}|{details_json}|{created_at}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


class SecurityAuditLogger:
    """Append-only SHA-256 hash-chained audit trail + token/health watchdog."""

    def __init__(self, db: DatabaseManager, secrets: SecretManager) -> None:
        self.db = db
        self.secrets = secrets

    def log_event(
        self,
        event_type: str,
        actor: str,
        severity: str = "info",
        details: dict[str, Any] | None = None,
        task_id: str | None = None,
    ) -> dict[str, Any]:
        clean_details_str = self.secrets.redact(json.dumps(details or {}, sort_keys=True, default=str))
        created_at = _now_iso()
        sev = severity.lower().strip() or "info"
        with self.db.transaction() as conn:
            last = conn.execute(
                "SELECT entry_hash FROM security_audit_log ORDER BY id DESC LIMIT 1"
            ).fetchone()
            prev_hash = last["entry_hash"] if last else GENESIS_HASH
            entry_hash = _compute_entry_hash(
                prev_hash, event_type, actor, sev, clean_details_str, created_at
            )
            cur = conn.execute(
                """
                INSERT INTO security_audit_log (
                    event_type, actor, severity, task_id, details_json, prev_hash, entry_hash, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (event_type, actor, sev, task_id, clean_details_str, prev_hash, entry_hash, created_at),
            )
            row_id = cur.lastrowid
        return {
            "id": row_id,
            "event_type": event_type,
            "actor": actor,
            "severity": sev,
            "task_id": task_id,
            "entry_hash": entry_hash,
            "created_at": created_at,
        }

    def verify_chain(self) -> tuple[bool, int, str]:
        """Verify SHA-256 hash chain integrity across all rows in security_audit_log."""
        rows = self.db.fetchall("SELECT * FROM security_audit_log ORDER BY id ASC")
        expected_prev = GENESIS_HASH
        for row in rows:
            if row["prev_hash"] != expected_prev:
                return (
                    False,
                    len(rows),
                    f"Chain break at id={row['id']}: expected prev_hash={expected_prev[:12]}, got {row['prev_hash'][:12]}",
                )
            recomputed = _compute_entry_hash(
                row["prev_hash"],
                row["event_type"],
                row["actor"],
                row["severity"],
                row["details_json"],
                row["created_at"],
            )
            if row["entry_hash"] != recomputed:
                return (
                    False,
                    len(rows),
                    f"Tampering detected at id={row['id']}: entry_hash mismatch.",
                )
            expected_prev = row["entry_hash"]
        return True, len(rows), f"Audit chain verified ({len(rows)} entries intact)."

    def list_recent(self, limit: int = 20, severity: str | None = None) -> list[dict[str, Any]]:
        if severity:
            return self.db.fetchall(
                "SELECT * FROM security_audit_log WHERE severity = ? ORDER BY id DESC LIMIT ?",
                (severity.lower().strip(), limit),
            )
        return self.db.fetchall(
            "SELECT * FROM security_audit_log ORDER BY id DESC LIMIT ?",
            (limit,),
        )

    def get_daily_usage_summary(self) -> dict[str, Any]:
        day_prefix = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        row = self.db.fetchone(
            """
            SELECT COALESCE(SUM(total_tokens), 0) AS total_tokens,
                   COUNT(*) AS call_count
            FROM provider_usage_log
            WHERE created_at >= ?
            """,
            (day_prefix,),
        )
        by_provider = self.db.fetchall(
            """
            SELECT provider, COALESCE(SUM(total_tokens), 0) AS tokens
            FROM provider_usage_log
            WHERE created_at >= ?
            GROUP BY provider
            """,
            (day_prefix,),
        )
        return {
            "date_utc": day_prefix,
            "total_tokens": int(row["total_tokens"]) if row else 0,
            "call_count": int(row["call_count"]) if row else 0,
            "by_provider": {r["provider"]: int(r["tokens"]) for r in by_provider},
        }

    def check_project_budget(self, project_slug: str, token_limit: int) -> tuple[bool, int]:
        """Check whether tasks tagged with project_slug or its agents stay under token_limit."""
        row = self.db.fetchone(
            """
            SELECT COALESCE(SUM(u.total_tokens), 0) AS used
            FROM provider_usage_log u
            LEFT JOIN dynamic_agents a ON LOWER(u.agent_name) = LOWER(a.agent_id)
            WHERE LOWER(a.project_slug) = LOWER(?)
            """,
            (project_slug,),
        )
        used = int(row["used"]) if row else 0
        return used < token_limit, used

    def run_watchdog_check(
        self,
        gateway: Any,
        permissions: Any,
        daily_token_cap: int = 250000,
    ) -> dict[str, Any]:
        """Evaluate audit chain integrity, daily spend, failed providers, and stale approvals."""
        alerts: list[str] = []
        chain_ok, count, chain_msg = self.verify_chain()
        if not chain_ok:
            alerts.append(f"CRITICAL: {chain_msg}")

        usage = self.get_daily_usage_summary()
        if usage["total_tokens"] >= daily_token_cap:
            alerts.append(
                f"Daily token cap reached/exceeded ({usage['total_tokens']}/{daily_token_cap})."
            )

        prov_status = gateway.get_provider_status() if hasattr(gateway, "get_provider_status") else {}
        healthy_provs = [k for k, (ok, _) in prov_status.items() if ok]
        if prov_status and not healthy_provs:
            alerts.append("No healthy configured AI providers detected.")

        pending = permissions.list_pending_approvals() if hasattr(permissions, "list_pending_approvals") else []
        if len(pending) >= 5:
            alerts.append(f"{len(pending)} pending approvals waiting in queue.")

        recent_crit = self.list_recent(limit=5, severity="critical")
        if recent_crit:
            alerts.append(f"{len(recent_crit)} recent critical security event(s) logged.")

        return {
            "healthy": chain_ok and len(alerts) == 0,
            "chain_ok": chain_ok,
            "audit_entries": count,
            "chain_message": chain_msg,
            "daily_tokens": usage["total_tokens"],
            "daily_token_cap": daily_token_cap,
            "pending_approvals": len(pending),
            "alerts": alerts,
        }
