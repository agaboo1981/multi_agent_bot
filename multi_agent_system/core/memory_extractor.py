"""Conversation memory extraction, classification, deduplication, conflict detection, and privacy checks."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from multi_agent_system.config.secrets import CREDENTIAL_REGEXES

OPT_OUT_PATTERNS = (
    re.compile(r"(?i)\b(don'?t|do\s+not|never)\s+(remember|save|store|record)\b"),
    re.compile(r"(?i)\boff\s+the\s+record\b"),
    re.compile(r"(?i)\bforget\s+(that|this|what\s+i\s+just\s+said)\b"),
)

HIGH_SENSITIVITY_PATTERNS = (
    re.compile(
        r"(?i)\b(medical|diagnosis|chronic|medication|therapy|health\s+condition|doctor|hospital|pregnant)\b"
    ),
    re.compile(
        r"(?i)\b(bank\s+account|routing\s+number|credit\s+card|ssn|social\s+security|passport|tax\s+id|salary|net\s+worth)\b"
    ),
    re.compile(r"(?i)\b(lawsuit|legal\s+dispute|arrest|divorce)\b"),
)

CREDENTIAL_EXTRA_PATTERN = re.compile(
    r"(?i)\b(api[_-]?key|password|secret[_-]?key|auth[_-]?token|access[_-]?token)\s*[:=]\s*\S+"
)

PROFILE_PATTERNS = (
    re.compile(r"(?i)\b(i\s+prefer|i\s+like|i\s+dislike|my\s+style|i\s+usually|i\s+work\s+as|i\s+am\s+a|my\s+role)\b"),
)

WORKING_CONTEXT_PATTERNS = (
    re.compile(r"(?i)\b(deadline|sprint|right\s+now|this\s+week|currently\s+working|todo|task|blocker|on\s+project)\b"),
)

EPISODIC_PATTERNS = (
    re.compile(r"(?i)\b(we\s+decided|decided\s+to|agreed\s+on|milestone|completed|shipped|launched|incident|committed\s+to)\b"),
)


@dataclass
class ExtractedMemoryCandidate:
    """Structured memory candidate extracted from a conversation turn."""

    category: str  # profile | episodic | working_context
    title: str
    content: str
    project_slug: str | None = None
    sensitivity: str = "low"  # low | medium | high
    requires_confirmation: bool = False
    confidence: float = 0.8
    supersedes_id: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


def _contains_credential(text: str) -> bool:
    if not text:
        return False
    if CREDENTIAL_EXTRA_PATTERN.search(text):
        return True
    return any(pat.search(text) for pat in CREDENTIAL_REGEXES)


def _normalize_text(text: str) -> str:
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", "", (text or "").lower())).strip()


def _derive_title(category: str, sentence: str) -> str:
    low = sentence.lower()
    if category == "profile":
        if any(w in low for w in ("prefer", "bullet", "summary", "concise", "tone", "style")):
            return "communication_preference"
        if any(w in low for w in ("work as", "role", "i am a")):
            return "user_role"
        return "user_preference"
    if category == "episodic":
        if any(w in low for w in ("decided", "agreed", "architecture", "chose")):
            return "architecture_decision"
        if any(w in low for w in ("milestone", "shipped", "launched", "completed")):
            return "milestone_event"
        return "conversation_decision"
    if any(w in low for w in ("deadline", "due", "friday", "tomorrow")):
        return "active_deadline"
    return "active_task_context"


class ConversationMemoryExtractor:
    """Extracts, classifies, deduplicates, and applies privacy/sensitivity guards on chat turns."""

    @staticmethod
    def has_opt_out(text: str) -> bool:
        return any(pat.search(text or "") for pat in OPT_OUT_PATTERNS)

    @staticmethod
    def classify_sensitivity(text: str) -> tuple[str, bool]:
        if any(pat.search(text or "") for pat in HIGH_SENSITIVITY_PATTERNS):
            return "high", True
        return "low", False

    def extract_candidates(
        self,
        user_message: str,
        assistant_message: str = "",
        project_slug: str | None = None,
    ) -> list[ExtractedMemoryCandidate]:
        del assistant_message
        raw = (user_message or "").strip()
        if not raw or self.has_opt_out(raw):
            return []

        sentences = [
            s.strip()
            for s in re.split(r"(?<=[.!?])\s+|\n+", raw)
            if len(s.strip()) >= 12
        ]
        candidates: list[ExtractedMemoryCandidate] = []
        seen_norm: set[str] = set()

        for sentence in sentences:
            if _contains_credential(sentence):
                continue

            category: str | None = None
            if any(p.search(sentence) for p in WORKING_CONTEXT_PATTERNS):
                category = "working_context"
            elif any(p.search(sentence) for p in EPISODIC_PATTERNS):
                category = "episodic"
            elif any(p.search(sentence) for p in PROFILE_PATTERNS):
                category = "profile"

            sensitivity, requires_confirmation = self.classify_sensitivity(sentence)
            if category is None and sensitivity == "high":
                category = "profile"
            if category is None:
                continue

            norm = _normalize_text(sentence)
            if not norm or norm in seen_norm:
                continue
            seen_norm.add(norm)

            candidates.append(
                ExtractedMemoryCandidate(
                    category=category,
                    title=_derive_title(category, sentence),
                    content=sentence[:1200],
                    project_slug=project_slug if category == "working_context" else None,
                    sensitivity=sensitivity,
                    requires_confirmation=requires_confirmation,
                    confidence=0.85 if category != "working_context" else 0.78,
                )
            )

        return candidates

    @staticmethod
    def dedupe_and_detect_conflicts(
        candidates: list[ExtractedMemoryCandidate],
        existing_memories: list[dict[str, Any]],
    ) -> list[ExtractedMemoryCandidate]:
        """Drop exact duplicates and link conflicting (category, title) items via supersedes_id."""
        active_existing = [
            m
            for m in existing_memories
            if m.get("status") != "superseded" and not m.get("deletedAt")
        ]
        existing_norm = {_normalize_text(str(m.get("content", ""))) for m in active_existing}
        by_cat_title: dict[tuple[str, str, str | None], dict[str, Any]] = {}
        for m in active_existing:
            key = (
                str(m.get("category", "")),
                str(m.get("title", "")).strip().lower(),
                m.get("projectSlug") or m.get("project_slug"),
            )
            if key not in by_cat_title:
                by_cat_title[key] = m

        accepted: list[ExtractedMemoryCandidate] = []
        for cand in candidates:
            norm = _normalize_text(cand.content)
            if not norm or norm in existing_norm:
                continue
            key = (cand.category, cand.title.strip().lower(), cand.project_slug)
            prev = by_cat_title.get(key)
            if prev is not None and prev.get("id"):
                cand.supersedes_id = str(prev["id"])
            existing_norm.add(norm)
            accepted.append(cand)
        return accepted
