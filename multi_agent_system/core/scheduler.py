"""Controlled Background Autonomy Scheduler with daily token caps and Telegram toggles."""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

from multi_agent_system.config.settings import SystemSettings
from multi_agent_system.core.ai_discovery import AIDiscoveryService
from multi_agent_system.memory.database import DatabaseManager
from multi_agent_system.memory.cortex_memory import CortexMemoryEngine

logger = logging.getLogger(__name__)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


DEFAULT_JOBS = {
    "free_api_discovery": {"interval_seconds": 6 * 3600, "enabled": True},
    "memory_maintenance": {"interval_seconds": 3600, "enabled": True},
    "project_progress_review": {"interval_seconds": 4 * 3600, "enabled": False},
}


class BackgroundScheduler:
    """Runs bounded periodic autonomy jobs inside the main asyncio loop."""

    def __init__(
        self,
        settings: SystemSettings,
        db: DatabaseManager,
        discovery: AIDiscoveryService,
        cortex: CortexMemoryEngine,
        notify_callback: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        self.settings = settings
        self.db = db
        self.discovery = discovery
        self.cortex = cortex
        self._notify = notify_callback
        self._task: asyncio.Task[None] | None = None
        self._stop_event = asyncio.Event()
        self._seed_jobs()

    def set_notify_callback(self, callback: Callable[[str], Awaitable[None]]) -> None:
        self._notify = callback

    def _seed_jobs(self) -> None:
        for name, cfg in DEFAULT_JOBS.items():
            row = self.db.fetchone(
                "SELECT job_name FROM scheduled_jobs WHERE job_name = ?", (name,)
            )
            if not row:
                self.db.execute(
                    """
                    INSERT INTO scheduled_jobs (job_name, interval_seconds, enabled, config_json)
                    VALUES (?, ?, ?, '{}')
                    """,
                    (name, cfg["interval_seconds"], 1 if cfg["enabled"] else 0),
                )

    def list_jobs(self) -> list[dict[str, Any]]:
        return self.db.fetchall("SELECT * FROM scheduled_jobs ORDER BY job_name")

    def set_job_enabled(self, job_name: str, enabled: bool) -> bool:
        cur = self.db.execute(
            "UPDATE scheduled_jobs SET enabled = ? WHERE job_name = ?",
            (1 if enabled else 0, job_name.strip()),
        )
        return cur.rowcount > 0

    def _background_tokens_today(self) -> int:
        day_prefix = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        row = self.db.fetchone(
            """
            SELECT COALESCE(SUM(total_tokens), 0) AS used
            FROM provider_usage_log
            WHERE task_id LIKE 'bg_%' AND created_at >= ?
            """,
            (day_prefix,),
        )
        return int(row["used"]) if row else 0

    async def run_job_now(self, job_name: str) -> str:
        """Execute a specific background job immediately (respecting daily budget cap)."""
        used_bg = self._background_tokens_today()
        if used_bg >= self.settings.daily_background_token_budget:
            return (
                f"Skipped '{job_name}': daily background token budget reached "
                f"({used_bg}/{self.settings.daily_background_token_budget})."
            )

        if job_name == "free_api_discovery":
            res = await self.discovery.run_discovery_cycle()
            summary = (
                f"OpenRouter verified: {len(res['openrouter_free'].get('verified', []))}, "
                f"web findings: {res['web_findings_count']}"
            )
        elif job_name == "memory_maintenance":
            stats = self.cortex.maintain_and_consolidate()
            summary = f"Consolidated {stats['indexed_files']} Markdown memory files."
        elif job_name == "project_progress_review":
            paused = self.db.fetchall(
                "SELECT task_id, user_instruction FROM task_history WHERE status = 'paused' LIMIT 5"
            )
            summary = f"Checked project health; {len(paused)} paused/waiting task(s)."
            if paused and self._notify:
                await self._notify(
                    f"⏰ **Proactive Project Check:** {len(paused)} paused task(s) awaiting attention (`/status`)."
                )
        else:
            return f"Unknown job '{job_name}'."

        self.db.execute(
            "UPDATE scheduled_jobs SET last_run_at = ?, last_result = ? WHERE job_name = ?",
            (_now_iso(), summary[:500], job_name),
        )
        return summary

    async def _loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                now = datetime.now(timezone.utc)
                for job in self.list_jobs():
                    if not job["enabled"]:
                        continue
                    last = job.get("last_run_at")
                    due = True
                    if last:
                        try:
                            elapsed = (now - datetime.fromisoformat(last)).total_seconds()
                            due = elapsed >= int(job["interval_seconds"])
                        except ValueError:
                            due = True
                    if due:
                        await self.run_job_now(job["job_name"])
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("BackgroundScheduler tick error: %s", exc)

            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=300.0)
            except asyncio.TimeoutError:
                pass

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._stop_event.clear()
            self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        self._stop_event.set()
        if self._task is not None and not self._task.done():
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
