"""Modular memory manager backed by SQLite with secret filtering and relevance search."""

from __future__ import annotations

import re
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from multi_agent_system.config.secrets import SecretManager
from multi_agent_system.memory.database import DatabaseManager


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass
class MemoryRecord:
    """Unified representation of a retrievable memory item."""

    category: str
    record_id: str | int
    title_or_topic: str
    content: str
    agent_name: str | None = None
    score: float = 0.0
    updated_at: str = ""
    metadata: dict[str, Any] | None = None


class MemoryBackend(ABC):
    """Modular memory interface allowing future vector DB augmentation."""

    @abstractmethod
    def set_preference(self, key: str, value: str, category: str = "general") -> None:
        ...

    @abstractmethod
    def get_preference(self, key: str) -> str | None:
        ...

    @abstractmethod
    def add_agent_memory(
        self,
        agent_name: str,
        topic: str,
        content: str,
        importance: int = 5,
        tags: str = "",
    ) -> int:
        ...

    @abstractmethod
    def add_project_memory(
        self, project_name: str, key: str, summary: str, details: str = ""
    ) -> int:
        ...

    @abstractmethod
    def add_decision(
        self,
        title: str,
        decision: str,
        rationale: str,
        agent_name: str,
        task_id: str | None = None,
    ) -> int:
        ...

    @abstractmethod
    def append_conversation(
        self,
        session_id: str,
        agent_name: str,
        role: str,
        content: str,
        user_id: int | None = None,
        token_count: int = 0,
    ) -> int:
        ...

    @abstractmethod
    def search_memories(
        self, query: str, agent_name: str | None = None, limit: int = 10
    ) -> list[MemoryRecord]:
        ...

    @abstractmethod
    def search_conversations(
        self, query: str, agent_name: str | None = None, limit: int = 10
    ) -> list[dict[str, Any]]:
        ...

    @abstractmethod
    def inspect_memory(
        self, category: str, limit: int = 20
    ) -> list[dict[str, Any]]:
        ...

    @abstractmethod
    def update_memory(
        self, category: str, record_id: str | int, new_content: str
    ) -> bool:
        ...

    @abstractmethod
    def delete_memory(self, category: str, record_id: str | int) -> bool:
        ...


class SQLiteMemoryManager(MemoryBackend):
    """SQLite-backed memory implementation with relevance scoring and secret guards."""

    SECRET_REJECTION_PATTERNS = (
        re.compile(r"(?i)\b(api[_-]?key|password|secret[_-]?key|auth[_-]?token)\s*[:=]\s*\S+"),
    )

    def __init__(self, db: DatabaseManager, secrets: SecretManager) -> None:
        self.db = db
        self.secrets = secrets

    def _sanitize_and_validate(self, text: str) -> str:
        """Redact secrets and reject attempts to persist raw passwords/API keys."""
        if not text:
            return text
        cleaned = self.secrets.redact(text)
        for pat in self.SECRET_REJECTION_PATTERNS:
            cleaned = pat.sub(r"\1=[REDACTED_SECRET]", cleaned)
        return cleaned

    @staticmethod
    def _tokenize(text: str) -> set[str]:
        return set(re.findall(r"[a-z0-9_]{2,}", text.lower()))

    def _relevance_score(self, query_tokens: set[str], text: str, boost: float = 0.0) -> float:
        if not query_tokens:
            return 1.0 + boost
        text_tokens = self._tokenize(text)
        if not text_tokens:
            return 0.0
        overlap = len(query_tokens & text_tokens)
        if overlap == 0:
            return 0.0
        return (overlap / len(query_tokens)) + boost

    # 1. User preferences
    def set_preference(self, key: str, value: str, category: str = "general") -> None:
        safe_val = self._sanitize_and_validate(value)
        now = utc_now_iso()
        self.db.execute(
            """
            INSERT INTO user_preferences (key, value, category, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                category = excluded.category,
                updated_at = excluded.updated_at;
            """,
            (key.strip(), safe_val, category.strip(), now),
        )

    def get_preference(self, key: str) -> str | None:
        row = self.db.fetchone(
            "SELECT value FROM user_preferences WHERE key = ?", (key.strip(),)
        )
        return row["value"] if row else None

    def list_preferences(self) -> list[dict[str, Any]]:
        return self.db.fetchall(
            "SELECT key, value, category, updated_at FROM user_preferences ORDER BY key"
        )

    # 2. Agent-specific memories
    def add_agent_memory(
        self,
        agent_name: str,
        topic: str,
        content: str,
        importance: int = 5,
        tags: str = "",
    ) -> int:
        safe_topic = self._sanitize_and_validate(topic)
        safe_content = self._sanitize_and_validate(content)
        now = utc_now_iso()
        cur = self.db.execute(
            """
            INSERT INTO agent_memories (agent_name, topic, content, importance, tags, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                agent_name.lower(),
                safe_topic,
                safe_content,
                max(1, min(10, int(importance))),
                self._sanitize_and_validate(tags),
                now,
                now,
            ),
        )
        return int(cur.lastrowid or 0)

    # 3. Conversation history (separate from permanent memories)
    def append_conversation(
        self,
        session_id: str,
        agent_name: str,
        role: str,
        content: str,
        user_id: int | None = None,
        token_count: int = 0,
    ) -> int:
        safe_content = self._sanitize_and_validate(content)
        cur = self.db.execute(
            """
            INSERT INTO conversation_history (session_id, user_id, agent_name, role, content, token_count, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                session_id,
                user_id,
                agent_name.lower(),
                role,
                safe_content,
                int(token_count),
                utc_now_iso(),
            ),
        )
        return int(cur.lastrowid or 0)

    def get_recent_conversation(
        self, agent_name: str, session_id: str | None = None, limit: int = 14
    ) -> list[dict[str, Any]]:
        if session_id:
            rows = self.db.fetchall(
                """
                SELECT id, session_id, agent_name, role, content, token_count, created_at
                FROM conversation_history
                WHERE agent_name = ? AND session_id = ?
                ORDER BY id DESC LIMIT ?
                """,
                (agent_name.lower(), session_id, limit),
            )
        else:
            rows = self.db.fetchall(
                """
                SELECT id, session_id, agent_name, role, content, token_count, created_at
                FROM conversation_history
                WHERE agent_name = ?
                ORDER BY id DESC LIMIT ?
                """,
                (agent_name.lower(), limit),
            )
        return list(reversed(rows))

    # 4. Project memories
    def add_project_memory(
        self, project_name: str, key: str, summary: str, details: str = ""
    ) -> int:
        safe_summary = self._sanitize_and_validate(summary)
        safe_details = self._sanitize_and_validate(details)
        now = utc_now_iso()
        cur = self.db.execute(
            """
            INSERT INTO project_memories (project_name, key, summary, details, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(project_name, key) DO UPDATE SET
                summary = excluded.summary,
                details = excluded.details,
                updated_at = excluded.updated_at;
            """,
            (project_name.strip(), key.strip(), safe_summary, safe_details, now),
        )
        return int(cur.lastrowid or 0)

    # 5. Important decisions
    def add_decision(
        self,
        title: str,
        decision: str,
        rationale: str,
        agent_name: str,
        task_id: str | None = None,
    ) -> int:
        cur = self.db.execute(
            """
            INSERT INTO important_decisions (title, decision, rationale, agent_name, task_id, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                self._sanitize_and_validate(title),
                self._sanitize_and_validate(decision),
                self._sanitize_and_validate(rationale),
                agent_name.lower(),
                task_id,
                utc_now_iso(),
            ),
        )
        return int(cur.lastrowid or 0)

    # Search across permanent memory stores
    def search_memories(
        self, query: str, agent_name: str | None = None, limit: int = 10
    ) -> list[MemoryRecord]:
        q_tokens = self._tokenize(query)
        records: list[MemoryRecord] = []

        # Agent memories
        if agent_name:
            agent_rows = self.db.fetchall(
                "SELECT * FROM agent_memories WHERE agent_name = ? ORDER BY importance DESC, id DESC LIMIT 200",
                (agent_name.lower(),),
            )
        else:
            agent_rows = self.db.fetchall(
                "SELECT * FROM agent_memories ORDER BY importance DESC, id DESC LIMIT 200"
            )
        for row in agent_rows:
            blob = f"{row['topic']} {row['content']} {row['tags']}"
            score = self._relevance_score(
                q_tokens, blob, boost=row["importance"] * 0.02
            )
            if score > 0 or not q_tokens:
                records.append(
                    MemoryRecord(
                        category="agent",
                        record_id=row["id"],
                        title_or_topic=row["topic"],
                        content=row["content"],
                        agent_name=row["agent_name"],
                        score=score,
                        updated_at=row["updated_at"],
                    )
                )

        # Project memories
        for row in self.db.fetchall("SELECT * FROM project_memories ORDER BY id DESC LIMIT 200"):
            blob = f"{row['project_name']} {row['key']} {row['summary']} {row['details']}"
            score = self._relevance_score(q_tokens, blob, boost=0.05)
            if score > 0 or not q_tokens:
                records.append(
                    MemoryRecord(
                        category="project",
                        record_id=row["id"],
                        title_or_topic=f"{row['project_name']}:{row['key']}",
                        content=f"{row['summary']}\n{row['details']}".strip(),
                        score=score,
                        updated_at=row["updated_at"],
                    )
                )

        # Important decisions
        for row in self.db.fetchall("SELECT * FROM important_decisions ORDER BY id DESC LIMIT 200"):
            blob = f"{row['title']} {row['decision']} {row['rationale']}"
            score = self._relevance_score(q_tokens, blob, boost=0.08)
            if score > 0 or not q_tokens:
                records.append(
                    MemoryRecord(
                        category="decision",
                        record_id=row["id"],
                        title_or_topic=row["title"],
                        content=f"{row['decision']} (Rationale: {row['rationale']})",
                        agent_name=row["agent_name"],
                        score=score,
                        updated_at=row["created_at"],
                    )
                )

        # User preferences
        for row in self.db.fetchall("SELECT * FROM user_preferences"):
            blob = f"{row['key']} {row['value']} {row['category']}"
            score = self._relevance_score(q_tokens, blob, boost=0.06)
            if score > 0 or not q_tokens:
                records.append(
                    MemoryRecord(
                        category="preference",
                        record_id=row["key"],
                        title_or_topic=row["key"],
                        content=row["value"],
                        score=score,
                        updated_at=row["updated_at"],
                    )
                )

        records.sort(key=lambda r: r.score, reverse=True)
        return records[:limit]

    def search_conversations(
        self, query: str, agent_name: str | None = None, limit: int = 10
    ) -> list[dict[str, Any]]:
        like_pat = f"%{query.strip()}%"
        if agent_name:
            return self.db.fetchall(
                """
                SELECT id, session_id, agent_name, role, content, created_at
                FROM conversation_history
                WHERE agent_name = ? AND content LIKE ?
                ORDER BY id DESC LIMIT ?
                """,
                (agent_name.lower(), like_pat, limit),
            )
        return self.db.fetchall(
            """
            SELECT id, session_id, agent_name, role, content, created_at
            FROM conversation_history
            WHERE content LIKE ?
            ORDER BY id DESC LIMIT ?
            """,
            (like_pat, limit),
        )

    def inspect_memory(self, category: str, limit: int = 20) -> list[dict[str, Any]]:
        cat = category.lower().strip()
        table_map = {
            "preference": "SELECT key AS id, key, value AS content, category, updated_at FROM user_preferences ORDER BY key LIMIT ?",
            "preferences": "SELECT key AS id, key, value AS content, category, updated_at FROM user_preferences ORDER BY key LIMIT ?",
            "agent": "SELECT id, agent_name, topic, content, importance, updated_at FROM agent_memories ORDER BY id DESC LIMIT ?",
            "project": "SELECT id, project_name, key, summary, details, updated_at FROM project_memories ORDER BY id DESC LIMIT ?",
            "decision": "SELECT id, title, decision, rationale, agent_name, created_at FROM important_decisions ORDER BY id DESC LIMIT ?",
            "decisions": "SELECT id, title, decision, rationale, agent_name, created_at FROM important_decisions ORDER BY id DESC LIMIT ?",
            "conversation": "SELECT id, session_id, agent_name, role, content, created_at FROM conversation_history ORDER BY id DESC LIMIT ?",
            "tasks": "SELECT task_id AS id, assigned_agent, status, user_instruction, start_time, completion_time FROM task_history ORDER BY start_time DESC LIMIT ?",
            "checkpoints": "SELECT checkpoint_id AS id, task_id, step_index, agent_name, idempotent, external_action_completed, created_at FROM execution_checkpoints ORDER BY created_at DESC LIMIT ?",
        }
        sql = table_map.get(cat)
        if not sql:
            raise ValueError(
                f"Unknown memory category '{category}'. Valid: {', '.join(sorted(table_map))}"
            )
        return self.db.fetchall(sql, (limit,))

    def update_memory(
        self, category: str, record_id: str | int, new_content: str
    ) -> bool:
        safe_content = self._sanitize_and_validate(new_content)
        now = utc_now_iso()
        cat = category.lower().strip()
        if cat in ("preference", "preferences"):
            cur = self.db.execute(
                "UPDATE user_preferences SET value = ?, updated_at = ? WHERE key = ?",
                (safe_content, now, str(record_id)),
            )
        elif cat == "agent":
            cur = self.db.execute(
                "UPDATE agent_memories SET content = ?, updated_at = ? WHERE id = ?",
                (safe_content, now, int(record_id)),
            )
        elif cat == "project":
            cur = self.db.execute(
                "UPDATE project_memories SET summary = ?, updated_at = ? WHERE id = ?",
                (safe_content, now, int(record_id)),
            )
        elif cat in ("decision", "decisions"):
            cur = self.db.execute(
                "UPDATE important_decisions SET decision = ? WHERE id = ?",
                (safe_content, int(record_id)),
            )
        else:
            raise ValueError(f"Updating category '{category}' is not supported.")
        return cur.rowcount > 0

    def delete_memory(self, category: str, record_id: str | int) -> bool:
        cat = category.lower().strip()
        if cat in ("preference", "preferences"):
            cur = self.db.execute(
                "DELETE FROM user_preferences WHERE key = ?", (str(record_id),)
            )
        elif cat == "agent":
            cur = self.db.execute(
                "DELETE FROM agent_memories WHERE id = ?", (int(record_id),)
            )
        elif cat == "project":
            cur = self.db.execute(
                "DELETE FROM project_memories WHERE id = ?", (int(record_id),)
            )
        elif cat in ("decision", "decisions"):
            cur = self.db.execute(
                "DELETE FROM important_decisions WHERE id = ?", (int(record_id),)
            )
        elif cat == "conversation":
            cur = self.db.execute(
                "DELETE FROM conversation_history WHERE id = ?", (int(record_id),)
            )
        else:
            raise ValueError(f"Deleting from category '{category}' is not supported.")
        return cur.rowcount > 0
