"""SQLite persistence layer designed for Google Drive durability."""

from __future__ import annotations

import logging
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

logger = logging.getLogger(__name__)


class DatabaseManager:
    """Thread-safe SQLite manager with WAL mode and explicit checkpointing."""

    def __init__(self, db_path: Path | str) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn: sqlite3.Connection | None = None
        self.connect()
        self.initialize_schema()

    def connect(self) -> sqlite3.Connection:
        """Open (or return) the SQLite connection configured for Drive reliability."""
        with self._lock:
            if self._conn is None:
                conn = sqlite3.connect(
                    str(self.db_path),
                    timeout=30.0,
                    check_same_thread=False,
                    isolation_level=None,  # explicit transactions via BEGIN/COMMIT
                )
                conn.row_factory = sqlite3.Row
                # WAL mode can occasionally fail on network FUSE mounts; fall back to DELETE if needed.
                try:
                    conn.execute("PRAGMA journal_mode=WAL;")
                except sqlite3.OperationalError:
                    conn.execute("PRAGMA journal_mode=DELETE;")
                conn.execute("PRAGMA synchronous=NORMAL;")
                conn.execute("PRAGMA foreign_keys=ON;")
                conn.execute("PRAGMA busy_timeout=10000;")
                self._conn = conn
            return self._conn

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        """Thread-safe transaction context manager."""
        with self._lock:
            conn = self.connect()
            conn.execute("BEGIN;")
            try:
                yield conn
                conn.execute("COMMIT;")
            except Exception:
                conn.execute("ROLLBACK;")
                raise

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> sqlite3.Cursor:
        """Execute a single write statement inside a transaction."""
        with self.transaction() as conn:
            return conn.execute(sql, params)

    def fetchone(
        self, sql: str, params: tuple[Any, ...] = ()
    ) -> dict[str, Any] | None:
        """Fetch a single row as a dictionary."""
        with self._lock:
            conn = self.connect()
            row = conn.execute(sql, params).fetchone()
            return dict(row) if row is not None else None

    def fetchall(
        self, sql: str, params: tuple[Any, ...] = ()
    ) -> list[dict[str, Any]]:
        """Fetch all matching rows as dictionaries."""
        with self._lock:
            conn = self.connect()
            rows = conn.execute(sql, params).fetchall()
            return [dict(r) for r in rows]

    def checkpoint(self) -> None:
        """Flush WAL frames into the main SQLite database file on Drive."""
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
                except sqlite3.OperationalError as exc:
                    logger.debug("WAL checkpoint skipped: %s", exc)

    def close(self) -> None:
        """Checkpoint and close the database connection cleanly."""
        with self._lock:
            if self._conn is not None:
                self.checkpoint()
                self._conn.close()
                self._conn = None

    def initialize_schema(self) -> None:
        """Create all persistent tables for memory, tasks, approvals, and settings."""
        ddl_statements = [
            """
            CREATE TABLE IF NOT EXISTS user_preferences (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT 'general',
                updated_at TEXT NOT NULL
            );
            """,
            """
            CREATE TABLE IF NOT EXISTS agent_memories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent_name TEXT NOT NULL,
                topic TEXT NOT NULL,
                content TEXT NOT NULL,
                importance INTEGER NOT NULL DEFAULT 5,
                tags TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """,
            """
            CREATE INDEX IF NOT EXISTS idx_agent_memories_agent
                ON agent_memories(agent_name, importance DESC);
            """,
            """
            CREATE TABLE IF NOT EXISTS conversation_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                user_id INTEGER,
                agent_name TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                token_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            """,
            """
            CREATE INDEX IF NOT EXISTS idx_conv_agent_time
                ON conversation_history(agent_name, id DESC);
            """,
            """
            CREATE TABLE IF NOT EXISTS project_memories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                project_name TEXT NOT NULL,
                key TEXT NOT NULL,
                summary TEXT NOT NULL,
                details TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL,
                UNIQUE(project_name, key)
            );
            """,
            """
            CREATE TABLE IF NOT EXISTS task_history (
                task_id TEXT PRIMARY KEY,
                user_instruction TEXT NOT NULL,
                assigned_agent TEXT NOT NULL,
                status TEXT NOT NULL,
                steps_json TEXT NOT NULL DEFAULT '[]',
                delegated_agents_json TEXT NOT NULL DEFAULT '[]',
                results_json TEXT NOT NULL DEFAULT '{}',
                errors_json TEXT NOT NULL DEFAULT '[]',
                token_usage_json TEXT NOT NULL DEFAULT '{}',
                budget_limit INTEGER NOT NULL DEFAULT 40000,
                approval_required INTEGER NOT NULL DEFAULT 0,
                start_time TEXT NOT NULL,
                completion_time TEXT,
                updated_at TEXT NOT NULL
            );
            """,
            """
            CREATE INDEX IF NOT EXISTS idx_task_status
                ON task_history(status, updated_at DESC);
            """,
            """
            CREATE TABLE IF NOT EXISTS important_decisions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                decision TEXT NOT NULL,
                rationale TEXT NOT NULL DEFAULT '',
                agent_name TEXT NOT NULL,
                task_id TEXT,
                created_at TEXT NOT NULL
            );
            """,
            """
            CREATE TABLE IF NOT EXISTS execution_checkpoints (
                checkpoint_id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                step_index INTEGER NOT NULL,
                agent_name TEXT NOT NULL,
                state_json TEXT NOT NULL,
                idempotent INTEGER NOT NULL DEFAULT 1,
                external_action_completed INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            """,
            """
            CREATE INDEX IF NOT EXISTS idx_checkpoints_task
                ON execution_checkpoints(task_id, step_index DESC);
            """,
            """
            CREATE TABLE IF NOT EXISTS pending_approvals (
                approval_id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                agent_name TEXT NOT NULL,
                operation_type TEXT NOT NULL,
                description TEXT NOT NULL,
                payload_json TEXT NOT NULL DEFAULT '{}',
                status TEXT NOT NULL DEFAULT 'PENDING',
                created_at TEXT NOT NULL,
                resolved_at TEXT
            );
            """,
            """
            CREATE TABLE IF NOT EXISTS agent_settings (
                agent_name TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                max_output_tokens INTEGER NOT NULL DEFAULT 2048,
                temperature REAL NOT NULL DEFAULT 0.2,
                updated_at TEXT NOT NULL
            );
            """,
            """
            CREATE TABLE IF NOT EXISTS command_audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT,
                agent_name TEXT NOT NULL,
                runner TEXT NOT NULL,
                command_or_snippet TEXT NOT NULL,
                exit_code INTEGER,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            """,
            """
            CREATE TABLE IF NOT EXISTS provider_usage_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT,
                agent_name TEXT NOT NULL,
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                prompt_tokens INTEGER NOT NULL DEFAULT 0,
                completion_tokens INTEGER NOT NULL DEFAULT 0,
                total_tokens INTEGER NOT NULL DEFAULT 0,
                fallback_used INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            """,
            """
            CREATE TABLE IF NOT EXISTS encrypted_secrets_vault (
                secret_key TEXT PRIMARY KEY,
                ciphertext TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """,
        ]
        with self.transaction() as conn:
            for stmt in ddl_statements:
                conn.execute(stmt)
