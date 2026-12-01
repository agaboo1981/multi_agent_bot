"""Persistent task lifecycle manager with Drive checkpointing and crash recovery."""

from __future__ import annotations

import asyncio
import json
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.memory.database import DatabaseManager


class TaskStatus(str, Enum):
    QUEUED = "queued"
    RUNNING = "running"
    PAUSED = "paused"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


@dataclass
class ExecutionCheckpoint:
    """Saved execution state for long-running task recovery after Colab restarts."""

    checkpoint_id: str
    task_id: str
    step_index: int
    agent_name: str
    state: dict[str, Any]
    idempotent: bool = True
    external_action_completed: bool = False
    created_at: str = ""


@dataclass
class TaskRecord:
    """Persistent task representation."""

    task_id: str
    user_instruction: str
    assigned_agent: str
    status: TaskStatus = TaskStatus.QUEUED
    steps: list[dict[str, Any]] = field(default_factory=list)
    delegated_agents: list[str] = field(default_factory=list)
    results: dict[str, Any] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)
    token_usage: dict[str, int] = field(default_factory=dict)
    budget_limit: int = 250000
    approval_required: bool = False
    start_time: str = ""
    completion_time: str | None = None
    updated_at: str = ""


class TaskManager:
    """Manages persistent tasks, checkpoints, cancellation, and crash recovery."""

    def __init__(self, db: DatabaseManager, secrets: SecretManager) -> None:
        self.db = db
        self.secrets = secrets
        self._running_futures: dict[str, asyncio.Task[Any]] = {}
        self._cancel_flags: set[str] = set()

    @staticmethod
    def _now() -> str:
        return datetime.now(timezone.utc).isoformat()

    def create_task(
        self,
        user_instruction: str,
        assigned_agent: str = "manager",
        budget_limit: int = 250000,
    ) -> TaskRecord:
        task_id = f"task_{uuid.uuid4().hex[:8]}"
        now = self._now()
        safe_inst = self.secrets.redact(user_instruction)
        rec = TaskRecord(
            task_id=task_id,
            user_instruction=safe_inst,
            assigned_agent=assigned_agent.lower(),
            status=TaskStatus.QUEUED,
            budget_limit=budget_limit,
            start_time=now,
            updated_at=now,
        )
        self.db.execute(
            """
            INSERT INTO task_history (
                task_id, user_instruction, assigned_agent, status,
                steps_json, delegated_agents_json, results_json, errors_json,
                token_usage_json, budget_limit, approval_required,
                start_time, completion_time, updated_at
            ) VALUES (?, ?, ?, ?, '[]', '[]', '{}', '[]', '{}', ?, 0, ?, NULL, ?)
            """,
            (
                rec.task_id,
                rec.user_instruction,
                rec.assigned_agent,
                rec.status.value,
                rec.budget_limit,
                rec.start_time,
                rec.updated_at,
            ),
        )
        return rec

    def _row_to_record(self, row: dict[str, Any]) -> TaskRecord:
        return TaskRecord(
            task_id=row["task_id"],
            user_instruction=row["user_instruction"],
            assigned_agent=row["assigned_agent"],
            status=TaskStatus(row["status"]),
            steps=json.loads(row["steps_json"] or "[]"),
            delegated_agents=json.loads(row["delegated_agents_json"] or "[]"),
            results=json.loads(row["results_json"] or "{}"),
            errors=json.loads(row["errors_json"] or "[]"),
            token_usage=json.loads(row["token_usage_json"] or "{}"),
            budget_limit=int(row["budget_limit"]),
            approval_required=bool(row["approval_required"]),
            start_time=row["start_time"],
            completion_time=row["completion_time"],
            updated_at=row["updated_at"],
        )

    def get_task(self, task_id: str) -> TaskRecord | None:
        row = self.db.fetchone(
            "SELECT * FROM task_history WHERE task_id = ?", (task_id.strip(),)
        )
        return self._row_to_record(row) if row else None

    def list_tasks(
        self, status: TaskStatus | None = None, limit: int = 20
    ) -> list[TaskRecord]:
        if status is not None:
            rows = self.db.fetchall(
                "SELECT * FROM task_history WHERE status = ? ORDER BY start_time DESC LIMIT ?",
                (status.value, limit),
            )
        else:
            rows = self.db.fetchall(
                "SELECT * FROM task_history ORDER BY start_time DESC LIMIT ?",
                (limit,),
            )
        return [self._row_to_record(r) for r in rows]

    def update_status(
        self,
        task_id: str,
        status: TaskStatus,
        error: str | None = None,
        results: dict[str, Any] | None = None,
        approval_required: bool | None = None,
    ) -> TaskRecord | None:
        rec = self.get_task(task_id)
        if not rec:
            return None
        now = self._now()
        rec.status = status
        rec.updated_at = now
        if error:
            rec.errors.append(self.secrets.redact(error))
        if results is not None:
            rec.results = results
        if approval_required is not None:
            rec.approval_required = approval_required
        if status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED):
            rec.completion_time = now

        self.db.execute(
            """
            UPDATE task_history
            SET status = ?, results_json = ?, errors_json = ?,
                approval_required = ?, completion_time = ?, updated_at = ?
            WHERE task_id = ?
            """,
            (
                rec.status.value,
                self.secrets.redact(json.dumps(rec.results, default=str)),
                self.secrets.redact(json.dumps(rec.errors, default=str)),
                1 if rec.approval_required else 0,
                rec.completion_time,
                rec.updated_at,
                task_id,
            ),
        )
        self.db.checkpoint()
        return rec

    def add_step(
        self,
        task_id: str,
        agent_name: str,
        action: str,
        detail: str,
        delegated_to: str | None = None,
    ) -> None:
        rec = self.get_task(task_id)
        if not rec:
            return
        step_entry = {
            "index": len(rec.steps) + 1,
            "agent": agent_name.lower(),
            "action": action,
            "detail": self.secrets.redact(detail[:1000]),
            "timestamp": self._now(),
        }
        rec.steps.append(step_entry)
        if delegated_to and delegated_to.lower() not in rec.delegated_agents:
            rec.delegated_agents.append(delegated_to.lower())

        self.db.execute(
            """
            UPDATE task_history
            SET steps_json = ?, delegated_agents_json = ?, updated_at = ?
            WHERE task_id = ?
            """,
            (
                json.dumps(rec.steps, default=str),
                json.dumps(rec.delegated_agents),
                self._now(),
                task_id,
            ),
        )

    def record_token_usage(self, task_id: str, agent_name: str, tokens: int) -> None:
        rec = self.get_task(task_id)
        if not rec:
            return
        key = agent_name.lower()
        rec.token_usage[key] = rec.token_usage.get(key, 0) + int(tokens)
        rec.token_usage["total"] = sum(
            v for k, v in rec.token_usage.items() if k != "total"
        )
        self.db.execute(
            "UPDATE task_history SET token_usage_json = ?, updated_at = ? WHERE task_id = ?",
            (json.dumps(rec.token_usage), self._now(), task_id),
        )

    def save_checkpoint(
        self,
        task_id: str,
        step_index: int,
        agent_name: str,
        state: dict[str, Any],
        idempotent: bool = True,
        external_action_completed: bool = False,
    ) -> ExecutionCheckpoint:
        """Persist an execution checkpoint to Drive SQLite."""
        cp_id = f"cp_{uuid.uuid4().hex[:8]}"
        now = self._now()
        safe_state_json = self.secrets.redact(json.dumps(state, default=str))
        self.db.execute(
            """
            INSERT INTO execution_checkpoints (
                checkpoint_id, task_id, step_index, agent_name,
                state_json, idempotent, external_action_completed, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                cp_id,
                task_id,
                step_index,
                agent_name.lower(),
                safe_state_json,
                1 if idempotent else 0,
                1 if external_action_completed else 0,
                now,
            ),
        )
        self.db.checkpoint()
        return ExecutionCheckpoint(
            checkpoint_id=cp_id,
            task_id=task_id,
            step_index=step_index,
            agent_name=agent_name.lower(),
            state=json.loads(safe_state_json),
            idempotent=idempotent,
            external_action_completed=external_action_completed,
            created_at=now,
        )

    def get_latest_checkpoint(self, task_id: str) -> ExecutionCheckpoint | None:
        row = self.db.fetchone(
            """
            SELECT * FROM execution_checkpoints
            WHERE task_id = ?
            ORDER BY step_index DESC, created_at DESC LIMIT 1
            """,
            (task_id,),
        )
        if not row:
            return None
        return ExecutionCheckpoint(
            checkpoint_id=row["checkpoint_id"],
            task_id=row["task_id"],
            step_index=int(row["step_index"]),
            agent_name=row["agent_name"],
            state=json.loads(row["state_json"] or "{}"),
            idempotent=bool(row["idempotent"]),
            external_action_completed=bool(row["external_action_completed"]),
            created_at=row["created_at"],
        )

    def recover_interrupted_tasks(self) -> list[TaskRecord]:
        """On startup after Colab disconnect/crash, pause running tasks safely without replaying external actions."""
        interrupted = self.list_tasks(status=TaskStatus.RUNNING, limit=50)
        recovered: list[TaskRecord] = []
        for task in interrupted:
            latest_cp = self.get_latest_checkpoint(task.task_id)
            note = "Task interrupted by runtime restart; paused safely for manual review/resume."
            if latest_cp and latest_cp.external_action_completed and not latest_cp.idempotent:
                note += (
                    f" Non-idempotent external step #{latest_cp.step_index} already ran "
                    "and will NOT be automatically re-executed."
                )
            self.add_step(task.task_id, "system", "crash_recovery", note)
            updated = self.update_status(
                task.task_id,
                TaskStatus.PAUSED,
                error=note,
            )
            if updated:
                recovered.append(updated)
        return recovered

    def register_asyncio_task(self, task_id: str, future: asyncio.Task[Any]) -> None:
        self._running_futures[task_id] = future

        def _cleanup(_: Any) -> None:
            self._running_futures.pop(task_id, None)

        future.add_done_callback(_cleanup)

    def is_cancelled(self, task_id: str) -> bool:
        if task_id in self._cancel_flags:
            return True
        rec = self.get_task(task_id)
        return bool(rec and rec.status == TaskStatus.CANCELLED)

    def cancel_task(self, task_id: str) -> tuple[bool, str]:
        """Cancel a queued, running, or paused task cleanly."""
        rec = self.get_task(task_id)
        if not rec:
            return False, f"Task '{task_id}' not found."
        if rec.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED):
            return False, f"Task '{task_id}' is already {rec.status.value}."

        self._cancel_flags.add(task_id)
        fut = self._running_futures.get(task_id)
        if fut is not None and not fut.done():
            fut.cancel()

        self.add_step(task_id, "system", "cancelled", "Cancelled by owner.")
        self.update_status(task_id, TaskStatus.CANCELLED)
        return True, f"Task '{task_id}' cancelled."
